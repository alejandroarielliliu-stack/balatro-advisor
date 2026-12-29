import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { UTILITY_MODEL_B2_BT, UTILITY_MODEL_B2_BT_META } from '../src/advisor/models/utility-b2-bt.js';
import { UTILITY_MODEL_V2_1_BT } from '../src/advisor/models/utility-v2.1-bt.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  B2_DEV_SHOP_POLICY_PROFILE,
  V2_1_MC_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  resolveModelForShopPolicyProfile,
  resolveShopPolicyProfile,
} from '../src/advisor/shop-policy-profile.js';
import { assessShopWithSelectiveSim } from '../src/advisor/selective-sim.js';
import type { StrategicRegime } from '../src/advisor/decision-contract.js';
import type { GameStateV02 } from '../src/state/model.js';

const REGIMES: readonly StrategicRegime[] = ['survival', 'growth', 'endgame'];

test('PR B2.6 modelo utility-b2-bt: invariantes estructurales, signos causales, guardias congeladas y compuerta CV', () => {
  assert.equal(UTILITY_MODEL_B2_BT.modelVersion, 'utility-b2-bt');
  assert.equal(UTILITY_MODEL_B2_BT.featureSchema, 'features-1');
  assert.equal(UTILITY_MODEL_B2_BT_META.extractorVersion, 'features-b2-5');
  assert.equal(UTILITY_MODEL_B2_BT_META.passedGate, true);
  assert.ok(UTILITY_MODEL_B2_BT_META.oofValidation.deltaLogLossCi95[1]! < 0);
  assert.ok(UTILITY_MODEL_B2_BT_META.oofValidation.trainedRegret <= UTILITY_MODEL_B2_BT_META.oofValidation.priorRegret);
  assert.equal(
    createHash('sha256').update(JSON.stringify(UTILITY_MODEL_B2_BT.regimes)).digest('hex'),
    UTILITY_MODEL_B2_BT_META.weightsHash,
  );

  const nonNegativeKeys = [
    'simWinRate', 'deltaSimWinRate', 'simSpareHandRate', 'liquidityDeltaNorm',
    'closesNextBlindGap', 'closesBossGap', 'deltaProxyLogScore', 'deltaProxyLogBoss',
    'addsMissingBaseMult', 'addsMissingChips', 'addsActiveXMult', 'addsScalingPotential',
    'isFreeOffer', 'voucherPersistentValue', 'packEvNetNorm', 'packRecommendedSignal',
  ];
  const nonPositiveKeys = [
    'isSwapAction', 'rerollCostPenalty', 'isStandaloneSell', 'bossCounterPenalty',
    'isOffBuildPlanet', 'isPureUtilityEarly', 'isDecayingLate',
    'sellsUnknownCounterScaler', 'sellsAstronomerWithFreeOffers', 'sellsScalingOrEconWithOpenSlot',
    'nerfsStencil', 'boughtIsRental', 'isLateFullSlotSpectral', 'isDormantXMultWhenStarving',
  ];
  const frozenSafetyGuards = [
    'sellsAstronomerWithFreeOffers', 'sellsScalingOrEconWithOpenSlot', 'sellsUnknownCounterScaler',
    'nerfsStencil', 'boughtIsRental', 'isLateFullSlotSpectral', 'isDormantXMultWhenStarving',
    'simWinRate', 'isHoldAction',
  ];

  for (const r of REGIMES) {
    const reg = UTILITY_MODEL_B2_BT.regimes[r];
    const prior = UTILITY_MODEL_V2_1_BT.regimes[r];
    assert.equal(reg.bias, 0, `${r}.bias debe permanecer en 0`);
    assert.equal(reg.holdThreshold, prior.holdThreshold, `${r}.holdThreshold debe conservarse`);
    for (const [k, v] of Object.entries(reg.weights)) {
      assert.ok(Number.isFinite(v), `${r}.weights.${k} debe ser finito`);
    }
    for (const k of nonNegativeKeys) {
      assert.ok((reg.weights[k] ?? 0) >= 0, `${r}.weights.${k} debe ser >= 0, obtenido ${reg.weights[k]}`);
    }
    for (const k of nonPositiveKeys) {
      assert.ok((reg.weights[k] ?? 0) <= 0, `${r}.weights.${k} debe ser <= 0, obtenido ${reg.weights[k]}`);
    }
    assert.ok((reg.weights.rerollCostPenalty ?? 0) <= -0.15, `${r}.rerollCostPenalty debe ser <= -0.15`);
    for (const g of frozenSafetyGuards) {
      assert.equal(reg.weights[g], prior.weights[g], `${r}.weights.${g} debe permanecer congelado en prior`);
    }
  }
});

test('PR B2.6 cableado promovido en utility-b2-dev: utility-2.1-mc congelado, pass1Model congelado y manifiesto SHA-256', async () => {
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.id, 'utility-2.1-mc');
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.btRecalibrated, false);
  assert.equal(V2_1_MC_SHOP_POLICY_PROFILE.b2Flags.revealContinuation, false);
  assert.equal(resolveModelForShopPolicyProfile(V2_1_MC_SHOP_POLICY_PROFILE), UTILITY_MODEL_V2_1_BT);

  const mcOpts = buildSelectiveSimOptionsForProfile(V2_1_MC_SHOP_POLICY_PROFILE);
  assert.equal(mcOpts.model, UTILITY_MODEL_V2_1_BT);
  assert.equal(mcOpts.pass1Model, undefined);

  assert.equal(ACTIVE_SHOP_POLICY_PROFILE, B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.id, 'utility-b2-dev');
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.extractorVersion, 'features-b2-5');
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.btRecalibrated, true);
  assert.equal(B2_DEV_SHOP_POLICY_PROFILE.b2Flags.revealContinuation, false);
  assert.equal(resolveModelForShopPolicyProfile(B2_DEV_SHOP_POLICY_PROFILE), UTILITY_MODEL_B2_BT);

  const b2Opts = buildSelectiveSimOptionsForProfile(B2_DEV_SHOP_POLICY_PROFILE);
  assert.equal(b2Opts.model, UTILITY_MODEL_B2_BT);
  assert.equal(b2Opts.pass1Model, UTILITY_MODEL_V2_1_BT);

  // Explicit opt-out restores frozen v2.1-bt cleanly.
  const b2PriorProfile = resolveShopPolicyProfile({ policy: 'utility-b2-dev', b2Flags: { btRecalibrated: false } });
  const b2PriorOpts = buildSelectiveSimOptionsForProfile(b2PriorProfile);
  assert.equal(b2PriorOpts.model, UTILITY_MODEL_V2_1_BT);
  assert.equal(b2PriorOpts.pass1Model, undefined);

  // Verify sweep manifest tracks compiled utility-b2-bt.js with SHA-256 hash.
  const sweepMod = await import(pathToFileURL(resolve('audit/live-policy/sweep.mjs')).href) as {
    MANIFEST_DEPENDENCY_PATHS: readonly string[];
    versionManifest: (cfg?: unknown) => { workerHashes: Record<string, string>; configHash?: string };
  };
  assert.ok(sweepMod.MANIFEST_DEPENDENCY_PATHS.includes('dist/src/advisor/models/utility-b2-bt.js'));
  const mCtrl = sweepMod.versionManifest({ policy: 'utility-2.1-mc', b2Flags: V2_1_MC_SHOP_POLICY_PROFILE.b2Flags });
  const mDev = sweepMod.versionManifest({ policy: 'utility-b2-dev', b2Flags: B2_DEV_SHOP_POLICY_PROFILE.b2Flags });
  assert.ok(typeof mDev.workerHashes['dist/src/advisor/models/utility-b2-bt.js'] === 'string');
  assert.equal(mDev.workerHashes['dist/src/advisor/models/utility-b2-bt.js']!.length, 64);
  assert.notEqual(mCtrl.configHash, mDev.configHash);

  // Pass-1 top-K MC invariance: utility-b2-dev with btRecalibrated=true simulates the EXACT same top-K set as btRecalibrated=false.
  const adviceMod = await import(pathToFileURL(resolve('audit/live-policy/advice.mjs')).href) as {
    adaptLiveState: (v: unknown, t: unknown, opts?: unknown) => { state: GameStateV02 };
  };
  const vis = {
    state: 'SHOP',
    ante_num: 3,
    round_num: 7,
    won: false,
    money: 28,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    hand: { count: 0, limit: 8, cards: [] },
    jokers: {
      limit: 5,
      count: 2,
      cards: [
        { id: 1, key: 'j_gros_michel', label: 'Gros Michel', set: 'JOKER', state: [], modifier: {}, cost: { sell: 2 }, value: { effect: '+15 Mult' } },
        { id: 2, key: 'j_jolly', label: 'Jolly Joker', set: 'JOKER', state: [], modifier: {}, cost: { sell: 1 }, value: { effect: '+8 Mult if played hand contains a Pair' } },
      ],
    },
    consumables: { limit: 2, count: 0, cards: [] },
    shop: {
      count: 2,
      cards: [
        { id: 10, key: 'j_supernova', label: 'Supernova', set: 'JOKER', state: [], modifier: {}, cost: { buy: 5, sell: 2 }, value: { effect: 'Adds the number of times poker hand has been played this run to Mult' } },
        { id: 11, key: 'j_abstract', label: 'Abstract Joker', set: 'JOKER', state: [], modifier: {}, cost: { buy: 4, sell: 2 }, value: { effect: '+3 Mult for each Joker card' } },
      ],
    },
    vouchers: { count: 0, cards: [] },
    packs: { count: 0, cards: [] },
    used_vouchers: {},
    blinds: {
      small: { status: 'DEFEATED', score: 2000 },
      big: { status: 'UPCOMING', score: 3000 },
      boss: { status: 'UPCOMING', name: 'The Hook', score: 4000 },
    },
    hands: Object.fromEntries([
      'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush',
      'Full House', 'Four of a Kind', 'Straight Flush', 'Five of a Kind', 'Flush House', 'Flush Five',
    ].map(n => [n, { level: 1, chips: 10, mult: 2, played: n === 'Pair' ? 6 : 0, played_this_round: 0 }])),
  };
  const tracker = {
    runId: 'b2-bt-invariance',
    revision: 1,
    lastCleared: { ante: 3, kind: 'small' },
    knownDeckUnmodified: true,
    skips: 0,
    tarotsUsed: 0,
    planetsUsed: [],
  };
  const state = adviceMod.adaptLiveState(vis, tracker, { phaseA: 'A2-2b' }).state;
  const rCal = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(B2_DEV_SHOP_POLICY_PROFILE, { now: () => 0 }));
  const rPre = assessShopWithSelectiveSim(state, buildSelectiveSimOptionsForProfile(b2PriorProfile, { now: () => 0 }));
  assert.equal(rCal.modelVersion, 'utility-b2-bt');
  assert.equal(rPre.modelVersion, 'utility-v2.1-bt');
  assert.deepEqual(rCal.selectiveSim.simulatedActionIds, rPre.selectiveSim.simulatedActionIds);
});
