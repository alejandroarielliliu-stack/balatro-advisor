import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseState } from '../src/state/validation.js';
import type { GameStateV02, JokerInstance } from '../src/state/model.js';
import { scoreHand } from '../src/rules/scoring.js';
import { verifyOrScoreEfhiii } from '../src/reference/efhiii-scoring.js';
import { Hand as EfhiiiHand } from '../src/reference/vendor/efhiii-sim.js';
import { estimateFastBlindMc } from '../src/advisor/fast-blind-mc.js';
import type { FastBlindMcDecisionEvent } from '../src/advisor/fast-blind-mc.js';
import { jokerDefinition, standardDeck } from '../src/catalog/initial.js';
import type { Card, HandId } from '../src/catalog/initial.js';
import { known, success } from './helpers.js';

const unknown = (reason: string) => ({ status: 'unknown', reason } as const);

function makeBaseState(opts: {
  money?: number;
  hands?: number;
  discards?: number;
  handSize?: number;
  bossId?: string;
  target?: number;
  ante?: number;
  jokers?: JokerInstance[];
  deckCards?: Card[];
  handCounts?: Partial<Record<HandId, number>>;
} = {}): GameStateV02 {
  const s = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8'))) as GameStateV02;
  const ante = opts.ante ?? 4;
  const bossId = opts.bossId ?? 'none';
  const kind = bossId === 'none' ? 'small' : 'boss';
  s.schemaVersion = '0.2';
  s.phase = 'shop';
  s.phaseData = { origin: known({ ante, kind: kind === 'boss' ? 'big' : 'small' }) };
  s.observed.money = known(opts.money ?? 20);
  s.observed.jokers = known(opts.jokers ?? []);
  s.observed.resources.handsPerRound = known(opts.hands ?? 4);
  s.observed.resources.discardsPerRound = known(opts.discards ?? 0);
  s.observed.resources.handSize = known(opts.handSize ?? 8);
  const target = opts.target ?? 100000;
  s.observed.nextBlind = known({ ante, kind, bossId: known(bossId), target: known(target), reward: known(5) });
  if (kind === 'boss') {
    s.observed.visibleBoss = known({ ante, kind: 'boss', bossId: known(bossId), target: known(target), reward: known(5) });
  }
  if (opts.deckCards) {
    s.observed.deck = known({ cards: opts.deckCards });
  }
  if (opts.handCounts) {
    const prevCtx = s.observed.jokerContext?.status === 'known' ? s.observed.jokerContext.value : {};
    const existing = prevCtx.handCounts ?? {};
    const nextCounts = { ...existing };
    for (const [k, v] of Object.entries(opts.handCounts)) {
      nextCounts[k as HandId] = known(v);
    }
    s.observed.jokerContext = known({ ...prevCtx, handCounts: nextCounts });
  }
  return s;
}

function makeJoker(
  id: string,
  counters: Record<string, ReturnType<typeof known<number>> | ReturnType<typeof unknown>> = {},
  instanceId = `j-${id}`,
): JokerInstance {
  return {
    instanceId,
    catalogId: id,
    edition: known('base'),
    stickers: known([]),
    sellValue: known(jokerDefinition(id)?.sell ?? 3),
    counters,
  };
}

function makeDeck(specs: Array<Partial<Card> & { rank: Card['rank']; suit: Card['suit'] }>): Card[] {
  return specs.map((spec, idx) => ({
    instanceId: spec.instanceId ?? `${spec.rank}${spec.suit}#${idx}`,
    rank: spec.rank,
    suit: spec.suit,
    edition: spec.edition ?? 'base',
    enhancement: spec.enhancement ?? 'none',
    seal: spec.seal ?? 'none',
    extraChips: spec.extraChips ?? 0,
    ...(spec.debuff ? { debuff: true } : {}),
  }));
}

// 1. T-SCORE-RAISED-FIST: scoring.ts must use rank nominal value (2..10, J/Q/K=10, A=11), never Bonus +30 or Hiker extraChips.
test('T-SCORE-RAISED-FIST: Raised Fist usa valor nominal de rango sin Bonus (+30) ni extraChips y respeta empates y debuffs', () => {
  const sPlain = makeBaseState({ hands: 5, discards: 3, target: 5000, jokers: [makeJoker('raised_fist')] });
  const deckBonus = standardDeck();
  const kcBonus = deckBonus.find(c => c.instanceId === 'KC')!;
  kcBonus.enhancement = 'bonus';
  kcBonus.extraChips = 25;
  const sBonus = makeBaseState({ hands: 5, discards: 3, target: 5000, jokers: [makeJoker('raised_fist')], deckCards: deckBonus });

  // VL5A2AJP #191 pattern: playing Pair of Aces with K♣ (plain vs Bonus +30 + Hiker +25) held alongside A♦.
  // Pair L1 = (10 + 11 + 11) chips * (2 + 2*10) mult = 32 * 22 = 704 (never 32 * (2 + 2*(10+30+25)) = 4,224).
  const resPlain = success(scoreHand(sPlain, { cardIds: ['AS', 'AH'], heldCardIds: ['KC', 'AD'], discardsRemaining: 3 }));
  const resBonus = success(scoreHand(sBonus, { cardIds: ['AS', 'AH'], heldCardIds: ['KC', 'AD'], discardsRemaining: 3 }));
  assert.equal(resPlain.score, 704);
  assert.equal(resBonus.score, 704, 'Bonus +30 y extraChips no deben inflar Raised Fist');

  // Ace lowest held uses 11 (*2 = +22 Mult): 32 * (2 + 22) = 768.
  const resAce = success(scoreHand(sPlain, { cardIds: ['AS', 'AH'], heldCardIds: ['AD'], discardsRemaining: 3 }));
  assert.equal(resAce.score, 768);

  // Tie-break: rightmost lowest card wins (Red Seal on rightmost 4 triggers Raised Fist twice: +16 Mult).
  const deckTie = standardDeck();
  deckTie.find(c => c.instanceId === '4D')!.seal = 'red';
  const sTie = makeBaseState({ hands: 5, discards: 3, target: 5000, jokers: [makeJoker('raised_fist')], deckCards: deckTie });
  const resTieRight = success(scoreHand(sTie, { cardIds: ['AS', 'AH'], heldCardIds: ['4S', '4D'], discardsRemaining: 3 }));
  assert.equal(resTieRight.score, 32 * (2 + 8 + 8));

  // Debuffed lowest card absorbs Raised Fist and contributes +0 Mult (does not fall back to K♣).
  const deckDeb = standardDeck();
  deckDeb.find(c => c.instanceId === '2S')!.debuff = true;
  const sDeb = makeBaseState({ hands: 5, discards: 3, target: 5000, jokers: [makeJoker('raised_fist')], deckCards: deckDeb });
  const resDeb = success(scoreHand(sDeb, { cardIds: ['AS', 'AH'], heldCardIds: ['2S', 'KC'], discardsRemaining: 3 }));
  assert.equal(resDeb.score, 32 * 2);
});

// 2. T-MC-RAMEN-X100: fast-blind-mc uses observed x100 and per-card discard decay, never inventing ×1.85 when unknown.
test('T-MC-RAMEN-X100: Ramen usa contador real (×1.54 / ×1.52), decae por descarte (-0.01/carta) y no inventa ×1.85 si es desconocido', () => {
  // Uniform 20-card deck of 2♠ -> every 5-card play is Flush Five (160 + 10 = 170 chips, 16 mult -> base 2,720 per hand).
  const uniformDeck = makeDeck(Array.from({ length: 20 }, (_, i) => ({
    instanceId: `2S#${i}`, rank: '2' as const, suit: 'S' as const,
  })));

  // 0 discards, 1 hand: base = 170 * 16 = 2720.
  const runZeroDisc = (x100Fact: ReturnType<typeof known<number>> | ReturnType<typeof unknown>) => {
    const st = makeBaseState({
      hands: 1, discards: 0, handSize: 5, target: 999999,
      jokers: [makeJoker('ramen', { x100: x100Fact })],
      deckCards: uniformDeck,
    });
    const res = estimateFastBlindMc(st, { samples: 4 });
    assert.equal(res.status, 'estimated');
    return res.meanScore;
  };

  assert.equal(runZeroDisc(known(154)), Math.floor(170 * (16 * 1.54))); // VL5A3GTZ ×1.54 -> 4188
  assert.equal(runZeroDisc(known(152)), Math.floor(170 * (16 * 1.52))); // VL5AT77G ×1.52 -> 4134
  // Unknown x100 MUST NOT invent ×1.85 (which would give 5032): conservative floor ×1.0 -> 2720.
  assert.equal(runZeroDisc(unknown('No expuesto')), 2720);

  // 15 discarded cards (3 discards × 5 cards) before 1 hand:
  // Force 3 full 5-card discards by using a mixed deck of 20 cards where first 15 draws are un-paired junk?
  // Simpler: use target=999999 with 3 discards, handSize=5, 20 cards all unique-ish or verify via high target where
  // bestPlay < pace triggers 3 discards of 5 cards (all 3 discards happen on The House with all cards face-down? No,
  // visible cards of 5 distinct ranks/suits still have bestPlay=high_card < pace, keep=1 scoring card -> discards 4;
  // with The House initial 5 hidden -> discards 5, then we check exact discarded count!).
  // Even cleaner: verify exact decay on 3 discards × 5 hidden cards via 20-card deck of 2♠ under The House?
  // In The House, initial hand (5 hidden) discards 5, next draw is visible (5×2♠ -> keeps Flush Five = 5 cards, 0 to discard).
  // Use 30 cards with 2♠ and 1 discard of 5 hidden cards under The House: discardedCardsCount = 5 -> ×1.49 and ×1.47!
  const houseDeck30 = makeDeck(Array.from({ length: 30 }, (_, i) => ({
    instanceId: `2S#${i}`, rank: '2' as const, suit: 'S' as const,
  })));
  const runHouseDiscard5 = (x100: number) => {
    const st = makeBaseState({
      hands: 1, discards: 1, handSize: 5, bossId: 'the_house', target: 999999,
      jokers: [makeJoker('ramen', { x100: known(x100) })],
      deckCards: houseDeck30,
    });
    const events: FastBlindMcDecisionEvent[] = [];
    const res = estimateFastBlindMc(st, { samples: 2, onDecision: e => events.push(e) });
    assert.equal(res.status, 'estimated');
    assert.equal(events.filter(e => e.trial === 0 && e.action === 'discard')[0]?.playCardIndices.length, 5);
    return res.meanScore;
  };
  // After 5 discarded cards: 1.54 -> 1.49 (170 * 16 * 1.49 = 4052), 1.52 -> 1.47 (170 * 16 * 1.47 = 3998).
  assert.equal(runHouseDiscard5(154), Math.floor(170 * (16 * 1.49)));
  assert.equal(runHouseDiscard5(152), Math.floor(170 * (16 * 1.47)));
});

// 3. T-MC-ANCIENT-SUIT: fast-blind-mc respects observed Ancient Joker suit across all trials and randomizes only when unknown.
test('T-MC-ANCIENT-SUIT: Ancient Joker mantiene el palo público conocido (Corazones/Tréboles) en todas las muestras y sortea solo si es desconocido', () => {
  const heartsDeck = makeDeck(Array.from({ length: 12 }, (_, i) => ({
    instanceId: `2H#${i}`, rank: '2' as const, suit: 'H' as const,
  })));
  const clubsDeck = makeDeck(Array.from({ length: 12 }, (_, i) => ({
    instanceId: `2C#${i}`, rank: '2' as const, suit: 'C' as const,
  })));

  // VL5AE2M5: Ancient Joker on Hearts (suit = 1)
  const suitsH = new Set<number>();
  const estHeartsMatch = estimateFastBlindMc(
    makeBaseState({ hands: 1, discards: 0, handSize: 5, target: 999999, jokers: [makeJoker('ancient', { suit: known(1) })], deckCards: heartsDeck }),
    { samples: 16, onDecision: e => { if (e.ancientSuitUsed !== null) suitsH.add(e.ancientSuitUsed); } },
  );
  const estHeartsMiss = estimateFastBlindMc(
    makeBaseState({ hands: 1, discards: 0, handSize: 5, target: 999999, jokers: [makeJoker('ancient', { suit: known(1) })], deckCards: clubsDeck }),
    { samples: 16 },
  );
  assert.equal(estHeartsMatch.status, 'estimated');
  assert.equal(estHeartsMiss.status, 'estimated');
  assert.deepEqual([...suitsH], [1]);
  // 5 Hearts ×1.5^5 = 7.59375× vs 0 Hearts ×1.0
  assert.equal(estHeartsMatch.meanScore, Math.floor(170 * (16 * Math.pow(1.5, 5))));
  assert.equal(estHeartsMiss.meanScore, 2720);

  // VL5AH29L: Ancient Joker on Clubs (suit = 3)
  const suitsC = new Set<number>();
  const estClubsMatch = estimateFastBlindMc(
    makeBaseState({ hands: 1, discards: 0, handSize: 5, target: 999999, jokers: [makeJoker('ancient', { suit: known(3) })], deckCards: clubsDeck }),
    { samples: 16, onDecision: e => { if (e.ancientSuitUsed !== null) suitsC.add(e.ancientSuitUsed); } },
  );
  assert.equal(estClubsMatch.status, 'estimated');
  assert.deepEqual([...suitsC], [3]);
  assert.equal(estClubsMatch.meanScore, Math.floor(170 * (16 * Math.pow(1.5, 5))));

  // Unknown suit: must sample multiple suits across 32 trials (never fix/leak a single suit).
  const suitsUnknown = new Set<number>();
  estimateFastBlindMc(
    makeBaseState({ hands: 1, discards: 0, handSize: 5, target: 999999, jokers: [makeJoker('ancient', { suit: unknown('No observado') })], deckCards: heartsDeck }),
    { samples: 32, onDecision: e => { if (e.ancientSuitUsed !== null) suitsUnknown.add(e.ancientSuitUsed); } },
  );
  assert.ok(suitsUnknown.size >= 3, `Ancient con palo desconocido debe variar entre muestras (vistos=${[...suitsUnknown]})`);
});

// 4. T-MC-TOOTH-CASH + The Ox: fast-blind-mc deducts per-card cash in The Tooth (carrying over across hands) and zeroes cash in The Ox.
test('T-MC-TOOTH-CASH: The Tooth descuenta $1/carta antes de Bull/Bootstraps y arrastra saldo; The Ox vacía dinero a $0', () => {
  // Deck of 20 identical 2♠ (handSize=5 -> always plays 5-card Flush Five: 170 chips, 16 mult base).
  const uniformDeck = makeDeck(Array.from({ length: 20 }, (_, i) => ({
    instanceId: `2S#${i}`, rank: '2' as const, suit: 'S' as const,
  })));

  // VL5A3GTZ pattern: Bull + Bootstraps starting at $31 in The Tooth over 2 hands (5 cards each):
  // Hand 1: $31 - $5 = $26 -> Bull +52 chips, Bootstraps +10 mult -> (170+52) * (16+10) = 222 * 26 = 5,772
  // Hand 2: $26 - $5 = $21 (crosses $25 boundary!) -> Bull +42 chips, Bootstraps +8 mult -> (170+42) * (16+8) = 212 * 24 = 5,088
  // Total = 10,860 (old buggy code used fixed $31 on both hands -> 2 * (232 * 28) = 12,992).
  const toothEvents: FastBlindMcDecisionEvent[] = [];
  const toothRes = estimateFastBlindMc(
    makeBaseState({
      money: 31, hands: 2, discards: 0, handSize: 5, bossId: 'the_tooth', target: 999999,
      jokers: [makeJoker('bull'), makeJoker('bootstraps')],
      deckCards: uniformDeck,
    }),
    { samples: 2, onDecision: e => { if (e.trial === 0) toothEvents.push(e); } },
  );
  assert.equal(toothRes.status, 'estimated');
  assert.equal(toothEvents.length, 2);
  assert.equal(toothEvents[0]!.moneyBefore, 31);
  assert.equal(toothEvents[0]!.moneyAfter, 26);
  assert.equal(toothEvents[0]!.resolvedScore, 222 * 26);
  assert.equal(toothEvents[1]!.moneyBefore, 26);
  assert.equal(toothEvents[1]!.moneyAfter, 21);
  assert.equal(toothEvents[1]!.resolvedScore, 212 * 24);
  assert.equal(toothRes.meanScore, 222 * 26 + 212 * 24);

  // Compare 1-card play vs 5-card play on The Tooth (handSize=1 -> deducts $1 -> $30 -> Bull +60, Bootstraps +12).
  const toothOneEvents: FastBlindMcDecisionEvent[] = [];
  estimateFastBlindMc(
    makeBaseState({
      money: 31, hands: 1, discards: 0, handSize: 1, bossId: 'the_tooth', target: 999999,
      jokers: [makeJoker('bull'), makeJoker('bootstraps')],
      deckCards: uniformDeck,
    }),
    { samples: 1, onDecision: e => toothOneEvents.push(e) },
  );
  assert.equal(toothOneEvents[0]!.moneyAfter, 30);
  // High Card L1 (5 + 2 + 60) * (1 + 12) = 67 * 13 = 871
  assert.equal(toothOneEvents[0]!.resolvedScore, 67 * 13);

  // VL5AT77G pattern: The Ox with Bull ($30) and most-played hand = flush_five (played=12):
  // Hand 1 plays flush_five -> money drops to $0 BEFORE Bull scores -> Bull adds +0 on Hand 1 AND Hand 2!
  const oxEvents: FastBlindMcDecisionEvent[] = [];
  const oxRes = estimateFastBlindMc(
    makeBaseState({
      money: 30, hands: 2, discards: 0, handSize: 5, bossId: 'the_ox', target: 999999,
      jokers: [makeJoker('bull')],
      deckCards: uniformDeck,
      handCounts: { flush_five: 12, pair: 3 },
    }),
    { samples: 2, onDecision: e => { if (e.trial === 0) oxEvents.push(e); } },
  );
  assert.equal(oxRes.status, 'estimated');
  assert.equal(oxEvents[0]!.moneyBefore, 30);
  assert.equal(oxEvents[0]!.moneyAfter, 0);
  assert.equal(oxEvents[0]!.resolvedScore, 170 * 16);
  assert.equal(oxEvents[1]!.moneyBefore, 0);
  assert.equal(oxEvents[1]!.resolvedScore, 170 * 16);
  assert.equal(oxRes.meanScore, 2 * 170 * 16);
});

// 5. T-MC-HIDDEN-HELD: ex-ante play selection in fast-blind-mc MUST NOT peek at face-down held card identities.
test('T-MC-HIDDEN-HELD: en The House variar solo cartas retenidas ocultas (Baron/Steel/Blackboard) da idéntica decisión ex ante y puede variar la resolución del mundo', () => {
  // Build two 16-card decks with identical card positions so trial 0's shuffle places the SAME 5 visible cards
  // after the initial 5-card hidden discard, while the 3 remaining hidden cards differ completely:
  // Scenario A: all hidden-slot cards are K♠ Steel (Baron ×1.5 + Steel ×1.5 + Blackboard ×3!)
  // Scenario B: those exact deck slots are 2♥ plain (no Baron, no Steel, breaks Blackboard!)
  // Because shuffle order depends ONLY on deck length and trial RNG seed, we first discover which 3 indices
  // remain hidden after step 1 discard in trial 0 on a 16-card deck, and vary ONLY those 3 slots!
  const baseCards: Card[] = makeDeck([
    { rank: 'A', suit: 'S' }, { rank: 'A', suit: 'C' },
    { rank: 'Q', suit: 'S' }, { rank: 'Q', suit: 'C' },
    { rank: '9', suit: 'S' }, { rank: '8', suit: 'C' },
    { rank: '7', suit: 'S' }, { rank: '6', suit: 'C' },
    { rank: '5', suit: 'S' }, { rank: '4', suit: 'C' },
    { rank: 'J', suit: 'S' }, { rank: '10', suit: 'C' },
    { rank: '9', suit: 'C' }, { rank: '8', suit: 'S' },
    { rank: '7', suit: 'C' }, { rank: '6', suit: 'S' },
  ]);

  // Probe trial 0 on The House (handSize=8, discards=1 -> step 1 discards 5 hidden, step 2 has 3 hidden + 5 visible).
  const probeEvents: FastBlindMcDecisionEvent[] = [];
  estimateFastBlindMc(
    makeBaseState({
      hands: 1, discards: 1, handSize: 8, bossId: 'the_house', target: 999999,
      jokers: [makeJoker('baron'), makeJoker('blackboard'), makeJoker('raised_fist')],
      deckCards: baseCards,
    }),
    { samples: 1, onDecision: e => probeEvents.push(e) },
  );
  assert.equal(probeEvents[0]?.action, 'discard');
  assert.equal(probeEvents[1]?.action, 'play');
  assert.equal(probeEvents[1]?.hiddenCount, 3);

  // Identify the 3 hidden indices that stayed in hand at step 2 by simulating the exact same 16-card shuffle:
  // All indices NOT in discard(5) and NOT drawn as the 5 visible cards (positions 8..12) are positions 5,6,7 of deckOrder!
  // We can simply vary positions that were NOT played and NOT discarded: wait — better yet, inspect which indices
  // weren't in discard(5) and weren't in play, or mutate ALL non-visible indices? Wait: we know the exact 5 discarded
  // indices from probeEvents[0].playCardIndices, AND we can identify the exact 3 remaining hidden indices directly!
  // Even cleaner: replicate the 3-line Fisher-Yates from trial=0 to get exact deckOrder[5..7] (the 3 hidden held cards)!
  const deckA = structuredClone(baseCards);
  const deckB = structuredClone(baseCards);
  // Compute trial=0 Fisher-Yates (same deterministic seed as fast-blind-mc trial=0) to target ONLY deckOrder[5..7].
  let a = (Math.imul(1, 0x9e3779b9) ^ 0x517cc1b7) >>> 0;
  const rng = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const order = Array.from({ length: 16 }, (_, i) => i);
  for (let i = 15; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = order[i]!; order[i] = order[j]!; order[j] = tmp;
  }
  const hiddenRemainingSlots = [order[5]!, order[6]!, order[7]!];
  for (const idx of hiddenRemainingSlots) {
    deckA[idx] = { ...deckA[idx]!, rank: 'K', suit: 'S', enhancement: 'steel' };
    deckB[idx] = { ...deckB[idx]!, rank: '2', suit: 'H', enhancement: 'none' };
  }

  const evA: FastBlindMcDecisionEvent[] = [];
  const evB: FastBlindMcDecisionEvent[] = [];
  estimateFastBlindMc(
    makeBaseState({
      hands: 1, discards: 1, handSize: 8, bossId: 'the_house', target: 999999,
      jokers: [makeJoker('baron'), makeJoker('blackboard'), makeJoker('raised_fist')],
      deckCards: deckA,
    }),
    { samples: 1, onDecision: e => evA.push(e) },
  );
  estimateFastBlindMc(
    makeBaseState({
      hands: 1, discards: 1, handSize: 8, bossId: 'the_house', target: 999999,
      jokers: [makeJoker('baron'), makeJoker('blackboard'), makeJoker('raised_fist')],
      deckCards: deckB,
    }),
    { samples: 1, onDecision: e => evB.push(e) },
  );

  // Ex-ante decision (action, playCardIndices, previewScore) MUST be identical under both hidden-card worlds!
  assert.equal(evA[1]!.hiddenCount, 3);
  assert.equal(evB[1]!.hiddenCount, 3);
  assert.equal(evA[1]!.action, evB[1]!.action);
  assert.deepEqual(evA[1]!.playCardIndices, evB[1]!.playCardIndices);
  assert.equal(evA[1]!.previewScore, evB[1]!.previewScore, 'previewScore ex ante no puede depender de cartas boca abajo');

  // World resolution (resolvedScore) legitimately differs because Scenario A held 3 Steel Kings (Baron+Steel+Blackboard).
  assert.ok(
    evA[1]!.resolvedScore! > evB[1]!.resolvedScore! * 3,
    `Resolución del mundo debe reflejar los 3 K♠ Steel reales (${evA[1]!.resolvedScore} vs ${evB[1]!.resolvedScore})`,
  );
});

// 6. BUG-EFHIII-HACK-STONE: Stone cards have no rank, so j_hack MUST NOT retrigger a Stone card whose underlying rank is 2..5.
test('BUG-EFHIII-HACK-STONE: j_hack no retriggerea cartas Stone (rango subyacente 2–5) en efhiii-sim, scoring.ts ni fast-blind-mc', () => {
  const deck = standardDeck();
  const stoneTwo = deck.find(c => c.instanceId === '2H')!;
  stoneTwo.enhancement = 'stone';
  const state = makeBaseState({
    hands: 5, discards: 3, target: 5000,
    jokers: [makeJoker('hack')],
    deckCards: deck,
  });

  // High Card L1 (5×1) + A♠ (+11) + 2♥ Stone (+50, once — NOT retriggered to +100!) = 66×1 = 66.
  const localRes = success(scoreHand(state, { cardIds: ['AS', '2H'], heldCardIds: [], discardsRemaining: 3 }));
  assert.equal(localRes.score, 66);
  assert.equal(localRes.chips, 66);

  const efhiiiRes = verifyOrScoreEfhiii(state, { cardIds: ['AS', '2H'], heldCardIds: [], discardsRemaining: 3 });
  assert.equal(efhiiiRes.supported, true);
  assert.equal(efhiiiRes.score, 66);
  assert.equal(efhiiiRes.chips, 66);

  // Control: regular non-Stone 2♠ still retriggers under j_hack -> High Card L1 (5 + 2 + 2) * 1 = 9.
  const controlLocal = success(scoreHand(state, { cardIds: ['2S'], heldCardIds: [], discardsRemaining: 3 }));
  const controlEfhiii = verifyOrScoreEfhiii(state, { cardIds: ['2S'], heldCardIds: [], discardsRemaining: 3 });
  assert.equal(controlLocal.score, 9);
  assert.equal(controlEfhiii.supported, true);
  assert.equal(controlEfhiii.score, 9);

  // Fast-blind-mc parity: 1-card hand with a deck of only 2♥ Stone + j_hack -> High Card L1 (5 + 50) * 1 = 55 (not 105).
  const stoneDeck = makeDeck(Array.from({ length: 10 }, (_, i) => ({
    instanceId: `2H_STONE#${i}`, rank: '2' as const, suit: 'H' as const, enhancement: 'stone' as const,
  })));
  const mcRes = estimateFastBlindMc(
    makeBaseState({ hands: 1, discards: 0, handSize: 1, target: 999999, jokers: [makeJoker('hack')], deckCards: stoneDeck }),
    { samples: 4 },
  );
  assert.equal(mcRes.status, 'estimated');
  assert.equal(mcRes.meanScore, 55);
});

// 7. OBS-VL5AZDEB: Four of a Kind / Five of a Kind / Flush Five do NOT contain Two Pair in Balatro 1.0.1o,
// while Full House and Two Pair DO. Checks Mad Joker, Spare Trousers, and Clever Joker across efhiii-sim, scoring.ts, and fast-blind-mc.
test('OBS-VL5AZDEB: hasTwoPair en efhiii-sim exige rangos distintos (paridad Mad/Trousers/Clever en 4oak, 5oak, Flush Five, Full House y Two Pair)', () => {
  const jokers = [
    makeJoker('mad'),
    makeJoker('trousers', { mult: known(6) }),
    makeJoker('clever'),
  ];

  const checkParity = (
    label: string,
    cards: Card[],
    expectedHand: HandId,
    expectedChips: number,
    expectedMult: number,
  ) => {
    const deck = [
      ...cards,
      ...makeDeck([
        { instanceId: 'pad-1', rank: '2', suit: 'S' },
        { instanceId: 'pad-2', rank: '3', suit: 'D' },
        { instanceId: 'pad-3', rank: '4', suit: 'C' },
      ]),
    ];
    const state = makeBaseState({
      hands: 5,
      discards: 3,
      handSize: 8,
      target: 5000,
      jokers,
      deckCards: deck,
    });
    state.assumptions.probes = [];
    state.assumptions.roundPlans = [];
    const ids = cards.map(c => c.instanceId);
    const localRes = success(scoreHand(state, { cardIds: ids, heldCardIds: [], discardsRemaining: 3 }));
    assert.equal(localRes.hand, expectedHand, `${label}: mano local`);
    assert.equal(localRes.chips, expectedChips, `${label}: fichas locales`);
    assert.equal(localRes.mult, expectedMult, `${label}: mult local`);

    const efhiiiRes = verifyOrScoreEfhiii(state, { cardIds: ids, heldCardIds: [], discardsRemaining: 3 });
    assert.equal(efhiiiRes.supported, true, `${label}: efhiii soportado`);
    assert.equal(efhiiiRes.chips, expectedChips, `${label}: fichas efhiii`);
    assert.equal(efhiiiRes.mult, expectedMult, `${label}: mult efhiii`);
    assert.equal(efhiiiRes.score, expectedChips * expectedMult, `${label}: score efhiii`);

    // fast-blind-mc parity with exact deck = played hand (1 hand, 0 discards, exact handSize).
    const mcState = makeBaseState({
      hands: 1,
      discards: 0,
      handSize: cards.length,
      target: 999999,
      jokers,
      deckCards: cards,
    });
    mcState.assumptions.probes = [];
    mcState.assumptions.roundPlans = [];
    const mcRes = estimateFastBlindMc(mcState, { samples: 4, strictObservedCounters: true });
    assert.equal(mcRes.status, 'estimated', `${label}: fast-mc estimado`);
    assert.equal(mcRes.meanScore, expectedChips * expectedMult, `${label}: score fast-mc`);
  };

  // Four of a Kind (7,7,7,7): base 60x7 + 28 chips + 6 mult (Trousers stored only, NO +2, NO Mad +10, NO Clever +80) = 88x13 = 1144.
  checkParity(
    'Four of a Kind (4 cartas)',
    makeDeck([
      { instanceId: '7H', rank: '7', suit: 'H' },
      { instanceId: '7C', rank: '7', suit: 'C' },
      { instanceId: '7D', rank: '7', suit: 'D' },
      { instanceId: '7S', rank: '7', suit: 'S' },
    ]),
    'four_kind',
    88,
    13,
  );
  // Four of a Kind con kicker alto (K,7,7,7,7) y bajo (7,7,7,7,2): tampoco dispara Two Pair.
  checkParity(
    'Four of a Kind (5 cartas, kicker alto)',
    makeDeck([
      { instanceId: 'KH', rank: 'K', suit: 'H' },
      { instanceId: '7H', rank: '7', suit: 'H' },
      { instanceId: '7C', rank: '7', suit: 'C' },
      { instanceId: '7D', rank: '7', suit: 'D' },
      { instanceId: '7S', rank: '7', suit: 'S' },
    ]),
    'four_kind',
    88,
    13,
  );
  checkParity(
    'Four of a Kind (5 cartas, kicker bajo)',
    makeDeck([
      { instanceId: '7H', rank: '7', suit: 'H' },
      { instanceId: '7C', rank: '7', suit: 'C' },
      { instanceId: '7D', rank: '7', suit: 'D' },
      { instanceId: '7S', rank: '7', suit: 'S' },
      { instanceId: '2H', rank: '2', suit: 'H' },
    ]),
    'four_kind',
    88,
    13,
  );

  // Five of a Kind (7,7,7,7,7 mixed suits): base 120x12 + 35 chips + 6 mult = 155x18 = 2790 (NO Two Pair trigger).
  checkParity(
    'Five of a Kind',
    makeDeck([
      { instanceId: '7H-a', rank: '7', suit: 'H' },
      { instanceId: '7C-a', rank: '7', suit: 'C' },
      { instanceId: '7D-a', rank: '7', suit: 'D' },
      { instanceId: '7S-a', rank: '7', suit: 'S' },
      { instanceId: '7H-b', rank: '7', suit: 'H' },
    ]),
    'five_kind',
    155,
    18,
  );

  // Flush Five (5x 7H): base 160x16 + 35 chips + 6 mult = 195x22 = 4290 (NO Two Pair trigger).
  checkParity(
    'Flush Five',
    makeDeck([
      { instanceId: '7H-1', rank: '7', suit: 'H' },
      { instanceId: '7H-2', rank: '7', suit: 'H' },
      { instanceId: '7H-3', rank: '7', suit: 'H' },
      { instanceId: '7H-4', rank: '7', suit: 'H' },
      { instanceId: '7H-5', rank: '7', suit: 'H' },
    ]),
    'flush_five',
    195,
    22,
  );

  // Full House (7,7,7,5,5 AND 7,7,5,5,5): SÍ contiene Two Pair -> base 40x4 + card chips + Clever +80, Mad +10, Trousers 6+2 = +8.
  checkParity(
    'Full House (3 altas + 2 bajas)',
    makeDeck([
      { instanceId: '7H', rank: '7', suit: 'H' },
      { instanceId: '7C', rank: '7', suit: 'C' },
      { instanceId: '7D', rank: '7', suit: 'D' },
      { instanceId: '5H', rank: '5', suit: 'H' },
      { instanceId: '5S', rank: '5', suit: 'S' },
    ]),
    'full_house',
    40 + 31 + 80,
    4 + 10 + 8,
  );
  checkParity(
    'Full House (2 altas + 3 bajas)',
    makeDeck([
      { instanceId: '7H', rank: '7', suit: 'H' },
      { instanceId: '7C', rank: '7', suit: 'C' },
      { instanceId: '5H', rank: '5', suit: 'H' },
      { instanceId: '5C', rank: '5', suit: 'C' },
      { instanceId: '5D', rank: '5', suit: 'D' },
    ]),
    'full_house',
    40 + 29 + 80,
    4 + 10 + 8,
  );

  // Two Pair normal (7,7,5,5): SÍ contiene Two Pair -> base 20x2 + 24 + Clever +80 = 124, mult 2 + Mad 10 + Trousers 8 = 20.
  checkParity(
    'Two Pair',
    makeDeck([
      { instanceId: '7H', rank: '7', suit: 'H' },
      { instanceId: '7C', rank: '7', suit: 'C' },
      { instanceId: '5H', rank: '5', suit: 'H' },
      { instanceId: '5S', rank: '5', suit: 'S' },
    ]),
    'two_pair',
    124,
    20,
  );

  // Estado exacto de VL5AZDEB #117 (A5R13 Small Blind): 7H, 7C, 7C Glass, 7D + [Sly, Photograph, Red Card +3, Supernova (played=0), Mad].
  // Four of a Kind L1: chips = 60 + 28 + 50 (Sly) = 138; mult = 7*2 (Glass) + 3 (Red Card) + 1 (Supernova) = 18 -> 138*18 = 2484 (sin +10 de Mad).
  const vlHands = Array.from({ length: 12 }, () => [1, 0, 0, 0]);
  vlHands[9] = [3, 12, 0, 0]; // Two Pair Lv3 played=12
  vlHands[10] = [1, 14, 0, 0]; // Pair Lv1 played=14
  const vlHand = new EfhiiiHand({
    cards: [
      [5, 0, 0, 0, 0, 0, 0], // 7H
      [5, 1, 0, 0, 0, 0, 0], // 7C
      [5, 1, 0, 4, 0, 0, 0], // 7C Glass (ENH=4)
      [5, 2, 0, 0, 0, 0, 0], // 7D
    ],
    cardsInHand: [
      [12, 3, 0, 2, 0, 0, 0], // AS Mult
      [11, 0, 0, 2, 0, 0, 0], // KH Mult
      [9, 2, 0, 0, 0, 0, 0],  // JD
      [6, 2, 0, 0, 0, 0, 0],  // 8D
    ],
    jokers: [
      [140, 0, 0, 0, 1], // Sly Joker
      [132, 0, 0, 0, 2], // Photograph
      [117, 1, 0, 0, 2], // Red Card (+3 Mult => value=1)
      [42, 0, 0, 0, 2],  // Supernova
      [4, 0, 0, 0, 2],   // Mad Joker
    ],
    hands: vlHands,
    TheFlint: false,
    TheEye: false,
    PlasmaDeck: false,
    Observatory: false,
  });
  vlHand.randomMode = 1;
  vlHand.compileAll();
  const vlRes = vlHand.simulate();
  const vlScore = Math.floor(vlRes[0] * 10 ** vlRes[1]);
  const vlChips = Array.isArray(vlRes[2]) ? Math.round(vlRes[2][0] * 10 ** vlRes[2][1]) : vlRes[2];
  const vlMult = Array.isArray(vlRes[3]) ? Math.round(vlRes[3][0] * 10 ** vlRes[3][1]) : vlRes[3];
  assert.equal(vlChips, 138);
  assert.equal(vlMult, 18);
  assert.equal(vlScore, 2484);
});
