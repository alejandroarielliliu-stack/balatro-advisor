import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HAND_BASES } from '../src/catalog/initial.js';
import type { Card } from '../src/catalog/initial.js';
import { generateShopCandidates } from '../src/advisor/candidate-generator.js';
import { evaluatePackOfferEv } from '../src/advisor/pack-ev.js';
import { estimatePartialRunScore } from '../src/advisor/partial-score-proxy.js';
import { assessShopWithSelectiveSim } from '../src/advisor/selective-sim.js';
import { extractShadow22Features } from '../src/advisor/shadow22/features.js';
import { projectPublicDecisionStateFromGameState } from '../src/advisor/shadow22/public-decision-state.js';
import {
  buildSelectiveSimOptionsForProfile,
  resolveModelForShopPolicyProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import { computeCashOnceLiquidity } from '../src/advisor/strategic-features.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import {
  assessShopShadow,
  computeEffectiveHoldThreshold,
  scoreFeatureVector,
} from '../src/advisor/utility-policy.js';
import { UTILITY_MODEL_B2_BT } from '../src/advisor/models/utility-b2-bt.js';
import type { GameStateV02 } from '../src/state/model.js';
import { known } from './helpers.js';

interface LiveAdviceModule {
  adaptLiveState: (visible: unknown, tracker: unknown, options?: unknown) => { state: GameStateV02 };
}

async function loadAdviceMod(): Promise<LiveAdviceModule> {
  return import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as Promise<LiveAdviceModule>;
}

const HAND_ID_TO_NAME: Record<string, string> = {
  high_card: 'High Card',
  pair: 'Pair',
  two_pair: 'Two Pair',
  three_kind: 'Three of a Kind',
  straight: 'Straight',
  flush: 'Flush',
  full_house: 'Full House',
  four_kind: 'Four of a Kind',
  straight_flush: 'Straight Flush',
  five_kind: 'Five of a Kind',
  flush_house: 'Flush House',
  flush_five: 'Flush Five',
};

const BASE_HANDS: Record<string, { level: number; chips: number; mult: number; played: number; played_this_round: number }> = Object.fromEntries(
  Object.entries(HAND_ID_TO_NAME).map(([id, name]) => {
    const [chips, mult] = HAND_BASES[id as keyof typeof HAND_BASES];
    return [name, { level: 1, chips: Number(chips), mult: Number(mult), played: 0, played_this_round: 0 }];
  }),
);

function mkJoker(id: number, key: string, label: string, sell = 2, effect = '') {
  return { id, key, label, set: 'JOKER', state: [], modifier: {}, cost: { sell }, value: { effect } };
}

function makeVisibleShop({
  ante = 5,
  nextKind = 'boss' as 'small' | 'big' | 'boss',
  money = 30,
  smallScore = 11000,
  bigScore = 16500,
  bossScore = 22000,
  bossName = 'The Hook',
  rerollCost = 5,
  jokers = [] as Record<string, unknown>[],
  shopCards = [] as Record<string, unknown>[],
  vouchers = [] as Record<string, unknown>[],
  packs = [] as Record<string, unknown>[],
  usedVouchers = {} as Record<string, string>,
  hands = BASE_HANDS,
} = {}) {
  const blinds = nextKind === 'small'
    ? {
        small: { status: 'UPCOMING', score: smallScore },
        big: { status: 'UPCOMING', score: bigScore },
        boss: { status: 'UPCOMING', name: bossName, score: bossScore },
      }
    : nextKind === 'big'
      ? {
          small: { status: 'DEFEATED', score: smallScore },
          big: { status: 'UPCOMING', score: bigScore },
          boss: { status: 'UPCOMING', name: bossName, score: bossScore },
        }
      : {
          small: { status: 'DEFEATED', score: smallScore },
          big: { status: 'DEFEATED', score: bigScore },
          boss: { status: 'UPCOMING', name: bossName, score: bossScore },
        };
  return {
    state: 'SHOP',
    ante_num: ante,
    round_num: ante * 3 - (nextKind === 'small' ? 3 : nextKind === 'big' ? 2 : 1),
    won: false,
    money,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: rerollCost },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: { limit: 5, count: jokers.length, cards: jokers },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: { count: shopCards.length, cards: shopCards },
    vouchers: { count: vouchers.length, cards: vouchers },
    packs: { count: packs.length, cards: packs },
    used_vouchers: usedVouchers,
    blinds,
    hands,
  };
}

function makeTracker(ante = 5, nextKind: 'small' | 'big' | 'boss' = 'boss') {
  return {
    runId: `lote2-${ante}-${nextKind}`,
    revision: 1,
    lastCleared: nextKind === 'small'
      ? { ante: Math.max(1, ante - 1), kind: 'boss' as const }
      : nextKind === 'big'
        ? { ante, kind: 'small' as const }
        : { ante, kind: 'big' as const },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
}

test('BUG-03: Ante 8 Final Boss has zero phantom interest cliff and survival packs avoid binary -2pt cliff across $5 brackets', async () => {
  const adviceMod = await loadAdviceMod();
  // 1) FR26H7TW A8 R22 final shop ($5 -> $1 Celestial Pack): zero phantom interest loss!
  const a8Vis = makeVisibleShop({
    ante: 8,
    nextKind: 'boss',
    money: 5,
    smallScore: 50000,
    bigScore: 75000,
    bossScore: 300000,
    bossName: 'Violet Vessel',
    jokers: [mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult')],
    packs: [{ id: 20, key: 'p_celestial_normal_1', label: 'Celestial Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } }],
    hands: { ...BASE_HANDS, Pair: { level: 5, chips: 70, mult: 6, played: 24, played_this_round: 0 } },
  });
  const a8State = adviceMod.adaptLiveState(a8Vis, makeTracker(8, 'boss'), { phaseA: 'A2-2b' }).state;
  const packOffer = a8State.observed.shop.status === 'known' ? a8State.observed.shop.value.packOffers![0]! : undefined;
  assert.ok(packOffer);
  const a8Ev = evaluatePackOfferEv(a8State, packOffer, { simulated: true, baseWinRate: 0, baseStable: false, survivalMix: 1 });
  assert.ok(a8Ev);
  assert.equal(a8Ev.interestCostNow, 0, 'Ante 8 Final Boss must have 0 phantom interest cost');
  assert.ok(a8Ev.netUtilityScore > 0, `Expected positive netUtilityScore on A8 Final Boss Celestial Pack, got ${a8Ev.netUtilityScore}`);
  assert.equal(a8Ev.recommendedSignal, 1, 'A8 Final Boss Celestial Pack for primary hand should have full recommendedSignal');

  // shadow22 interestEarnedNorm is also 0 at A8 Final Boss
  const s22Feat = extractShadow22Features(projectPublicDecisionStateFromGameState(a8State));
  assert.equal(s22Feat.interestEarnedNorm, 0);

  // 2) FR26H3VY A5 R13 survival (Seed Money, pBoss = 0%): Arcana Pack crossing $42 -> $38 vs $44 -> $40 has smooth drop (< 0.8pt, not 1.97pt!)
  const makeA5Arcana = (money: number) => adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 5,
      nextKind: 'small',
      money,
      usedVouchers: { v_seed_money: 'Seed Money' },
      jokers: [mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult')],
      packs: [{ id: 21, key: 'p_arcana_normal_1', label: 'Arcana Pack', set: 'BOOSTER', state: [], modifier: {}, cost: { buy: 4, sell: 0 } }],
    }),
    makeTracker(5, 'small'),
    { phaseA: 'A2-2b' },
  ).state;
  const stKeep = makeA5Arcana(44); // $44 -> $40 (loss=0)
  const stCross = makeA5Arcana(42); // $42 -> $38 (loss=1)
  const offerKeep = stKeep.observed.shop.status === 'known' ? stKeep.observed.shop.value.packOffers![0]! : undefined;
  const offerCross = stCross.observed.shop.status === 'known' ? stCross.observed.shop.value.packOffers![0]! : undefined;
  assert.ok(offerKeep && offerCross);
  const evKeep = evaluatePackOfferEv(stKeep, offerKeep, { simulated: true, baseWinRate: 0, baseStable: false, survivalMix: 1 })!;
  const evCross = evaluatePackOfferEv(stCross, offerCross, { simulated: true, baseWinRate: 0, baseStable: false, survivalMix: 1 })!;
  const wEv = UTILITY_MODEL_B2_BT.regimes.survival.weights.packEvNetNorm!;
  const wRec = UTILITY_MODEL_B2_BT.regimes.survival.weights.packRecommendedSignal!;
  const scoreKeep = (Math.max(-1.5, Math.min(2.5, evKeep.netUtilityScore / 4))) * wEv + (evKeep.recommendedSignal ?? 0) * wRec;
  const scoreCross = (Math.max(-1.5, Math.min(2.5, evCross.netUtilityScore / 4))) * wEv + (evCross.recommendedSignal ?? 0) * wRec;
  assert.ok(Math.abs(scoreKeep - scoreCross) < 0.8, `Expected smooth survival pack cliff < 0.8pt, got ${Math.abs(scoreKeep - scoreCross).toFixed(4)}`);

  // 3) candidate-generator crossesInterest respects Seed Money ($28 -> $30) and ignores A8 Final Boss
  const stSeed = makeA5Arcana(28);
  const candsSeed = generateShopCandidates(stSeed);
  assert.ok(candsSeed.some(c => c.action.kind === 'sell_joker'), 'Seed Money at $28 should allow selling to cross $30 interest bracket');
  const stA8Rich = adviceMod.adaptLiveState(
    makeVisibleShop({ ante: 8, nextKind: 'boss', money: 18, jokers: [mkJoker(1, 'j_gros_michel', 'Gros Michel', 3, '+15 Mult')] }),
    makeTracker(8, 'boss'),
    { phaseA: 'A2-2b' },
  ).state;
  assert.equal(generateShopCandidates(stA8Rich).some(c => c.action.kind === 'sell_joker'), false, 'A8 Final Boss should not generate crossesInterest standalone sells');
});

test('BUG-06b: Baseball Card with 0 Uncommons and Erosion with >=52 cards receive zero blind scaling credit; deck-less xMult is dormant', async () => {
  const adviceMod = await loadAdviceMod();
  // FR26UTBS A6 R14: 4 Commons + 1 Rare, 0 Uncommons -> Baseball Card swap must NOT get blind +3.0 pts!
  const visZeroUnc = makeVisibleShop({
    ante: 6,
    nextKind: 'big',
    money: 40,
    smallScore: 20000,
    bigScore: 30000,
    bossScore: 40000,
    jokers: [
      mkJoker(1, 'j_ice_cream', 'Ice Cream', 2, '+80 Chips'),
      mkJoker(2, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(3, 'j_abstract', 'Abstract Joker', 2, '+3 Mult for each Joker card'),
      mkJoker(4, 'j_blue_joker', 'Blue Joker', 2, '+2 Chips for each remaining card in deck'),
      mkJoker(5, 'j_duo', 'The Duo', 4, 'X2 Mult if played hand contains a Pair'),
    ],
    shopCards: [
      { id: 10, key: 'j_baseball', label: 'Baseball Card', set: 'JOKER', state: [], modifier: {}, cost: { buy: 8, sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
      { id: 11, key: 'j_erosion', label: 'Erosion', set: 'JOKER', state: [], modifier: {}, cost: { buy: 6, sell: 3 }, value: { effect: '+4 Mult for each card below 52 in your full deck' } },
    ],
  });
  const stateZeroUnc = adviceMod.adaptLiveState(visZeroUnc, makeTracker(6, 'big'), { phaseA: 'A2-2b' }).state;
  const pB2 = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });
  const shZero = assessShopShadow(stateZeroUnc, { ...buildSelectiveSimOptionsForProfile(pB2) });
  const swapBaseball = shZero.ranked.find(r => r.candidate.action.kind === 'swap_joker' && r.candidate.boughtJokerCatalogId === 'baseball' && r.candidate.soldJokerCatalogId === 'ice_cream')!;
  const swapErosion = shZero.ranked.find(r => r.candidate.action.kind === 'swap_joker' && r.candidate.boughtJokerCatalogId === 'erosion' && r.candidate.soldJokerCatalogId === 'ice_cream')!;
  assert.equal(swapBaseball.features.values.addsScalingPotential, 0, 'Baseball Card with 0 Uncommons must have addsScalingPotential = 0');
  assert.equal(swapBaseball.features.values.replacesWeakOrDecaying, 0, 'Baseball Card with 0 Uncommons must not trigger blind replacesWeakOrDecaying');
  assert.ok(swapBaseball.marginOverHold < 0, `Baseball Card with 0 Uncommons must lose to hold (got ${swapBaseball.marginOverHold})`);
  assert.equal(swapErosion.features.values.addsScalingPotential, 0, 'Erosion with 52-card deck must have addsScalingPotential = 0');

  // With 2 Uncommons (Card Sharp + Ramen), Baseball Card gets full 1.2 scaling credit!
  const visTwoUnc = makeVisibleShop({
    ante: 6,
    nextKind: 'big',
    money: 40,
    jokers: [
      mkJoker(1, 'j_ice_cream', 'Ice Cream', 2, '+80 Chips'),
      mkJoker(2, 'j_card_sharp', 'Card Sharp', 3, 'X3 Mult if played poker hand has already been played this round'),
      mkJoker(3, 'j_ramen', 'Ramen', 3, 'X2 Mult'),
      mkJoker(4, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(5, 'j_blue_joker', 'Blue Joker', 2, '+2 Chips for each remaining card in deck'),
    ],
    shopCards: [
      { id: 10, key: 'j_baseball', label: 'Baseball Card', set: 'JOKER', state: [], modifier: {}, cost: { buy: 8, sell: 4 }, value: { effect: 'Uncommon Jokers each give X1.5 Mult' } },
    ],
  });
  const stateTwoUnc = adviceMod.adaptLiveState(visTwoUnc, makeTracker(6, 'big'), { phaseA: 'A2-2b' }).state;
  const shTwo = assessShopShadow(stateTwoUnc, { ...buildSelectiveSimOptionsForProfile(pB2) });
  const swapBaseballGood = shTwo.ranked.find(r => r.candidate.boughtJokerCatalogId === 'baseball' && r.candidate.soldJokerCatalogId === 'ice_cream')!;
  assert.equal(swapBaseballGood.features.values.addsScalingPotential, 1.2);

  // Deck-less Blackboard (all red cards -> 0 dark cards) is dormant in partial-score-proxy!
  const redDeck: Card[] = (['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'] as const).flatMap(rank =>
    (['H', 'D'] as const).map(suit => ({
      instanceId: `${rank}${suit}`,
      rank,
      suit,
      enhancement: 'none' as const,
      edition: 'base' as const,
      seal: 'none' as const,
      extraChips: 0,
    })),
  );
  const bbState = adviceMod.adaptLiveState(
    makeVisibleShop({
      ante: 4,
      money: 30,
      jokers: [mkJoker(1, 'j_blackboard', 'Blackboard', 3, 'X3 Mult if all cards held in hand are Spades or Clubs')],
    }),
    makeTracker(4, 'boss'),
    { phaseA: 'A2-2b' },
  ).state;
  bbState.observed.deck = known({ cards: redDeck });
  const bbProxy = estimatePartialRunScore(bbState, { calibrated: true, strictObservedCounters: true, shop2B: true });
  assert.equal(bbProxy.composition.activeXMultProduct, 1, 'Blackboard on all-red deck must be dormant (1x)');
});

test('BUG-06c: owned Luchador is modeled in MC on Boss, protected from auto-sell, and ctrl does not double-count on buy', async () => {
  const adviceMod = await loadAdviceMod();
  // FR26H3VY A5 R14: already owns Luchador right before The Needle (1 hand, 22,000 target).
  const visOwnedLuch = makeVisibleShop({
    ante: 5,
    nextKind: 'boss',
    money: 28,
    smallScore: 11000,
    bigScore: 16500,
    bossScore: 22000,
    bossName: 'The Needle',
    jokers: [
      mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(2, 'j_cavendish', 'Cavendish', 2, 'X3 Mult'),
      mkJoker(3, 'j_blue_joker', 'Blue Joker', 2, '+2 Chips for each remaining card in deck'),
      mkJoker(4, 'j_jolly', 'Jolly Joker', 2, '+8 Mult if played hand contains a Pair'),
      mkJoker(5, 'j_luchador', 'Luchador', 2, 'Sell this card to disable the current Boss Blind'),
    ],
    shopCards: [
      { id: 10, key: 'j_ice_cream', label: 'Ice Cream', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: '+100 Chips' } },
    ],
    hands: { ...BASE_HANDS, Pair: { level: 3, chips: 40, mult: 4, played: 15, played_this_round: 0 } },
  });
  const stateOwnedLuch = adviceMod.adaptLiveState(visOwnedLuch, makeTracker(5, 'boss'), { phaseA: 'A2-2b' }).state;

  for (const policyId of ['utility-b2-dev', 'utility-2.1-mc'] as const) {
    const prof = resolveShopPolicyProfile({ policy: policyId, consumer: 'sweep' });
    const res = assessShopWithSelectiveSim(stateOwnedLuch, buildSelectiveSimOptionsForProfile(prof, { now: () => 0 }));
    const holdSim = res.selectiveSim.simByActionId?.get('hold');
    const swapLuch = res.ranked.find(r => r.candidate.soldJokerCatalogId === 'luchador' && r.candidate.boughtJokerCatalogId === 'ice_cream')!;
    const swapSim = res.selectiveSim.simByActionId?.get(swapLuch.candidate.action.actionId);
    assert.equal(holdSim?.legalIntervention, 'luchador_boss_disable', `${policyId}: hold with owned Luchador must model disabling The Needle`);
    assert.ok((holdSim?.baseWinRate ?? 0) >= 0.85, `${policyId}: pBoss with owned Luchador must reflect 5 hands, got ${holdSim?.baseWinRate}`);
    assert.equal(swapLuch.features.values.replacesWeakOrDecaying, 0, `${policyId}: selling Luchador before Boss must NOT get replacesWeakOrDecaying`);
    assert.equal(swapSim?.legalIntervention, undefined, `${policyId}: swapping away Luchador loses boss disable`);
    assert.ok((swapSim?.candidateWinRate ?? 1) < (holdSim?.baseWinRate ?? 0) - 0.4, `${policyId}: selling Luchador before Needle must crash MC survival`);
    assert.notEqual(res.selectedAction.actionId, swapLuch.candidate.action.actionId, `${policyId}: must NOT sell Luchador for Ice Cream before The Needle`);
  }

  // ctrl (utility-2.1-mc) buying Luchador at The Wall must NOT add +5 analytical bonus on top of MC boss-disable!
  const visBuyLuch = makeVisibleShop({
    ante: 5,
    nextKind: 'big',
    money: 28,
    smallScore: 11000,
    bigScore: 16500,
    bossScore: 44000,
    bossName: 'The Wall',
    jokers: [
      mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(2, 'j_cavendish', 'Cavendish', 2, 'X3 Mult'),
    ],
    shopCards: [
      { id: 10, key: 'j_luchador', label: 'Luchador', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'Sell this card to disable the current Boss Blind' } },
    ],
    hands: { ...BASE_HANDS, Pair: { level: 4, chips: 55, mult: 5, played: 12, played_this_round: 0 } },
  });
  const stateBuyLuch = adviceMod.adaptLiveState(visBuyLuch, makeTracker(5, 'big'), { phaseA: 'A2-2b' }).state;
  const pCtrl = resolveShopPolicyProfile({ policy: 'utility-2.1-mc', consumer: 'sweep' });
  const resCtrl = assessShopWithSelectiveSim(stateBuyLuch, buildSelectiveSimOptionsForProfile(pCtrl, { now: () => 0 }));
  const buyLuchEntry = resCtrl.ranked.find(r => r.candidate.boughtJokerCatalogId === 'luchador')!;
  const buyLuchSim = resCtrl.selectiveSim.simByActionId?.get(buyLuchEntry.candidate.action.actionId);
  assert.equal(buyLuchSim?.legalIntervention, 'luchador_boss_disable');
  assert.equal(buyLuchEntry.score, scoreFeatureVector(buyLuchEntry.features, resolveModelForShopPolicyProfile(pCtrl)), 'ctrl must not double-count +5*luchadorGain when MC already disabled boss');
});

test('BUG-06d: The Hermit & Temperance score strongly positive under cashOnce in survival, endgame, and Ante 8 Final Boss', async () => {
  const adviceMod = await loadAdviceMod();
  const pB2 = resolveShopPolicyProfile({ policy: 'utility-b2-dev', consumer: 'sweep' });

  // 1) computeCashOnceLiquidity at Final Boss credits positive cash creation (+$17) while still zeroing spend-down (-$20)
  const finalGain = computeCashOnceLiquidity({
    moneyBefore: 20, moneyAfter: 37, reserve: 0, hasManualReserve: false,
    isFinalBoss: true, ownsCashScaler: false, baseBreakdown: null, afterBreakdown: null,
  });
  const finalSpend = computeCashOnceLiquidity({
    moneyBefore: 30, moneyAfter: 10, reserve: 0, hasManualReserve: false,
    isFinalBoss: true, ownsCashScaler: false, baseBreakdown: null, afterBreakdown: null,
  });
  assert.ok(finalGain.liquidityDeltaNorm > 0.8, `Expected positive liquidityDeltaNorm for +$17 at Final Boss, got ${finalGain.liquidityDeltaNorm}`);
  assert.equal(finalSpend.liquidityDeltaNorm, 0);

  // 2) FR26H7TW A8 R22 (Final Boss): The Hermit (+$17) strictly beats hold AND Blank voucher (-$10)
  const a8HermitVis = makeVisibleShop({
    ante: 8,
    nextKind: 'boss',
    money: 23,
    smallScore: 50000,
    bigScore: 75000,
    bossScore: 300000,
    bossName: 'Violet Vessel',
    jokers: [
      mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(2, 'j_cavendish', 'Cavendish', 2, 'X3 Mult'),
    ],
    shopCards: [
      { id: 10, key: 'c_hermit', label: 'The Hermit', set: 'TAROT', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Doubles money (Max of $20)' } },
    ],
    vouchers: [
      { id: 11, key: 'v_blank', label: 'Blank', set: 'VOUCHER', state: [], modifier: {}, cost: { buy: 10, sell: 5 }, value: { effect: 'Does nothing?' } },
    ],
  });
  const a8HermitState = adviceMod.adaptLiveState(a8HermitVis, makeTracker(8, 'boss'), { phaseA: 'A2-2b' }).state;
  const a8Res = assessShopWithSelectiveSim(a8HermitState, buildSelectiveSimOptionsForProfile(pB2, { now: () => 0 }));
  const hermitA8 = a8Res.ranked.find(r => r.candidate.action.metadata.catalogId === 'c_hermit')!;
  const blankA8 = a8Res.ranked.find(r => r.candidate.action.metadata.catalogId === 'v_blank')!;
  assert.ok(hermitA8.marginOverHold > 1.5, `The Hermit (+$17) at A8 Final Boss must have high positive margin, got ${hermitA8.marginOverHold}`);
  assert.ok(hermitA8.score > blankA8.score + 1.5, 'The Hermit must strictly beat Blank voucher at A8 Final Boss');
  assert.equal(a8Res.selectedAction.actionId, hermitA8.candidate.action.actionId);

  // 3) FR26H7TW A7 R18 (endgame, non-final boss): The Hermit (+$17) scores strongly positive (not -0.137!)
  const a7HermitVis = makeVisibleShop({
    ante: 7,
    nextKind: 'big',
    money: 30,
    smallScore: 35000,
    bigScore: 52500,
    bossScore: 70000,
    jokers: [
      mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(2, 'j_cavendish', 'Cavendish', 2, 'X3 Mult'),
      mkJoker(3, 'j_card_sharp', 'Card Sharp', 3, 'X3 Mult'),
      mkJoker(4, 'j_duo', 'The Duo', 4, 'X2 Mult'),
    ],
    shopCards: [
      { id: 10, key: 'c_hermit', label: 'The Hermit', set: 'TAROT', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Doubles money (Max of $20)' } },
    ],
    hands: { ...BASE_HANDS, Pair: { level: 6, chips: 85, mult: 7, played: 20, played_this_round: 0 } },
  });
  const a7HermitState = adviceMod.adaptLiveState(a7HermitVis, makeTracker(7, 'big'), { phaseA: 'A2-2b' }).state;
  const a7Res = assessShopWithSelectiveSim(a7HermitState, buildSelectiveSimOptionsForProfile(pB2, { now: () => 0 }));
  const hermitA7 = a7Res.ranked.find(r => r.candidate.action.metadata.catalogId === 'c_hermit')!;
  assert.ok(hermitA7.marginOverHold > 2.0, `The Hermit (+$17) in endgame must be strongly positive, got ${hermitA7.marginOverHold}`);
  assert.equal(a7Res.selectedAction.actionId, hermitA7.candidate.action.actionId);

  // 4) FR26SN2V A7 R18 (survival): Temperance (+$10) beats Reroll ($6) and hold
  const a7TempVis = makeVisibleShop({
    ante: 7,
    nextKind: 'big',
    money: 28,
    rerollCost: 6,
    smallScore: 35000,
    bigScore: 52500,
    bossScore: 70000,
    jokers: [
      mkJoker(1, 'j_gros_michel', 'Gros Michel', 4, '+15 Mult'),
      mkJoker(2, 'j_blue_joker', 'Blue Joker', 4, '+2 Chips'),
      mkJoker(3, 'j_abstract', 'Abstract Joker', 5, '+3 Mult'),
    ],
    shopCards: [
      { id: 10, key: 'c_temperance', label: 'Temperance', set: 'TAROT', state: [], modifier: {}, cost: { buy: 3, sell: 1 }, value: { effect: 'Gives total sell value of all current Jokers (Max of $50)' } },
    ],
  });
  const a7TempState = adviceMod.adaptLiveState(a7TempVis, makeTracker(7, 'big'), { phaseA: 'A2-2b' }).state;
  const a7TempRes = assessShopWithSelectiveSim(a7TempState, buildSelectiveSimOptionsForProfile(pB2, { now: () => 0 }));
  const tempEntry = a7TempRes.ranked.find(r => r.candidate.action.metadata.catalogId === 'c_temperance')!;
  const rerollEntry = a7TempRes.ranked.find(r => r.candidate.action.kind === 'reroll')!;
  assert.ok(tempEntry.score > rerollEntry.score, `Temperance (+$10) must beat $6 Reroll in survival (${tempEntry.score} vs ${rerollEntry.score})`);
  assert.equal(a7TempRes.selectedAction.actionId, tempEntry.candidate.action.actionId);
});

test('BUG-07: computeEffectiveHoldThreshold eliminates double hysteresis and never rejects positive #1 actions at pBoss=0%', async () => {
  // Unit assertions on threshold helper
  assert.equal(computeEffectiveHoldThreshold({ baseThreshold: 0.15, holdActionWeight: 0.1884, isFinalBoss: false, ownsCashScaler: false, effHoldWinRate: 0, shop2B: true }), 0);
  assert.equal(computeEffectiveHoldThreshold({ baseThreshold: 0.35, holdActionWeight: 0.4738, isFinalBoss: true, ownsCashScaler: false, effHoldWinRate: 0.9, shop2B: true }), 0);
  assert.equal(computeEffectiveHoldThreshold({ baseThreshold: 0.35, holdActionWeight: 0.4738, isFinalBoss: false, ownsCashScaler: false, effHoldWinRate: 0.9, shop2B: true }), 0.02);
  assert.equal(computeEffectiveHoldThreshold({ baseThreshold: 0.15, holdActionWeight: 0.1884, isFinalBoss: false, ownsCashScaler: false, effHoldWinRate: 0, shop2B: false }), 0.15, 'Legacy shop2B=false must stay untouched');

  // End-to-end shadow shop at pBoss = 0% where #1 non-hold has small positive marginOverHold (0 < Δ < 0.15):
  // under shop2B it MUST be chosen instead of rejected for hold!
  const adviceMod = await loadAdviceMod();
  const vis = makeVisibleShop({
    ante: 5,
    nextKind: 'boss',
    money: 26,
    smallScore: 11000,
    bigScore: 16500,
    bossScore: 22000,
    jokers: [
      mkJoker(1, 'j_gros_michel', 'Gros Michel', 2, '+15 Mult'),
      mkJoker(2, 'j_blue_joker', 'Blue Joker', 2, '+2 Chips'),
    ],
    shopCards: [
      { id: 10, key: 'j_joker', label: 'Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 2, sell: 1 }, value: { effect: '+4 Mult' } },
    ],
  });
  const state = adviceMod.adaptLiveState(vis, makeTracker(5, 'boss'), { phaseA: 'A2-2b' }).state;
  const zeroSim: SimulationSignal = {
    baseWinRate: 0,
    candidateWinRate: 0,
    candidateSpareHandRate: 0,
    samples: 32,
    winCount: 0,
    relativeDeficit: 0.6,
    quantiles: { p10: 5000, p50: 8000, p90: 10000 },
    provenance: 'simulated',
    scenario: { blindKind: 'boss', ante: 5, bossName: 'the_hook', targetChips: 22000 },
  };
  const simMap = new Map<string, SimulationSignal>([
    ['hold', zeroSim],
    ['buy_joker:api-card-10', { ...zeroSim, relativeDeficit: 0.52, quantiles: { p10: 6000, p50: 9500, p90: 12000 } }],
  ]);
  const res = assessShopShadow(state, {
    model: UTILITY_MODEL_B2_BT,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    cashOnce: true,
    simByActionId: simMap,
  });
  const topNonHold = res.ranked.find(r => r.candidate.action.kind !== 'hold')!;
  if (topNonHold.marginOverHold > 0) {
    assert.equal(res.selectedAction.actionId, topNonHold.candidate.action.actionId, `At pBoss=0%, positive #1 action (margin=${topNonHold.marginOverHold}) must not be rejected for hold`);
  }
});
