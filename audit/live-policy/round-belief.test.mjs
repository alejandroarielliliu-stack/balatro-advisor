/** Unit tests for `round-belief.mjs`: H1 accounting identities, duplicates, retained cards,
 * rearranges, confirmed tarots, The House exchangeable identity, idempotent retries, and fail-closed unknown. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoundBeliefTracker } from './round-belief.mjs';

function makeStdMultiset() {
  const suits = ['S', 'H', 'D', 'C'];
  const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  const out = [];
  for (const suit of suits) {
    for (const rank of ranks) {
      out.push({ suit, rank, enhancement: 'none', edition: 'base', seal: 'none', bonus: 0 });
    }
  }
  return out;
}

function cardObj(rank, suit, { enh, ed, seal, debuff = false, effect, id = 1 } = {}) {
  const r = rank === '10' ? 'T' : rank;
  const mod = {};
  if (enh) mod.enhancement = enh.toUpperCase();
  if (ed) mod.edition = ed.toUpperCase();
  if (seal) mod.seal = seal.toUpperCase();
  const base = rank === 'A' ? 11 : ['K', 'Q', 'J', '10'].includes(rank) ? 10 : Number(rank);
  return {
    id,
    value: { rank: r, suit, effect: effect ?? `+${base} chips` },
    modifier: mod,
    state: debuff ? { debuff: true } : {},
  };
}

function visBetween(state, multiset, extra = {}) {
  return {
    state,
    ante_num: 2,
    round_num: 4,
    hand: { count: 0, cards: [] },
    jokers: { limit: 5, cards: [] },
    blinds: { small: { status: 'SELECT', type: 'SMALL', name: 'Small Blind', score: 800 } },
    ...(multiset ? { deckMultiset: multiset } : {}),
    ...extra,
  };
}

function visInRound(cards, { boss = null, ante = 2, round = 4, jokers = [], consumables = [], handsPlayed = 0, discardsUsed = 0 } = {}) {
  return {
    state: 'SELECTING_HAND',
    ante_num: ante,
    round_num: round,
    round: { hands_played: handsPlayed, discards_used: discardsUsed, hands_left: 4, discards_left: 3, chips: 0 },
    blinds: boss
      ? { boss: { status: 'CURRENT', type: 'BOSS', name: boss, score: 1600 } }
      : { small: { status: 'CURRENT', type: 'SMALL', name: 'Small Blind', score: 800 } },
    hand: { count: cards.length, cards },
    jokers: { limit: 5, cards: jokers },
    consumables: { limit: 2, cards: consumables },
  };
}

function poolSum(pool) {
  return pool.reduce((s, e) => s + e.count, 0);
}

test('round-belief: conteo exacto con duplicados, carta retenida 3 turnos, reordenamiento, tarot confirmado, reintento idempotente y reinicio', () => {
  const deck = makeStdMultiset();
  // Add a duplicate AS so the 53-card deck has 2× AS.
  deck.push({ suit: 'S', rank: 'A', enhancement: 'none', edition: 'base', seal: 'none', bonus: 0 });
  const tr = { knownDeckUnmodified: false };
  const belief = createRoundBeliefTracker();

  const bSelect = visBetween('BLIND_SELECT', deck);
  belief.observeBetweenRound(bSelect, tr);

  // Initial hand of 5 cards including BOTH duplicate AS + KH + 9D + 2C -> 48 remaining in draw pile.
  const h1 = visInRound([
    cardObj('A', 'S', { id: 1 }),
    cardObj('A', 'S', { id: 2 }),
    cardObj('K', 'H', { id: 3 }),
    cardObj('9', 'D', { id: 4 }),
    cardObj('2', 'C', { id: 5 }),
  ]);
  belief.confirmAction({ actionId: 1, beforeVisible: bSelect, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: tr });

  let db = belief.getDrawBelief();
  assert.equal(db.kind, 'exact');
  assert.equal(db.drawCount, 48);
  assert.equal(poolSum(db.pool), 48);
  assert.equal(db.pool.some(e => e.card.rank === 'A' && e.card.suit === 'S'), false, 'Ambos AS en mano deben haberse descontado exactamente una vez.');

  // Idempotent retry of same actionId=1 must NOT double-decrement!
  belief.confirmAction({ actionId: 1, beforeVisible: bSelect, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: tr });
  assert.equal(belief.getDrawBelief().drawCount, 48);

  // Turn 1: Rearrange consumes zero cards.
  belief.confirmAction({ actionId: 2, beforeVisible: h1, decision: { method: 'rearrange', params: { jokers: [] } }, afterVisible: h1, tracker: tr });
  assert.equal(belief.getDrawBelief().drawCount, 48);

  // Turn 2: Confirmed Chariot turns index 2 (KH) into Steel KH (retained!). Must NOT subtract KH again.
  const h1WithChariot = visInRound(h1.hand.cards, { consumables: [{ id: 9, set: 'TAROT', key: 'c_chariot' }] });
  const h2 = visInRound([
    cardObj('A', 'S', { id: 1 }),
    cardObj('A', 'S', { id: 2 }),
    cardObj('K', 'H', { id: 3, enh: 'STEEL' }),
    cardObj('9', 'D', { id: 4 }),
    cardObj('2', 'C', { id: 5 }),
  ]);
  belief.confirmAction({
    actionId: 3,
    beforeVisible: h1WithChariot,
    decision: { method: 'use', params: { consumable: 0, cards: [2] } },
    afterVisible: h2,
    tracker: tr,
  });
  db = belief.getDrawBelief();
  assert.equal(db.kind, 'exact');
  assert.equal(db.drawCount, 48);

  // Turn 3: Discard [3, 4] (9D, 2C), keep AS, AS, KH[STEEL] (retained for 3rd turn!), draw 7S, 6H -> 46 left.
  const h3 = visInRound([
    cardObj('A', 'S', { id: 1 }),
    cardObj('A', 'S', { id: 2 }),
    cardObj('K', 'H', { id: 3, enh: 'STEEL' }),
    cardObj('7', 'S', { id: 6 }),
    cardObj('6', 'H', { id: 7 }),
  ], { discardsUsed: 1 });
  belief.confirmAction({
    actionId: 4,
    beforeVisible: h2,
    decision: { method: 'discard', params: { cards: [3, 4] } },
    afterVisible: h3,
    tracker: tr,
  });
  db = belief.getDrawBelief();
  assert.equal(db.kind, 'exact');
  assert.equal(db.drawCount, 46);
  assert.equal(poolSum(db.pool), 46);
  assert.equal(db.pool.some(e => e.card.rank === '7' && e.card.suit === 'S'), false);

  // Turn 4: Play [3, 4] (7S, 6H), still keeping AS, AS, KH[STEEL], draw 5D, 4C -> 44 left.
  const h4 = visInRound([
    cardObj('A', 'S', { id: 1 }),
    cardObj('A', 'S', { id: 2 }),
    cardObj('K', 'H', { id: 3, enh: 'STEEL' }),
    cardObj('5', 'D', { id: 8 }),
    cardObj('4', 'C', { id: 9 }),
  ], { handsPlayed: 1, discardsUsed: 1 });
  belief.confirmAction({
    actionId: 5,
    beforeVisible: h3,
    decision: { method: 'play', params: { cards: [3, 4] } },
    afterVisible: h4,
    tracker: tr,
  });
  db = belief.getDrawBelief();
  assert.equal(db.kind, 'exact');
  assert.equal(db.drawCount, 44);
  assert.equal(poolSum(db.pool), 44);

  // Leaving blind (ROUND_EVAL -> SHOP) resets blind state cleanly.
  belief.confirmAction({ actionId: 6, beforeVisible: h4, decision: { method: 'play', params: { cards: [0, 1] } }, afterVisible: { state: 'ROUND_EVAL' }, tracker: tr });
  assert.equal(belief.getDrawBelief().kind, 'unknown');
});

test('round-belief: identidad contable exacta de The House (52 -> 8 ocultas -> descarte 5 ocultas + 5 visibles => U=47 = 39+3+5)', () => {
  const deck = makeStdMultiset();
  const belief = createRoundBeliefTracker();
  const bSelect = visBetween('BLIND_SELECT', deck, {
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'The House', score: 1600 } },
  });
  belief.observeBetweenRound(bSelect, {});

  const hidden8 = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, state: { hidden: true } }));
  const h1 = visInRound(hidden8, { boss: 'The House' });
  belief.confirmAction({ actionId: 10, beforeVisible: bSelect, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: {} });

  let db = belief.getDrawBelief();
  assert.equal(db.kind, 'exchangeable');
  assert.equal(db.drawCount, 44);
  assert.equal(db.hiddenInHand, 8);
  assert.equal(db.hiddenRemoved, 0);
  assert.equal(poolSum(db.pool), 52);

  // Discard 5 hidden [0..4] and receive 5 visible cards!
  const h2 = visInRound([
    cardObj('Q', 'C', { id: 20 }),
    cardObj('10', 'H', { id: 21 }),
    cardObj('8', 'D', { id: 22 }),
    cardObj('7', 'S', { id: 23 }),
    cardObj('6', 'C', { id: 24 }),
    { id: 6, state: { hidden: true } },
    { id: 7, state: { hidden: true } },
    { id: 8, state: { hidden: true } },
  ], { boss: 'The House', discardsUsed: 1 });
  belief.confirmAction({ actionId: 11, beforeVisible: h1, decision: { method: 'discard', params: { cards: [0, 1, 2, 3, 4] } }, afterVisible: h2, tracker: {} });

  db = belief.getDrawBelief();
  assert.equal(db.kind, 'exchangeable');
  assert.equal(db.drawCount, 39);
  assert.equal(db.hiddenInHand, 3);
  assert.equal(db.hiddenRemoved, 5);
  assert.equal(poolSum(db.pool), 47);
  assert.equal(poolSum(db.pool), db.drawCount + db.hiddenInHand + db.hiddenRemoved);

  // Discard remaining 3 hidden [5,6,7], receive 3 visible -> hiddenInHand=0, hiddenRemoved=8, drawCount=36, sum(U)=44!
  const h3 = visInRound([
    cardObj('A', 'C', { id: 25 }),
    cardObj('Q', 'C', { id: 20 }),
    cardObj('10', 'H', { id: 21 }),
    cardObj('8', 'D', { id: 22 }),
    cardObj('7', 'S', { id: 23 }),
    cardObj('6', 'C', { id: 24 }),
    cardObj('4', 'H', { id: 26 }),
    cardObj('3', 'S', { id: 27 }),
  ], { boss: 'The House', discardsUsed: 2 });
  belief.confirmAction({ actionId: 12, beforeVisible: h2, decision: { method: 'discard', params: { cards: [5, 6, 7] } }, afterVisible: h3, tracker: {} });

  db = belief.getDrawBelief();
  assert.equal(db.kind, 'exchangeable');
  assert.equal(db.drawCount, 36);
  assert.equal(db.hiddenInHand, 0);
  assert.equal(db.hiddenRemoved, 8);
  assert.equal(poolSum(db.pool), 44);
});

test('round-belief: caída conservadora obligatoria a unknown sin recuperación espuria ante The Mark, Glass, Hiker, Marble, Immolate, imposibles y reanudación sin prefijo', () => {
  const deck = makeStdMultiset();

  // 1. The Mark (conditional face-card hiding) -> unknown immediately while preserving remaining draw size.
  {
    const b = createRoundBeliefTracker();
    const sel = visBetween('BLIND_SELECT', deck, { blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'The Mark', score: 1600 } } });
    b.observeBetweenRound(sel, {});
    const h = visInRound([cardObj('9', 'S'), { id: 2, state: { hidden: true } }], { boss: 'The Mark' });
    b.confirmAction({ actionId: 1, beforeVisible: sel, decision: { method: 'select', params: {} }, afterVisible: h, tracker: {} });
    const db = b.getDrawBelief();
    assert.equal(db.kind, 'unknown');
    assert.equal(db.drawCount, 50);
  }

  // 2. Marble Joker on select -> unknown.
  {
    const b = createRoundBeliefTracker();
    const sel = visBetween('BLIND_SELECT', deck, { jokers: { limit: 5, cards: [{ key: 'j_marble' }] } });
    b.observeBetweenRound(sel, {});
    const h = visInRound([cardObj('9', 'S')]);
    b.confirmAction({ actionId: 1, beforeVisible: sel, decision: { method: 'select', params: {} }, afterVisible: h, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'unknown');
  }

  // 3. Glass card played -> unknown, and subsequent normal play NEVER spuriously recovers inside the same blind!
  {
    const glassDeck = makeStdMultiset();
    glassDeck[0] = { suit: 'S', rank: '2', enhancement: 'glass', edition: 'base', seal: 'none', bonus: 0 };
    const b = createRoundBeliefTracker();
    const sel = visBetween('BLIND_SELECT', glassDeck);
    b.observeBetweenRound(sel, {});
    const h1 = visInRound([cardObj('2', 'S', { enh: 'GLASS' }), cardObj('A', 'H'), cardObj('K', 'D')]);
    b.confirmAction({ actionId: 1, beforeVisible: sel, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'exact');

    const h2 = visInRound([cardObj('A', 'H'), cardObj('K', 'D'), cardObj('Q', 'C')], { handsPlayed: 1 });
    b.confirmAction({ actionId: 2, beforeVisible: h1, decision: { method: 'play', params: { cards: [0] } }, afterVisible: h2, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'unknown');

    // Follow-up ordinary discard stays unknown until next between-round SHOP/BLIND_SELECT!
    const h3 = visInRound([cardObj('A', 'H'), cardObj('K', 'D'), cardObj('J', 'S')], { handsPlayed: 1, discardsUsed: 1 });
    b.confirmAction({ actionId: 3, beforeVisible: h2, decision: { method: 'discard', params: { cards: [2] } }, afterVisible: h3, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'unknown');

    // Next SHOP with canonical multiset recovers cleanly for the NEXT blind!
    const shop = visBetween('SHOP', makeStdMultiset().slice(1));
    b.confirmAction({ actionId: 4, beforeVisible: h3, decision: { method: 'cash_out', params: {} }, afterVisible: shop, tracker: {} });
    const nextSel = visBetween('BLIND_SELECT', makeStdMultiset().slice(1), { round_num: 5 });
    const hNext = visInRound([cardObj('A', 'H')], { round: 5 });
    b.confirmAction({ actionId: 5, beforeVisible: nextSel, decision: { method: 'select', params: {} }, afterVisible: hNext, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'exact');
    assert.equal(b.getDrawBelief().drawCount, 50);
  }

  // 4. Impossible card arrival (card not in D0) -> unknown.
  {
    const b = createRoundBeliefTracker();
    const sel = visBetween('BLIND_SELECT', deck);
    b.observeBetweenRound(sel, {});
    const h1 = visInRound([cardObj('A', 'S'), cardObj('K', 'H')]);
    b.confirmAction({ actionId: 1, beforeVisible: sel, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: {} });
    // Arrival of a second AS (not in standard 52 deck!).
    const h2 = visInRound([cardObj('A', 'S'), cardObj('A', 'S')]);
    b.confirmAction({ actionId: 2, beforeVisible: h1, decision: { method: 'discard', params: { cards: [1] } }, afterVisible: h2, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'unknown');
  }

  // 5. Mid-blind resume without reliable prefix starts at unknown.
  {
    const b = createRoundBeliefTracker();
    const h1 = visInRound([cardObj('A', 'S'), cardObj('K', 'H')]);
    const h2 = visInRound([cardObj('A', 'S'), cardObj('9', 'D')]);
    b.confirmAction({ actionId: 99, beforeVisible: h1, decision: { method: 'discard', params: { cards: [1] } }, afterVisible: h2, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'unknown');
  }

  // 6. Nondeterministic in-round Spectral (c_immolate) -> unknown.
  {
    const b = createRoundBeliefTracker();
    const sel = visBetween('BLIND_SELECT', deck);
    b.observeBetweenRound(sel, {});
    const h1 = visInRound([cardObj('A', 'S'), cardObj('K', 'H')], { consumables: [{ id: 1, set: 'SPECTRAL', key: 'c_immolate' }] });
    b.confirmAction({ actionId: 1, beforeVisible: sel, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'exact');
    const h2 = visInRound([cardObj('A', 'S')]);
    b.confirmAction({ actionId: 2, beforeVisible: h1, decision: { method: 'use', params: { consumable: 0 } }, afterVisible: h2, tracker: {} });
    assert.equal(b.getDrawBelief().kind, 'unknown');
  }
});

test('round-belief (2A Amber Acorn): captura multiconjunto sin orden en SHOP/BLIND_SELECT, actualiza contadores públicos y falla cerrado ante incoherencias', () => {
  const deck = makeStdMultiset();
  const mkJoker = (id, key, effect, { ed = 'BASE', sell = 3 } = {}) => ({
    id, key, label: key, value: { effect }, modifier: { edition: ed }, state: {}, cost: { sell },
  });
  const mkHiddenTrapJoker = id => {
    const stub = { id, state: { hidden: true } };
    for (const field of ['key', 'value', 'modifier', 'cost', 'label']) {
      Object.defineProperty(stub, field, {
        get: () => assert.fail(`Fuga H1: round-belief leyó ${field} en comodín oculto de Amber Acorn`),
      });
    }
    return stub;
  };
  const baseHands = (overrides = {}) => {
    const names = [
      'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
      'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
    ];
    return Object.fromEntries(names.map(n => [n, { level: 1, chips: 20, mult: 2, played: 0, played_this_round: overrides[n] ?? 0 }]));
  };

  // 1. Capture unordered multiset in BLIND_SELECT, stay null in normal blind, activate in Amber Acorn without touching hidden joker fields.
  const preJokers = [
    mkJoker(1, 'j_ramen', 'X2 Mult, loses X0.01 Mult per card discarded'),
    mkJoker(2, 'j_trousers', 'Gains +2 Mult if played hand contains a Two Pair (Currently +28 Mult)'),
    mkJoker(3, 'j_green_joker', '+1 Mult per hand played, -1 Mult per discard (Currently +10 Mult)'),
    mkJoker(4, 'j_square', 'Gains +4 Chips if played hand has exactly 4 cards (Currently +20 Chips)'),
    mkJoker(5, 'j_castle', 'Gains +3 Chips per discarded Heart card (Currently +9 Chips)'),
  ];
  const selA = visBetween('BLIND_SELECT', deck, {
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
    jokers: { limit: 5, cards: preJokers },
  });
  const selB = visBetween('BLIND_SELECT', deck, {
    blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
    jokers: { limit: 5, cards: [...preJokers].reverse() },
  });

  const hidden5 = [101, 102, 103, 104, 105].map(mkHiddenTrapJoker);
  const h1 = {
    ...visInRound([
      cardObj('A', 'H', { id: 1 }), cardObj('K', 'H', { id: 2 }), cardObj('J', 'S', { id: 3 }),
      cardObj('J', 'D', { id: 4 }), cardObj('2', 'C', { id: 5 }), cardObj('2', 'S', { id: 6 }),
    ], { boss: 'Amber Acorn', jokers: hidden5 }),
    hands: baseHands(),
  };

  const bA = createRoundBeliefTracker();
  bA.observeBetweenRound(selA, {});
  assert.equal(bA.getJokerBelief(), null, 'Fuera de ciega oculta debe ser null.');
  bA.confirmAction({ actionId: 1, beforeVisible: selA, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: {} });

  const bB = createRoundBeliefTracker();
  bB.observeBetweenRound(selB, {});
  bB.confirmAction({ actionId: 1, beforeVisible: selB, decision: { method: 'select', params: {} }, afterVisible: h1, tracker: {} });

  assert.equal(JSON.stringify(bA.getJokerBelief()), JSON.stringify(bB.getJokerBelief()), 'Permutar comodines en BLIND_SELECT produce el mismo multiconjunto canónico.');
  assert.equal(bA.getJokerBelief().kind, 'unordered_multiset');
  assert.equal(bA.getJokerBelief().jokers.length, 5);

  // 2. Public discard of 2 Hearts ([0, 1]) -> Ramen 200->198, Green 10->9, Castle 9->15.
  const h2 = {
    ...visInRound([
      cardObj('9', 'C', { id: 7 }), cardObj('8', 'D', { id: 8 }), cardObj('J', 'S', { id: 3 }),
      cardObj('J', 'D', { id: 4 }), cardObj('2', 'C', { id: 5 }), cardObj('2', 'S', { id: 6 }),
    ], { boss: 'Amber Acorn', jokers: [201, 202, 203, 204, 205].map(mkHiddenTrapJoker), discardsUsed: 1 }),
    hands: baseHands(),
  };
  bA.confirmAction({ actionId: 2, beforeVisible: h1, decision: { method: 'discard', params: { cards: [0, 1] } }, afterVisible: h2, tracker: {} });
  const afterDisc = Object.fromEntries(bA.getJokerBelief().jokers.map(j => [j.catalogId, j.counters]));
  assert.equal(afterDisc.ramen.x100, 198);
  assert.equal(afterDisc.green_joker.mult, 9);
  assert.equal(afterDisc.castle.chips, 15);

  // 3. Public play of 4-card Two Pair ([2, 3, 4, 5]) -> Green 9->10, Trousers 28->30, Square 20->24.
  const h3 = {
    ...visInRound([
      cardObj('9', 'C', { id: 7 }), cardObj('8', 'D', { id: 8 }),
      cardObj('7', 'S', { id: 9 }), cardObj('6', 'H', { id: 10 }),
      cardObj('5', 'D', { id: 11 }), cardObj('4', 'C', { id: 12 }),
    ], { boss: 'Amber Acorn', jokers: [301, 302, 303, 304, 305].map(mkHiddenTrapJoker), handsPlayed: 1, discardsUsed: 1 }),
    hands: baseHands({ 'Two Pair': 1 }),
  };
  bA.confirmAction({ actionId: 3, beforeVisible: h2, decision: { method: 'play', params: { cards: [2, 3, 4, 5] } }, afterVisible: h3, tracker: {} });
  const afterPlay = Object.fromEntries(bA.getJokerBelief().jokers.map(j => [j.catalogId, j.counters]));
  assert.equal(afterPlay.green_joker.mult, 10);
  assert.equal(afterPlay.trousers.mult, 30);
  assert.equal(afterPlay.square.chips, 24);

  // 4. Hidden card discarded -> Castle counter conservatively nulled (never guessed), belief still active!
  const h3WithHidden = {
    ...h3,
    hand: { count: 2, cards: [{ id: 99, state: { hidden: true } }, cardObj('8', 'D', { id: 8 })] },
  };
  bA.confirmAction({ actionId: 4, beforeVisible: h3WithHidden, decision: { method: 'discard', params: { cards: [0] } }, afterVisible: h3, tracker: {} });
  const afterHidDisc = Object.fromEntries(bA.getJokerBelief().jokers.map(j => [j.catalogId, j.counters]));
  assert.equal(afterHidDisc.castle.chips, null);
  assert.equal(afterHidDisc.ramen.x100, 197);

  // 5. Joker count mismatch inside blind -> MUST fail closed immediately to null!
  const hLostJoker = { ...h3, jokers: { limit: 5, cards: [401, 402, 403, 404].map(mkHiddenTrapJoker) } };
  bA.confirmAction({ actionId: 5, beforeVisible: h3, decision: { method: 'rearrange', params: { jokers: [0, 1, 2, 3] } }, afterVisible: hLostJoker, tracker: {} });
  assert.equal(bA.getJokerBelief(), null);

  // 6. Fail-closed on Ceremonial Dagger at blind enter (even if count accidentally matched) AND on enter count mismatch.
  {
    const bDagger = createRoundBeliefTracker();
    const selDagger = visBetween('BLIND_SELECT', deck, {
      blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
      jokers: { limit: 5, cards: [mkJoker(1, 'j_ceremonial', 'Currently +20 Mult'), mkJoker(2, 'j_ramen', 'X2 Mult')] },
    });
    bDagger.observeBetweenRound(selDagger, {});
    const hEnter2 = visInRound([cardObj('A', 'S')], { boss: 'Amber Acorn', jokers: [501, 502].map(mkHiddenTrapJoker) });
    bDagger.confirmAction({ actionId: 10, beforeVisible: selDagger, decision: { method: 'select', params: {} }, afterVisible: hEnter2, tracker: {} });
    assert.equal(bDagger.getJokerBelief(), null, 'Ceremonial Dagger debe fallar cerrado a null.');
  }

  // 7. Fail-closed when Ramen hits <= X1.00 during blind.
  {
    const bRamen = createRoundBeliefTracker();
    const selRamen = visBetween('BLIND_SELECT', deck, {
      blinds: { boss: { status: 'SELECT', type: 'BOSS', name: 'Amber Acorn', score: 100000 } },
      jokers: { limit: 5, cards: [mkJoker(1, 'j_ramen', 'X1.02 Mult, loses X0.01 Mult per card discarded')] },
    });
    bRamen.observeBetweenRound(selRamen, {});
    const hR1 = visInRound([cardObj('A', 'S'), cardObj('K', 'H'), cardObj('Q', 'D')], { boss: 'Amber Acorn', jokers: [mkHiddenTrapJoker(601)] });
    bRamen.confirmAction({ actionId: 20, beforeVisible: selRamen, decision: { method: 'select', params: {} }, afterVisible: hR1, tracker: {} });
    assert.ok(bRamen.getJokerBelief());
    bRamen.confirmAction({ actionId: 21, beforeVisible: hR1, decision: { method: 'discard', params: { cards: [0, 1] } }, afterVisible: hR1, tracker: {} });
    assert.equal(bRamen.getJokerBelief(), null, 'Si Ramen llega a <=1.00 debe fallar cerrado a null.');
  }

  // 8. Fail-closed on mid-blind resume without SHOP/BLIND_SELECT prefix.
  {
    const bMid = createRoundBeliefTracker();
    bMid.confirmAction({ actionId: 30, beforeVisible: h1, decision: { method: 'discard', params: { cards: [0] } }, afterVisible: h2, tracker: {} });
    assert.equal(bMid.getJokerBelief(), null);
  }
});
