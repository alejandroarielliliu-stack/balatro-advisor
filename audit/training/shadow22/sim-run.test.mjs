import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ALL_JOKER_FACTS } from '../../../dist/src/catalog/all-joker-facts.js';
import { freshJokerInstance } from '../../../dist/src/rules/shop.js';
import { choosePackPickPi0 } from '../../../dist/src/advisor/shadow22/transition.js';
import { pickDeterministicPack } from '../../live-policy/sweep.mjs';
import { CRN_DOMAINS, CRN_SCOPES, createCrnStream } from './crn.mjs';
import { extractCandidatePrefixes } from './generate-crn-dataset.mjs';
import { loadShadow22Splits } from '../shadow22-splits.mjs';
import { applySimConsumableUse, applySimSkipTag } from './sim-effects.mjs';
import {
  createFreshSimWorld,
  createInProcessAdvisor,
  hydrateSimWorldFromSnapshot,
  simulateRun,
} from './sim-run.mjs';
import { buildVisibleFromWorld, knownFact } from './sim-visible.mjs';

const factVal = f => (f?.status === 'known' ? f.value : undefined);

test('CRN invariance: extra shop rerolls in Round 1 never shift Round 2 blind_draw or Ante 2 boss_roll', () => {
  const wA = createFreshSimWorld({ worldKey: 'crn-inv-1' });
  const wB = createFreshSimWorld({ worldKey: 'crn-inv-1' });

  // Both clear Round 1 Small Blind identically via entering shop directly after round 1
  wA.roundNum = 1;
  wB.roundNum = 1;
  wA.currentBlindKind = 'big';
  wB.currentBlindKind = 'big';
  wA.state.observed.money = knownFact(30);
  wB.state.observed.money = knownFact(30);
  wA.enterShop({ ante: 1, kind: 'small' });
  wB.enterShop({ ante: 1, kind: 'small' });

  // Branch A: immediate hold; Branch B: 2 rerolls before hold
  wA.stepShop({ method: 'next_round', params: {} });
  wB.stepShop({ method: 'reroll', params: {} });
  wB.stepShop({ method: 'reroll', params: {} });
  wB.stepShop({ method: 'next_round', params: {} });

  // Both enter Round 2 Big Blind
  wA.enterBlind({ enteringFromShop: false });
  wB.enterBlind({ enteringFromShop: false });

  assert.deepEqual(wA.activeRound.round.hand, wB.activeRound.round.hand);
  assert.deepEqual(wA.activeRound.round.remaining, wB.activeRound.round.remaining);
  assert.equal(wA.rollBossForAnte(2, 0), wB.rollBossForAnte(2, 0));
});

test('Visibility, Showdown, Pillar, and Ox bosses enforce exact Balatro rules and H1 masking', () => {
  // 1. The House (minAnte 2) hides initial hand in visible while keeping real cards in SimWorld
  const wHouse = createFreshSimWorld({ worldKey: 'boss-house' });
  wHouse.ante = 2;
  wHouse.currentBlindKind = 'boss';
  wHouse.currentAnteBossId = 'the_house';
  wHouse.enterBlind();
  const visHouse = buildVisibleFromWorld(wHouse);
  assert.equal(visHouse.hand.cards.length, 8);
  assert.equal(visHouse.hand.cards.every(c => c.state?.hidden === true), true);

  // 1b. The Fish (minAnte 2) hides cards drawn after play, not initial hand or discard draws
  const wFish = createFreshSimWorld({ worldKey: 'boss-fish' });
  wFish.ante = 2;
  wFish.currentBlindKind = 'boss';
  wFish.currentAnteBossId = 'the_fish';
  wFish.enterBlind();
  assert.equal(buildVisibleFromWorld(wFish).hand.cards.some(c => c.state?.hidden === true), false);
  wFish.stepInRound({ method: 'play', params: { cards: [0, 1] } });
  assert.equal(buildVisibleFromWorld(wFish).hand.cards.filter(c => c.state?.hidden === true).length, 2);

  // 2. The Pillar debuffs cards already played earlier in the same Ante
  const wPillar = createFreshSimWorld({ worldKey: 'boss-pillar' });
  wPillar.enterBlind();
  const playedCardId = wPillar.activeRound.round.hand[0];
  wPillar.stepInRound({ method: 'play', params: { cards: [0] } });
  assert.equal(wPillar.playedCardIdsThisAnte.has(playedCardId), true);
  wPillar.activeRound = null;
  wPillar.currentBlindKind = 'boss';
  wPillar.currentAnteBossId = 'the_pillar';
  wPillar.enterBlind({ fixedInitialHandIds: [playedCardId] });
  const visPillar = buildVisibleFromWorld(wPillar);
  assert.equal(visPillar.hand.cards[0].state?.debuff, true);

  // 3. The Ox (minAnte 6) sets money to $0 when playing the frozen most-played hand
  const wOx = createFreshSimWorld({ worldKey: 'boss-ox' });
  wOx.ante = 6;
  wOx.state.observed.money = knownFact(42);
  wOx.state.observed.jokerContext.value.handCounts.high_card = knownFact(7);
  wOx.currentBlindKind = 'boss';
  wOx.currentAnteBossId = 'the_ox';
  wOx.enterBlind();
  assert.equal(wOx.oxTargetHand, 'high_card');
  wOx.stepInRound({ method: 'play', params: { cards: [0] } });
  assert.equal(factVal(wOx.state.observed.money), 0);

  // 4. Amber Acorn hides all jokers in visible while shuffling real order
  const wAcorn = createFreshSimWorld({ worldKey: 'boss-acorn' });
  wAcorn.ante = 8;
  wAcorn.state.observed.jokers = knownFact([
    freshJokerInstance('joker', 'api-joker-1', 'base', wAcorn.state),
    freshJokerInstance('half_joker', 'api-joker-2', 'base', wAcorn.state),
    freshJokerInstance('abstract_joker', 'api-joker-3', 'base', wAcorn.state),
  ]);
  wAcorn.currentBlindKind = 'boss';
  wAcorn.currentAnteBossId = 'amber_acorn';
  wAcorn.enterBlind();
  const visAcorn = buildVisibleFromWorld(wAcorn);
  assert.equal(visAcorn.jokers.cards.length, 3);
  assert.equal(visAcorn.jokers.cards.every(j => j.state?.hidden === true), true);

  // 5. Verdant Leaf debuffs all hand cards until a joker is sold
  const wLeaf = createFreshSimWorld({ worldKey: 'boss-leaf' });
  wLeaf.ante = 8;
  wLeaf.state.observed.jokers = knownFact([
    freshJokerInstance('joker', 'api-joker-10', 'base', wLeaf.state),
  ]);
  wLeaf.currentBlindKind = 'boss';
  wLeaf.currentAnteBossId = 'verdant_leaf';
  wLeaf.enterBlind();
  assert.equal(buildVisibleFromWorld(wLeaf).hand.cards.every(c => c.state?.debuff === true), true);
  wLeaf.stepInRound({ method: 'sell', params: { joker: 0 } });
  assert.equal(wLeaf.activeRound.verdantLeafCleared, true);
  assert.equal(buildVisibleFromWorld(wLeaf).hand.cards.some(c => c.state?.debuff === true), false);

  // 6. Crimson Heart debuffs 1 joker during play while keeping Baseball Card x1.5 on debuffed Uncommon
  //    and Abstract Joker +3 Mult, AND Ante 8 Showdown target is 100,000 (not 300,000).
  const wHeart = createFreshSimWorld({ worldKey: 'boss-heart' });
  wHeart.ante = 8;
  const jBase = freshJokerInstance('baseball', 'api-joker-20', 'base', wHeart.state);
  const jUncommon = freshJokerInstance('card_sharp', 'api-joker-21', 'base', wHeart.state);
  const jAbstract = freshJokerInstance('abstract_joker', 'api-joker-22', 'base', wHeart.state);
  wHeart.state.observed.jokers = knownFact([jAbstract, jUncommon, jBase]);
  wHeart.currentBlindKind = 'boss';
  wHeart.currentAnteBossId = 'crimson_heart';
  wHeart.enterBlind();
  // Force Crimson Heart to debuff the Uncommon (card_sharp) on Hand 1
  wHeart.activeRound.crimsonDebuffedJokerId = jUncommon.instanceId;
  const visHeart = buildVisibleFromWorld(wHeart);
  assert.equal(visHeart.jokers.cards.filter(j => j.state?.debuff === true).length, 1);
  assert.equal(visHeart.blinds.boss.score, 100000);
  const { handScore: hsHeart } = wHeart.stepInRound({ method: 'play', params: { cards: [0] } });
  // Abstract Joker still sees 3 jokers (+9 Mult) and Baseball Card STILL gives x1.5 for debuffed Uncommon card_sharp!
  // Base High Card (5 + cardChips) x ((1 + 9) * 1.5) => mult must be 15, not 7 or 10!
  assert.equal(hsHeart.mult, 15);
  assert.equal(factVal(wHeart.state.observed.jokers).length, 3);
  // Confirm 100,000 target (not 300,000) finishes Crimson Heart in win
  wHeart.activeRound.round.score = 99999;
  wHeart.stepInRound({ method: 'play', params: { cards: [0] } });
  assert.equal(wHeart.phase, 'ROUND_EVAL');
  assert.equal(wHeart.cashOutRound().goalReached, true);

  // 7. Cerulean Bell forces 1 held card
  const wBell = createFreshSimWorld({ worldKey: 'boss-bell' });
  wBell.ante = 8;
  wBell.currentBlindKind = 'boss';
  wBell.currentAnteBossId = 'cerulean_bell';
  wBell.enterBlind();
  const visBell = buildVisibleFromWorld(wBell);
  assert.equal(visBell.hand.cards.filter(c => c.state?.forced === true).length, 1);

  // 8. Hieroglyph voucher purchase decrements Ante and handsPerRound cleanly (no silent no-op)
  const wHiero = createFreshSimWorld({ worldKey: 'voucher-hiero' });
  wHiero.ante = 3;
  wHiero.roundNum = 6;
  wHiero.currentBlindKind = 'small';
  wHiero.state.observed.money = knownFact(25);
  wHiero.enterShop({ ante: 2, kind: 'boss' });
  wHiero.state.observed.shop.value.voucherOffers = [{ offerId: 'api-voucher-999', catalogId: 'v_hieroglyph', price: knownFact(10) }];
  wHiero.currentAnteVoucherOffer = { offerId: 'api-voucher-999', catalogId: 'v_hieroglyph', price: knownFact(10) };
  wHiero.stepShop({ method: 'buy', params: { voucher: 0 } });
  assert.equal(wHiero.ante, 2);
  assert.equal(factVal(wHiero.state.observed.money), 15);
  assert.equal(factVal(wHiero.state.observed.resources.handsPerRound), 4);
  assert.equal(factVal(wHiero.state.observed.outOfScope).vouchers.includes('v_hieroglyph'), true);
  assert.equal(wHiero.state.observed.shop.value.voucherOffers.length, 0);

  // 9. Crimson Heart debuffing a resource-modifying joker (Turtle Bean) succeeds on discard & play and restores resources
  const wBeanHeart = createFreshSimWorld({ worldKey: 'boss-heart-bean' });
  wBeanHeart.ante = 8;
  const jBean = freshJokerInstance('turtle_bean', 'api-joker-30', 'base', wBeanHeart.state);
  jBean.counters.hSize = knownFact(4);
  const jPlain = freshJokerInstance('joker', 'api-joker-31', 'base', wBeanHeart.state);
  wBeanHeart.state.observed.jokers = knownFact([jBean, jPlain]);
  wBeanHeart.syncResources();
  wBeanHeart.currentBlindKind = 'boss';
  wBeanHeart.currentAnteBossId = 'crimson_heart';
  wBeanHeart.enterBlind();
  wBeanHeart.activeRound.crimsonDebuffedJokerId = jBean.instanceId;
  assert.doesNotThrow(() => wBeanHeart.stepInRound({ method: 'discard', params: { cards: [0] } }));
  assert.equal(factVal(wBeanHeart.state.observed.resources.handSize), 12);

  // 10. Magic Trick playing-card offer uses canonical catalogId='playing_card' so sell/swap validation never fails
  const wMagic = createFreshSimWorld({ worldKey: 'shop-magic-trick' });
  wMagic.ante = 5;
  wMagic.state.observed.money = knownFact(40);
  wMagic.state.observed.outOfScope.value.vouchers.push('v_magic_trick');
  wMagic.state.observed.jokers = knownFact([freshJokerInstance('joker', 'api-joker-40', 'base', wMagic.state)]);
  wMagic.enterShop({ ante: 5, kind: 'small' });
  const magicOffer = wMagic.toCurrentShopOffer({
    kind: 'playing_card',
    catalogId: 'QC',
    price: 1,
    card: { rank: 'Q', suit: 'C', enhancement: 'none', edition: 'base', seal: 'none' },
  }, false);
  assert.equal(magicOffer.catalogId, 'playing_card');
  wMagic.state.observed.shop.value.cardOffers.push(magicOffer);
  wMagic.stepShop({ method: 'sell', params: { joker: 0 } });
  assert.equal(factVal(wMagic.state.observed.jokers).length, 0);

  // 11. The Psychic with < 5 cards left in hand consumes 1 hand with 0 score instead of crashing
  const wPsychic = createFreshSimWorld({ worldKey: 'boss-psychic-lt5' });
  wPsychic.ante = 7;
  wPsychic.currentBlindKind = 'boss';
  wPsychic.currentAnteBossId = 'the_psychic';
  wPsychic.enterBlind();
  // Trim hand to 3 cards and empty remaining deck to simulate end-of-deck Psychic edge
  const moved = wPsychic.activeRound.round.hand.splice(3);
  wPsychic.activeRound.round.spent.push(...moved, ...wPsychic.activeRound.round.remaining.splice(0));
  const handsBefore = wPsychic.activeRound.round.handsLeft;
  const resPsy = wPsychic.stepInRound({ method: 'play', params: { cards: [0, 1] } });
  assert.equal(resPsy.handScore, null);
  assert.equal(wPsychic.activeRound.round.handsLeft, handsBefore - 1);
  assert.equal(wPsychic.activeRound.round.score, 0);
});

test('Tarots/Spectrals, EffectChoice RNG, rotating end-round targets, Red Card/Flash Card, and cashout parity', () => {
  const w = createFreshSimWorld({ worldKey: 'effects-test' });
  w.state.observed.money = knownFact(15);
  const deck = factVal(w.state.observed.deck).cards;
  const handIds = deck.slice(0, 8).map(c => c.instanceId);
  const stream = createCrnStream('effects-test', 1, 1, CRN_DOMAINS.EFFECT_RNG, 0);

  // Add Gros Michel, Misprint, Ancient, Mail, Golden Joker, Flash Card, Red Card? (keep <= 5 slots)
  w.state.observed.jokers = knownFact([
    freshJokerInstance('gros_michel', 'api-joker-1', 'base', w.state),
    freshJokerInstance('misprint', 'api-joker-2', 'base', w.state),
    freshJokerInstance('ancient', 'api-joker-3', 'base', w.state),
    freshJokerInstance('golden_joker', 'api-joker-4', 'base', w.state),
    freshJokerInstance('red_card', 'api-joker-5', 'base', w.state),
  ]);
  // Initialize ancient suit counter cleanly
  factVal(w.state.observed.jokers)[2].counters.suit = knownFact(0);

  // Black Hole levels up all 12 hands
  const bhRes = applySimConsumableUse(w, { instanceId: 'c1', catalogId: 'c_black_hole', kind: 'spectral', edition: 'base', sellValue: 2 }, [], handIds, stream);
  assert.equal(bhRes.ok, true);
  assert.equal(factVal(w.state.observed.handBases).values.pair.value.level, 2);
  assert.equal(factVal(w.state.observed.handBases).values.flush.value.level, 2);

  // Immolate destroys 5 cards and grants +$20
  const beforeLen = factVal(w.state.observed.deck).cards.length;
  const imRes = applySimConsumableUse(w, { instanceId: 'c2', catalogId: 'c_immolate', kind: 'spectral', edition: 'base', sellValue: 2 }, [], handIds, stream);
  assert.equal(imRes.ok, true);
  assert.equal(factVal(w.state.observed.deck).cards.length, beforeLen - 5);
  assert.equal(factVal(w.state.observed.money), 35);

  // Trance adds Blue Seal; Hanged Man destroys 1 card and increments tarotsUsed
  const remainingHand = factVal(w.state.observed.deck).cards.slice(0, 5).map(c => c.instanceId);
  const trRes = applySimConsumableUse(w, { instanceId: 'c3', catalogId: 'c_trance', kind: 'spectral', edition: 'base', sellValue: 2 }, [remainingHand[0]], remainingHand, stream);
  assert.equal(trRes.ok, true);
  assert.equal(factVal(w.state.observed.deck).cards.find(c => c.instanceId === remainingHand[0]).seal, 'blue');
  const hmRes = applySimConsumableUse(w, { instanceId: 'c4', catalogId: 'c_hanged_man', kind: 'tarot', edition: 'base', sellValue: 1 }, [remainingHand[1]], remainingHand, stream);
  assert.equal(hmRes.ok, true);
  assert.equal(factVal(w.state.observed.jokerContext.value.tarotsUsed), 1);

  // Play and win Round 1 with Misprint + Gros Michel + Ancient + Golden Joker -> cashout + rotating targets stay known!
  w.enterBlind();
  while (w.phase === 'SELECTING_HAND') {
    w.stepInRound({ method: 'play', params: { cards: [0, 1, 2, 3, 4].filter(i => i < w.activeRound.round.hand.length) } });
  }
  assert.equal(w.phase, 'ROUND_EVAL');
  const handsLeft = w.activeRound.round.handsLeft;
  const { cashout } = w.cashOutRound();
  // Cashout: $3 Small Blind + handsLeft + $4 Golden Joker + $5 max interest ($35/5 capped at 5)
  assert.equal(cashout.blindReward, 3);
  assert.equal(cashout.goldenIncome, 4);
  assert.equal(cashout.interest, 5);
  assert.equal(cashout.unusedHands, handsLeft);

  // Ancient rotated to a DIFFERENT known suit (not unknown!)
  const ancientAfter = factVal(w.state.observed.jokers).find(j => j.catalogId === 'ancient');
  assert.equal(ancientAfter.counters.suit.status, 'known');
  assert.notEqual(ancientAfter.counters.suit.value, 0);

  // Skipping a pack increments Red Card by +3 Mult
  w.openBoosterPack('arcana-normal', 'SHOP');
  w.stepPack({ method: 'pack', params: { skip: true } });
  const redCard = factVal(w.state.observed.jokers).find(j => j.catalogId === 'red_card');
  assert.equal(factVal(redCard.counters.mult), 3);

  // Skip tag Double + Charm queues 2 mega arcana packs; Economy doubles money up to +$40
  const wTag = createFreshSimWorld({ worldKey: 'tag-test' });
  wTag.state.observed.money = knownFact(12);
  applySimSkipTag(wTag, 'tag_economy', stream);
  assert.equal(factVal(wTag.state.observed.money), 24);
  applySimSkipTag(wTag, 'tag_double', stream);
  const { immediatePacks } = applySimSkipTag(wTag, 'tag_charm', stream);
  assert.deepEqual(immediatePacks, ['arcana-mega', 'arcana-mega']);
});

test('Full end-to-end simulateRun with π₀ (A2 + P1-2A.1, initially_unlocked) completes cleanly and hydrates snapshots', async () => {
  const advisor = createInProcessAdvisor({ phaseA: 'A2' });
  try {
    const w1 = createFreshSimWorld({ worldKey: 'smoke-e2e-1', unlockProfile: 'initially_unlocked' });
    const r1 = await simulateRun({ world: w1, advisor, maxActions: 500 });
    assert.ok(['won', 'lost'].includes(r1.outcome), `Resultado inesperado: ${r1.outcome}`);
    assert.equal(r1.swaps.orphanSells, 0);
    assert.equal(r1.swaps.divergences, 0);
    assert.ok(r1.finalAnte >= 1 && r1.finalAnte <= 8);

    // Deterministic reproducibility: same worldKey yields identical outcome, Ante, and money
    const w1Copy = createFreshSimWorld({ worldKey: 'smoke-e2e-1', unlockProfile: 'initially_unlocked' });
    const r1Copy = await simulateRun({ world: w1Copy, advisor, maxActions: 500 });
    assert.equal(r1Copy.outcome, r1.outcome);
    assert.equal(r1Copy.finalAnte, r1.finalAnte);
    assert.equal(r1Copy.finalRound, r1.finalRound);
    assert.equal(r1Copy.finalMoney, r1.finalMoney);

    // Single-blind hydration from a visible snapshot + base edition parity with adaptLiveState + 1 voucher/Ante rule
    const wSnap = createFreshSimWorld({ worldKey: 'snap-base', unlockProfile: 'initially_unlocked' });
    wSnap.state.observed.money = knownFact(30);
    wSnap.roundNum = 1;
    wSnap.currentBlindKind = 'big';
    wSnap.enterShop({ ante: 1, kind: 'small' });
    const shopVis = buildVisibleFromWorld(wSnap);
    assert.equal(shopVis.shop.cards.every(c => c.modifier?.edition !== 'NONE'), true);
    assert.equal(shopVis.vouchers.cards.length, 1);
    const { adaptLiveState } = await import('../../live-policy/advice.mjs');
    const adaptedShop = adaptLiveState(shopVis, { runId: 'snap-base', revision: 1, lastCleared: { ante: 1, kind: 'small' }, skips: 0, pendingTags: [], tarotsUsed: 0, planetsUsed: [] }, { phaseA: 'A2' });
    assert.equal(adaptedShop.state.observed.shop.value.cardOffers.every(o => o.edition.value !== 'none'), true);
    // Buying the Ante 1 voucher prevents a second natural voucher from spawning in the Big Blind shop of Ante 1
    wSnap.stepShop({ method: 'buy', params: { voucher: 0 } });
    wSnap.roundNum = 2;
    wSnap.currentBlindKind = 'boss';
    wSnap.enterShop({ ante: 1, kind: 'big' });
    assert.equal(buildVisibleFromWorld(wSnap).vouchers.cards.length, 0);

    const wBlind = createFreshSimWorld({ worldKey: 'snap-blind', unlockProfile: 'initially_unlocked' });
    const snapVis = buildVisibleFromWorld(wBlind);
    const hydrated = hydrateSimWorldFromSnapshot({ visible: snapVis, worldKey: 'snap-h1', unlockProfile: 'initially_unlocked' });
    const single = await simulateRun({ world: hydrated, advisor, stopAfterSingleBlind: true });
    assert.equal(single.blindsCleared, 1);
    assert.equal(single.lastBlindResult.won, true);
    assert.ok(single.lastBlindResult.cashoutEarned >= 3);
  } finally {
    await advisor.close();
  }
});

test('B1/B2/B4/B7/B9 regressions: rotating offers, Hieroglyph Ante, Pillar history, pack parity, RNG scopes, Emperor slots', () => {
  // 1. B1: Rotating joker shop offers preserve exact public targets on buy and only rotate on round end
  const wB1 = createFreshSimWorld({ worldKey: 'b1-rot-unit', unlockProfile: 'initially_unlocked' });
  wB1.state.observed.money = knownFact(80);
  wB1.state.observed.outOfScope.value.vouchers.push('v_overstock_norm', 'v_overstock_plus');
  wB1.enterShop({ ante: 1, kind: 'small' });
  wB1.state.observed.shop.value.cardOffers = [
    { offerId: 'api-card-501', kind: 'joker', catalogId: 'ancient', label: 'Ancient Joker', edition: knownFact('base'), stickers: knownFact([]), price: knownFact(ALL_JOKER_FACTS.ancient.price), counters: { suit: knownFact(2) } },
    { offerId: 'api-card-502', kind: 'joker', catalogId: 'castle', label: 'Castle', edition: knownFact('base'), stickers: knownFact([]), price: knownFact(ALL_JOKER_FACTS.castle.price), counters: { suit: knownFact(1), chips: knownFact(0) } },
    { offerId: 'api-card-503', kind: 'joker', catalogId: 'mail', label: 'Mail-In Rebate', edition: knownFact('base'), stickers: knownFact([]), price: knownFact(ALL_JOKER_FACTS.mail.price), counters: { rank: knownFact(13) } },
    { offerId: 'api-card-504', kind: 'joker', catalogId: 'todo_list', label: 'To Do List', edition: knownFact('base'), stickers: knownFact([]), price: knownFact(ALL_JOKER_FACTS.todo_list.price), counters: { handIndex: knownFact(6) } },
  ];
  wB1.registerApiId('api-card-501', 501);
  wB1.registerApiId('api-card-502', 502);
  wB1.registerApiId('api-card-503', 503);
  wB1.registerApiId('api-card-504', 504);
  for (let i = 0; i < 4; i++) wB1.stepShop({ method: 'buy', params: { card: 0 } });
  const ownedB1 = factVal(wB1.state.observed.jokers);
  assert.equal(factVal(ownedB1.find(j => j.catalogId === 'ancient').counters.suit), 2);
  assert.equal(factVal(ownedB1.find(j => j.catalogId === 'castle').counters.suit), 1);
  assert.equal(factVal(ownedB1.find(j => j.catalogId === 'mail').counters.rank), 13);
  assert.equal(factVal(ownedB1.find(j => j.catalogId === 'todo_list').counters.handIndex), 6);

  // 2. B4: Hydrating playedCardSpecsThisAnte debuffs those exact cards in The Pillar and rejects unmatched specs
  const wPil = createFreshSimWorld({ worldKey: 'b4-pillar-unit', unlockProfile: 'initially_unlocked' });
  wPil.ante = 2;
  wPil.currentBlindKind = 'boss';
  wPil.currentAnteBossId = 'the_pillar';
  const pilVis = buildVisibleFromWorld(wPil);
  const wPilHyd = hydrateSimWorldFromSnapshot({
    visible: pilVis,
    worldKey: 'b4-pillar-hyd',
    unlockProfile: 'initially_unlocked',
    playedCardSpecsThisAnte: [
      { rank: 'A', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 },
      { rank: 'K', suit: 'H', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 },
    ],
  });
  assert.equal(wPilHyd.playedCardIdsThisAnte.size, 2);
  const debuffedIds = [...wPilHyd.playedCardIdsThisAnte];
  const unplayedId = factVal(wPilHyd.state.observed.deck).cards.find(c => !wPilHyd.playedCardIdsThisAnte.has(c.instanceId)).instanceId;
  wPilHyd.enterBlind({ fixedInitialHandIds: [debuffedIds[0], debuffedIds[1], unplayedId] });
  const pilHand = buildVisibleFromWorld(wPilHyd).hand.cards;
  assert.equal(pilHand[0].state?.debuff, true);
  assert.equal(pilHand[1].state?.debuff, true);
  assert.equal(pilHand[2].state?.debuff, false);
  assert.throws(() => hydrateSimWorldFromSnapshot({
    visible: pilVis,
    worldKey: 'b4-pillar-bad',
    unlockProfile: 'initially_unlocked',
    playedCardSpecsThisAnte: [{ rank: 'A', suit: 'S', enhancement: 'glass', edition: 'polychrome', seal: 'red', extraChips: 999 }, { rank: 'A', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }, { rank: 'A', suit: 'S', enhancement: 'none', edition: 'base', seal: 'none', extraChips: 0 }],
  }), /The Pillar/);

  // 3. B7: choosePackPickPi0 matches sweep.mjs:pickDeterministicPack across all 5 pack families
  const packFamilies = ['celestial-normal', 'buffoon-normal', 'standard-normal', 'arcana-normal', 'spectral-normal'];
  for (let i = 0; i < packFamilies.length; i++) {
    const wp = createFreshSimWorld({ worldKey: `b7-pack-parity-${i}`, unlockProfile: 'initially_unlocked' });
    wp.state.observed.money = knownFact(20);
    wp.enterShop({ ante: 1, kind: 'small' });
    wp.openBoosterPack(packFamilies[i], 'SHOP');
    const visP = buildVisibleFromWorld(wp);
    const sweepDec = pickDeterministicPack(visP);
    const deckById = new Map((factVal(wp.state.observed.deck)?.cards ?? []).map(c => [c.instanceId, c]));
    const handCards = (wp.openPack.handCardIds ?? []).map(id => deckById.get(id)).filter(Boolean);
    const tsDec = choosePackPickPi0({ entries: wp.openPack.entries, state: wp.state, handCards });
    if (sweepDec.params?.skip) {
      assert.equal(tsDec.action, 'skip', `Mismatch on ${packFamilies[i]}: sweep skipped, TS picked ${tsDec.entryIndex}`);
    } else {
      assert.equal(tsDec.action, 'pick', `Mismatch on ${packFamilies[i]}: sweep picked ${sweepDec.params.card}, TS skipped`);
      assert.equal(tsDec.entryIndex, sweepDec.params.card, `Entry index mismatch on ${packFamilies[i]}`);
      if (sweepDec.params?.targets) {
        assert.deepEqual(tsDec.targetHandIndices, sweepDec.params.targets, `Targets mismatch on ${packFamilies[i]}`);
      }
    }
  }

  // 4. B9: CRN_SCOPES streams are strictly separated across TEACHER_CRN, SEARCH_D1, and EVAL_INDEP
  const sTeacher = createCrnStream('scope-same-key', 3, 7, CRN_DOMAINS.SHOP_OFFERS, 0, CRN_SCOPES.TEACHER_CRN);
  const sSearch = createCrnStream('scope-same-key', 3, 7, CRN_DOMAINS.SHOP_OFFERS, 0, CRN_SCOPES.SEARCH_D1);
  const sEval = createCrnStream('scope-same-key', 3, 7, CRN_DOMAINS.SHOP_OFFERS, 0, CRN_SCOPES.EVAL_INDEP);
  const drawSeq = st => [st.nextFloat(), st.nextFloat(), st.nextFloat()];
  assert.notDeepEqual(drawSeq(sTeacher), drawSeq(sSearch));
  assert.notDeepEqual(drawSeq(sTeacher), drawSeq(sEval));
  assert.notDeepEqual(drawSeq(sSearch), drawSeq(sEval));

  // 5. Using c_emperor in SHOP frees its own consumable slot before generating up to 2 tarots
  const wEmp = createFreshSimWorld({ worldKey: 'emperor-slot-free', unlockProfile: 'initially_unlocked' });
  wEmp.enterShop({ ante: 1, kind: 'small' });
  wEmp.state.observed.jokerContext.value.consumables = knownFact([
    { instanceId: 'api-consumable-900', catalogId: 'c_emperor', kind: 'tarot', edition: 'base', sellValue: 1 },
  ]);
  wEmp.stepShop({ method: 'use', params: { consumable: 0 } });
  assert.equal(factVal(wEmp.state.observed.jokerContext.value.consumables).length, 2);

  // 6. Real trace regressions (B1 r052:p096, B2 r001:p028, B2 train_cal:r004:p017)
  const coreDir = resolve('audit/training/runs/tr23-core-100-a2exp');
  const calDir = resolve('audit/training/runs/tr23-cal-20-a2');
  if (existsSync(coreDir) && existsSync(calDir)) {
    const splits = loadShadow22Splits();
    const seedToFold = new Map();
    for (const [f, arr] of Object.entries(splits.train_core_folds)) for (const s of arr) seedToFold.set(s, f);
    const core = extractCandidatePrefixes(coreDir, { splitName: 'train_core', seedToFold, allowedSeeds: new Set(splits.splits.train_core) });
    const cal = extractCandidatePrefixes(calDir, { splitName: 'train_cal', seedToFold: new Map(), allowedSeeds: new Set(splits.splits.train_cal) });

    // B1 real regression: v1 r052:p096 (Ante 8 Round 20, j_ancient id=462 Diamond suit=2); swapping preserves Diamond!
    const pAnc = core.candidates.find(p =>
      p.runKey === 'fold_0:r052'
      && p.ante === 8
      && p.round === 20
      && (p.snapshot.visible.shop?.cards ?? []).some(c => c.key === 'j_ancient'),
    );
    assert.ok(pAnc, 'Debe existir el estado r052 A8R20 con j_ancient (v1 p096)');
    const wAnc = hydrateSimWorldFromSnapshot({ visible: pAnc.snapshot.visible, tracker: pAnc.snapshot.tracker, worldKey: 'reg-b1-r052', unlockProfile: 'initially_unlocked' });
    const ancOfferIdx = factVal(wAnc.state.observed.shop).cardOffers.findIndex(o => o.catalogId === 'ancient');
    assert.ok(ancOfferIdx >= 0);
    assert.equal(factVal(factVal(wAnc.state.observed.shop).cardOffers[ancOfferIdx].counters.suit), 2);
    wAnc.stepShop({ method: 'sell', params: { joker: 0 } });
    wAnc.stepShop({ method: 'buy', params: { card: ancOfferIdx } });
    const acqAnc = factVal(wAnc.state.observed.jokers).find(j => j.catalogId === 'ancient');
    assert.equal(factVal(acqAnc.counters.suit), 2, 'B1: Ancient Joker debe conservar Diamond (suit=2) tras swap');

    // B2 real regression 1: r001:p028 (Hieroglyph Ante 3, The Hook 4000)
    const pH1 = core.candidates.find(p => p.prefixId === 'train_core:fold_0:r001:p028');
    assert.ok(pH1, 'Debe existir train_core:fold_0:r001:p028');
    const wH1 = hydrateSimWorldFromSnapshot({ visible: pH1.snapshot.visible, tracker: pH1.snapshot.tracker, worldKey: 'reg-b2-r001', unlockProfile: 'initially_unlocked' });
    assert.equal(wH1.ante, 3);
    assert.equal(buildVisibleFromWorld(wH1).blinds.boss.score, 4000);
    wH1.stepShop({ method: 'next_round', params: {} });
    assert.equal(wH1.ante, 3);
    assert.equal(buildVisibleFromWorld(wH1).blinds.boss.score, 4000);

    // B2 real regression 2: train_cal:r004:p017 (post-Boss Hieroglyph Ante 2, Small 800, The Club 1600)
    const pH2 = cal.candidates.find(p => p.prefixId === 'train_cal:train_cal:r004:p017');
    assert.ok(pH2, 'Debe existir train_cal:train_cal:r004:p017');
    const wH2 = hydrateSimWorldFromSnapshot({ visible: pH2.snapshot.visible, tracker: pH2.snapshot.tracker, worldKey: 'reg-b2-cal04', unlockProfile: 'initially_unlocked' });
    assert.equal(wH2.ante, 2);
    assert.equal(buildVisibleFromWorld(wH2).blinds.small.score, 800);
    assert.equal(buildVisibleFromWorld(wH2).blinds.boss.score, 1600);
    wH2.stepShop({ method: 'next_round', params: {} });
    assert.equal(wH2.ante, 2);
    assert.equal(buildVisibleFromWorld(wH2).blinds.small.score, 800);
    assert.equal(buildVisibleFromWorld(wH2).blinds.boss.score, 1600);

    // B2 Hieroglyph minAnte regression: fold_0:r053 A4 The Serpent (minAnte=5 rewound to A4, score=10,000)
    const pSerp = core.candidates.find(p => p.runKey === 'fold_0:r053' && p.ante === 4 && p.snapshot.visible.blinds?.boss?.name === 'The Serpent');
    assert.ok(pSerp, 'Debe existir prefijo r053 A4 The Serpent tras Hieroglyph');
    const wSerp = hydrateSimWorldFromSnapshot({ visible: pSerp.snapshot.visible, tracker: pSerp.snapshot.tracker, worldKey: 'reg-b2-serpent', unlockProfile: 'initially_unlocked' });
    assert.equal(wSerp.ante, 4);
    assert.equal(wSerp.currentAnteBossId, 'the_serpent');
    assert.equal(buildVisibleFromWorld(wSerp).blinds.boss.score, 10000);
    wSerp.stepShop({ method: 'next_round', params: {} });
    wSerp.currentBlindKind = 'boss';
    assert.doesNotThrow(() => wSerp.enterBlind({ enteringFromShop: false }));
    const handBeforePlay = wSerp.activeRound.round.hand.length;
    wSerp.stepInRound({ method: 'play', params: { cards: [0] } });
    // The Serpent draws exactly 3 cards after playing 1 card -> net +2 cards in hand (if round still active)
    if (wSerp.phase === 'SELECTING_HAND') {
      assert.equal(wSerp.activeRound.round.hand.length, handBeforePlay + 2);
    }
  }
});
