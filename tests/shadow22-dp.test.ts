import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { standardDeck } from '../src/catalog/initial.js';
import type { Card, HandId } from '../src/catalog/initial.js';
import type { Consumable } from '../src/rules/full-joker-contract.js';
import type { CurrentShopOffer, GameStateV02, JokerInstance } from '../src/state/model.js';
import { parseState } from '../src/state/validation.js';
import type { Shadow22GbdtModelArtifact } from '../src/advisor/shadow22/gbdt-inference.js';
import { SHADOW22_GBDT_MODEL } from '../src/advisor/shadow22/gbdt-model.js';
import { SHADOW22_FEATURE_KEYS } from '../src/advisor/shadow22/features.js';
import {
  DEFAULT_FAST_MC_GUARDRAIL_POLICY,
  evaluateFastMcGuardrail,
  isActionTacticallyInvariantForFastMc,
} from '../src/advisor/shadow22/guardrail.js';
import {
  assessShopShadow22Dp,
  SHADOW22_DP_DEFAULT_MARGIN_TAU,
  SHADOW22_DP_DEFAULT_STOCHASTIC_M,
  SHADOW22_DP_POLICY_VERSION,
  SHADOW22_SEARCH_D1_SCOPE,
} from '../src/advisor/shadow22/search-d1.js';
import { known } from './helpers.js';

function makeJoker(
  catalogId: string,
  opts: {
    instanceId?: string;
    edition?: 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative';
    stickers?: ('eternal' | 'perishable' | 'rental')[];
    sellValue?: number;
    counters?: JokerInstance['counters'];
  } = {},
): JokerInstance {
  return {
    instanceId: opts.instanceId ?? `j-${catalogId}`,
    catalogId,
    edition: known(opts.edition ?? 'base'),
    stickers: known(opts.stickers ?? []),
    sellValue: known(opts.sellValue ?? 2),
    counters: opts.counters ?? {},
  };
}

function makeShopState(opts: {
  runId?: string;
  seed?: string;
  updatedAt?: string;
  ante?: number;
  blindKind?: 'small' | 'big' | 'boss';
  blindTarget?: number;
  money?: number;
  jokerSlots?: number;
  jokers?: JokerInstance[];
  consumables?: Consumable[];
  cardOffers?: CurrentShopOffer[];
  voucherOffers?: { offerId: string; catalogId: string; price: number }[];
  packOffers?: { offerId: string; catalogId: string; price: number }[];
  deckCards?: Card[];
  unknownDeck?: boolean;
  handLevels?: Partial<Record<HandId, number>>;
} = {}): GameStateV02 {
  const ante = opts.ante ?? 4;
  const blindKind = opts.blindKind ?? 'small';
  const blindTarget = opts.blindTarget ?? 6000;
  const raw = readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8');
  const parsed = parseState(raw);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error('Fixture shop-purchase.json inválido');
  const st = structuredClone(parsed.value) as GameStateV02;
  st.schemaVersion = '0.2';
  st.runId = opts.runId ?? 'dp-test-run';
  st.revision = 12;
  st.updatedAt = opts.updatedAt ?? '2026-04-01T00:00:00Z';
  st.phase = 'shop';
  st.phaseData = { origin: known({ ante, kind: blindKind }) };
  if (opts.seed !== undefined) st.seed = opts.seed;
  else delete st.seed;
  st.observed.deckId = known('blue');
  st.observed.stakeId = known('white');
  st.observed.money = known(opts.money ?? 30);
  st.observed.resources = {
    handsPerRound: known(4),
    discardsPerRound: known(3),
    handSize: known(8),
    jokerSlots: known(opts.jokerSlots ?? 5),
  };
  st.observed.nextBlind = known({
    ante,
    kind: blindKind,
    bossId: known(blindKind === 'boss' ? 'the_hook' : 'none'),
    target: known(blindTarget),
    reward: known(3),
  });
  st.observed.visibleBoss = known({
    ante,
    kind: 'boss',
    bossId: known('the_hook'),
    target: known(blindTarget * 2),
    reward: known(5),
  });
  st.observed.jokers = known(opts.jokers ?? []);
  st.observed.deck = opts.unknownDeck
    ? { status: 'unknown', reason: 'test-unknown-deck' }
    : known({ cards: opts.deckCards ?? standardDeck() });
  if (opts.handLevels && st.observed.handBases.status === 'known' && 'values' in st.observed.handBases.value) {
    const vals = st.observed.handBases.value.values;
    if (opts.handLevels.pair) {
      vals.pair = known({ level: opts.handLevels.pair, chips: 10 + 15 * (opts.handLevels.pair - 1), mult: 2 + (opts.handLevels.pair - 1) });
    }
  }
  st.observed.shop = known({
    shopId: 'shop-dp-test',
    cardOffers: opts.cardOffers ?? [],
    voucherOffers: (opts.voucherOffers ?? []).map(v => ({ offerId: v.offerId, catalogId: v.catalogId, price: known(v.price) })),
    packOffers: (opts.packOffers ?? []).map(p => ({ offerId: p.offerId, catalogId: p.catalogId, price: known(p.price) })),
    ignoredOtherOffers: [],
  });
  st.observed.jokerContext = known({
    consumables: known(opts.consumables ?? []),
    consumableSlots: known(2),
    tarotsUsed: known(0),
    rerollsThisShop: known(0),
    freeRerollsRemaining: known(0),
    tags: known([]),
  });
  st.observed.outOfScope = known({ vouchers: [], consumables: [], pendingTags: [], otherModifiers: [] });
  return st;
}

test('SHADOW22B-FASTMC-GUARDRAIL: all 4 empirical Astra cuts, exact boundary tolerances, zero safe-band penalty, unknown deck', () => {
  // 1. High confidence band (`base >= 0.85`): allow drop <= 0.08, reject drop > 0.08
  const okHigh = evaluateFastMcGuardrail({ baseFastMcWin: 0.90, candFastMcWin: 0.82, ante: 4, actionKind: 'swap_joker' });
  assert.equal(okHigh.allowed, true);
  assert.equal(okHigh.blockedByGuardrail, false);
  assert.equal(okHigh.blockReason, null);

  const badHigh = evaluateFastMcGuardrail({ baseFastMcWin: 0.90, candFastMcWin: 0.819, ante: 4, actionKind: 'swap_joker' });
  assert.equal(badHigh.allowed, false);
  assert.equal(badHigh.blockedByGuardrail, true);
  assert.equal(badHigh.blockReason, 'high_band_drop_exceeded');

  // 2. Fragile band (`base < 0.85`): allow drop <= 0.05, reject drop > 0.05
  const okLow = evaluateFastMcGuardrail({ baseFastMcWin: 0.72, candFastMcWin: 0.67, ante: 4, actionKind: 'swap_joker' });
  assert.equal(okLow.allowed, true);
  const badLow = evaluateFastMcGuardrail({ baseFastMcWin: 0.72, candFastMcWin: 0.669, ante: 4, actionKind: 'swap_joker' });
  assert.equal(badLow.allowed, false);
  assert.equal(badLow.blockReason, 'low_band_drop_exceeded');

  // 3. Absolute floor (`base >= 0.95` -> cand must be >= 0.85 even if policy maxDropWhenHigh were wider)
  const badFloor = evaluateFastMcGuardrail({
    baseFastMcWin: 0.96,
    candFastMcWin: 0.84,
    ante: 5,
    actionKind: 'swap_joker',
    policy: { ...DEFAULT_FAST_MC_GUARDRAIL_POLICY, maxDropWhenHigh: 0.15 },
  });
  assert.equal(badFloor.allowed, false);
  assert.equal(badFloor.blockReason, 'safe_floor_breached');

  // 4. Endgame (Ante 8 or regime === 'endgame'): tighten to max drop 0.03
  const okEnd = evaluateFastMcGuardrail({ baseFastMcWin: 0.94, candFastMcWin: 0.91, ante: 8, actionKind: 'swap_joker' });
  assert.equal(okEnd.allowed, true);
  const badEnd = evaluateFastMcGuardrail({ baseFastMcWin: 0.94, candFastMcWin: 0.909, ante: 8, actionKind: 'swap_joker' });
  assert.equal(badEnd.allowed, false);
  assert.equal(badEnd.blockReason, 'endgame_drop_exceeded');
  const badRegimeEnd = evaluateFastMcGuardrail({ baseFastMcWin: 0.90, candFastMcWin: 0.86, ante: 7, regime: 'endgame', actionKind: 'swap_joker' });
  assert.equal(badRegimeEnd.allowed, false);
  assert.equal(badRegimeEnd.blockReason, 'endgame_drop_exceeded');

  // 5. Unknown Fast-MC: conservatively blocks swap/sell overrides, allows non-destructive buys/holds
  const unkSwap = evaluateFastMcGuardrail({ baseFastMcWin: null, candFastMcWin: null, ante: 4, actionKind: 'swap_joker' });
  assert.equal(unkSwap.allowed, false);
  assert.equal(unkSwap.blockReason, 'fast_mc_unavailable_risky_override');
  const unkBuy = evaluateFastMcGuardrail({ baseFastMcWin: null, candFastMcWin: null, ante: 4, actionKind: 'buy_joker' });
  assert.equal(unkBuy.allowed, true);

  // 6. Tactical invariance helper respects cash-scaling jokers & tactical vouchers
  const plainState = makeShopState({ jokers: [makeJoker('joker')] });
  assert.equal(isActionTacticallyInvariantForFastMc(plainState, { kind: 'reroll', metadata: {} }), true);
  assert.equal(isActionTacticallyInvariantForFastMc(plainState, { kind: 'buy_voucher', metadata: { catalogId: 'v_seed_money' } }), true);
  assert.equal(isActionTacticallyInvariantForFastMc(plainState, { kind: 'buy_voucher', metadata: { catalogId: 'v_grabber' } }), false);
  const bullState = makeShopState({ jokers: [makeJoker('bull')] });
  assert.equal(isActionTacticallyInvariantForFastMc(bullState, { kind: 'reroll', metadata: {} }), false);
});

test('shadow-2.2-dp: deterministic + stochastic d=1 rollouts, conservative τ tiebreak, guardrail block telemetry, loop & executor guards', () => {
  // State with a single carry joker (Cavendish) + weak joker + shop offers (joker, voucher, pack, planet)
  const shopState = makeShopState({
    ante: 4,
    blindKind: 'boss',
    blindTarget: 12000,
    money: 28,
    jokerSlots: 5,
    jokers: [
      makeJoker('cavendish', { instanceId: 'j-carry', sellValue: 2 }),
      makeJoker('joker', { instanceId: 'j-weak1', sellValue: 1 }),
      makeJoker('jolly', { instanceId: 'j-weak2', sellValue: 1 }),
      makeJoker('sly', { instanceId: 'j-weak3', sellValue: 1 }),
      makeJoker('wily', { instanceId: 'j-weak4', sellValue: 1 }),
    ],
    cardOffers: [
      { offerId: 'o-j1', kind: 'joker', catalogId: 'constellation', label: 'Constellation', edition: known('base'), stickers: known([]), price: known(6) },
      { offerId: 'o-p1', kind: 'unsupported', catalogId: 'c_mercury', label: 'Mercury', edition: known('base'), stickers: known([]), price: known(3) },
    ],
    voucherOffers: [{ offerId: 'v-1', catalogId: 'v_overstock_norm', price: 10 }],
    packOffers: [{ offerId: 'pk-1', catalogId: 'celestial-normal', price: 4 }],
  });
  const snapshotBefore = JSON.stringify(shopState);

  const dp = assessShopShadow22Dp(shopState, {
    unlockProfile: 'initially_unlocked',
    marginTau: SHADOW22_DP_DEFAULT_MARGIN_TAU,
    stochasticSamplesM: 4,
    budgetMs: 500,
  });
  assert.equal(dp.policyVersion, SHADOW22_DP_POLICY_VERSION);
  assert.equal(SHADOW22_SEARCH_D1_SCOPE, 'shadow22-search-d1-1');
  assert.equal(SHADOW22_DP_DEFAULT_MARGIN_TAU, 0.04);
  assert.equal(SHADOW22_DP_DEFAULT_STOCHASTIC_M, 6);
  assert.equal(JSON.stringify(shopState), snapshotBefore, 'assessShopShadow22Dp nunca debe mutar el estado de entrada');
  assert.ok(dp.timing.leavesEvaluated > 0);
  // Stochastic candidates (reroll, open_pack, Overstock) MUST use M=4 samples
  const stochCands = dp.candidates.filter(c => c.isStochastic && c.legalOk);
  assert.ok(stochCands.length >= 2, 'reroll / open_pack / Overstock deben evaluarse como estocásticos');
  for (const sc of stochCands) {
    assert.equal(sc.samplesUsed, 4);
  }

  // Conservative τ tiebreak: with huge τ = 0.99, must ALWAYS stay with π₀
  const dpHugeTau = assessShopShadow22Dp(shopState, {
    unlockProfile: 'initially_unlocked',
    marginTau: 0.99,
    stochasticSamplesM: 2,
  });
  assert.equal(dpHugeTau.switchedFromPi0, false);
  assert.equal(dpHugeTau.selectedAction.actionId, dpHugeTau.pi0ActionId);

  // Guardrail blocking suicidal swap override using a controlled synthetic model favoring selling Cavendish
  // Build a legal 5/5 Blue Deck state where Cavendish guarantees surviving a 4,500 blind (~100%),
  // while selling Cavendish drops Fast-MC survival sharply (triggering the guardrail!).
  const carryState = makeShopState({
    ante: 4,
    blindKind: 'boss',
    blindTarget: 4500,
    money: 20,
    jokerSlots: 5,
    jokers: [
      makeJoker('cavendish', { instanceId: 'j-cav', sellValue: 2 }),
      makeJoker('half_joker', { instanceId: 'j-half', sellValue: 2 }),
      makeJoker('golden_joker', { instanceId: 'j-g1', sellValue: 3 }),
      makeJoker('chaos', { instanceId: 'j-c1', sellValue: 2 }),
      makeJoker('cloud_9', { instanceId: 'j-c9', sellValue: 3 }),
    ],
    cardOffers: [
      { offerId: 'o-const', kind: 'joker', catalogId: 'constellation', label: 'Constellation', edition: known('base'), stickers: known([]), price: known(6) },
    ],
  });
  // Synthetic model that gives high logit when `activeXMultLog2` is LOW (artificially preferring selling Cavendish!)
  const xMultFeatIdx = SHADOW22_FEATURE_KEYS.indexOf('activeXMultLog2');
  assert.ok(xMultFeatIdx >= 0);
  const antiCarryModel: Shadow22GbdtModelArtifact = {
    ...SHADOW22_GBDT_MODEL,
    modelVersion: 'test-anti-carry',
    baseLogit: 0,
    learningRate: 1.0,
    shopLogitOffset: 0,
    exitLogitOffset: 0,
    temperature: 1,
    trees: [{
      f: [xMultFeatIdx, -1, -1],
      v: [0.15, 2.5, -1.5], // x <= 0.15 (sold Cavendish: 0.0 vs 0.317!) -> +2.5 logit (~92%), else -1.5 (~18%)
      l: [1, -1, -1],
      r: [2, -1, -1],
    }],
  };
  const dpGuarded = assessShopShadow22Dp(carryState, {
    unlockProfile: 'initially_unlocked',
    marginTau: 0.01,
    stochasticSamplesM: 2,
    budgetMs: 500,
    model: antiCarryModel,
  });
  // The guardrail MUST catch and block the suicidal swap/sell of Cavendish/Half Joker
  assert.ok(dpGuarded.guardrail.evaluatedCount > 0);
  assert.ok(dpGuarded.guardrail.blockedCandidates.length > 0, 'Guardrail debe bloquear overrides suicidas que desploman Fast-MC');
  assert.ok(dpGuarded.guardrail.blockedCandidates.some(b => b.kind === 'swap_joker' || b.kind === 'sell_joker'));

  // Visit loop & step-budget guards
  const dpStep1 = assessShopShadow22Dp(shopState, {
    unlockProfile: 'initially_unlocked',
    stochasticSamplesM: 2,
    visitHistory: {
      remainingShopSteps: 1,
      rerollsInVisit: 4,
      soldJokerCatalogIds: new Set(['constellation']),
      seenStateActionKeys: new Set([dp.visitStateActionKey]),
    },
  });
  for (const c of dpStep1.candidates) {
    if (c.action.kind === 'swap_joker') {
      assert.equal(c.legalOk, false);
      assert.equal(c.loopBlockReason, 'swap_insufficient_step_budget');
    }
    if (c.action.kind === 'reroll') {
      assert.equal(c.loopBlocked, true);
      assert.equal(c.loopBlockReason, 'visit_reroll_cap_reached');
    }
    if (c.action.kind === 'buy_joker') {
      assert.equal(c.loopBlocked, true);
      assert.equal(c.loopBlockReason, 'rebuy_sold_joker_cycle');
    }
  }

  // BalatroBot executor legality: consumable tray full -> buy_use_planet / buy_consumable marked illegal
  const fullTrayState = makeShopState({
    money: 20,
    jokers: [makeJoker('joker')],
    consumables: [
      { instanceId: 'c1', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1, handId: 'pair' },
      { instanceId: 'c2', catalogId: 'c_pluto', kind: 'planet', edition: 'base', sellValue: 1, handId: 'high_card' },
    ],
    cardOffers: [
      { offerId: 'o-pl', kind: 'unsupported', catalogId: 'c_jupiter', label: 'Jupiter', edition: known('base'), stickers: known([]), price: known(3) },
    ],
  });
  const dpTray = assessShopShadow22Dp(fullTrayState, { unlockProfile: 'initially_unlocked', stochasticSamplesM: 2 });
  const planetCand = dpTray.candidates.find(c => c.action.kind === 'buy_use_planet' || c.action.kind === 'buy_consumable');
  if (planetCand) {
    assert.equal(planetCand.legalOk, false, 'Con bandeja 2/2 llena, buy_use_planet debe marcarse ilegal');
  }
  assert.notEqual(dpTray.selectedAction.kind, 'buy_use_planet');
  assert.notEqual(dpTray.selectedAction.kind, 'buy_consumable');

  // BalatroBot executor legality: Negative joker offer when joker slots full -> buy_joker rejected
  const fullNegState = makeShopState({
    money: 20,
    jokerSlots: 5,
    jokers: [
      makeJoker('joker', { instanceId: 'j1' }),
      makeJoker('jolly', { instanceId: 'j2' }),
      makeJoker('sly', { instanceId: 'j3' }),
      makeJoker('wily', { instanceId: 'j4' }),
      makeJoker('mad', { instanceId: 'j5' }),
    ],
    cardOffers: [
      { offerId: 'o-neg', kind: 'joker', catalogId: 'cavendish', label: 'Cavendish', edition: known('negative'), stickers: known([]), price: known(8) },
    ],
  });
  const dpNeg = assessShopShadow22Dp(fullNegState, { unlockProfile: 'initially_unlocked', stochasticSamplesM: 2 });
  const negBuy = dpNeg.candidates.find(c => c.action.kind === 'buy_joker');
  if (negBuy) assert.equal(negBuy.legalOk, false);
});

test('shadow-2.2-dp H1 purity: 0.0 exact invariance under ID/seed/deck/shop-order permutations and static source check', () => {
  const deckA = standardDeck();
  const deckB = [...deckA].reverse().map((c, idx) => ({ ...c, instanceId: `perm-c-${idx}` }));
  const offersA: CurrentShopOffer[] = [
    { offerId: 'api-card-10', kind: 'joker', catalogId: 'constellation', label: 'Constellation', edition: known('base'), stickers: known([]), price: known(6) },
    { offerId: 'api-card-11', kind: 'unsupported', catalogId: 'c_emperor', label: 'The Emperor', edition: known('base'), stickers: known([]), price: known(3) },
  ];
  const offersB: CurrentShopOffer[] = [
    { offerId: 'api-card-99', kind: 'unsupported', catalogId: 'c_emperor', label: 'El Emperador', edition: known('base'), stickers: known([]), price: known(3) },
    { offerId: 'api-card-98', kind: 'joker', catalogId: 'constellation', label: 'Constelación', edition: known('base'), stickers: known([]), price: known(6) },
  ];
  const stateA = makeShopState({
    runId: 'run-alpha',
    seed: 'SECRET_A',
    updatedAt: '2026-01-01T00:00:00Z',
    ante: 4,
    money: 30,
    jokers: [makeJoker('green_joker', { instanceId: 'api-joker-1', counters: { greenMult: known(10) } })],
    cardOffers: offersA,
    voucherOffers: [{ offerId: 'api-voucher-1', catalogId: 'v_overstock_norm', price: 10 }],
    packOffers: [
      { offerId: 'api-pack-1', catalogId: 'arcana-normal', price: 4 },
      { offerId: 'api-pack-2', catalogId: 'celestial-normal', price: 4 },
    ],
    deckCards: deckA,
  });
  const stateB = makeShopState({
    runId: 'run-omega',
    seed: 'SECRET_Z',
    updatedAt: '2026-12-31T23:59:59Z',
    ante: 4,
    money: 30,
    jokers: [makeJoker('green_joker', { instanceId: 'api-joker-777', counters: { greenMult: known(10) } })],
    cardOffers: offersB,
    voucherOffers: [{ offerId: 'api-voucher-999', catalogId: 'v_overstock_norm', price: 10 }],
    packOffers: [
      { offerId: 'api-pack-888', catalogId: 'celestial-normal', price: 4 },
      { offerId: 'api-pack-887', catalogId: 'arcana-normal', price: 4 },
    ],
    deckCards: deckB,
  });

  const dpA = assessShopShadow22Dp(stateA, { unlockProfile: 'initially_unlocked', marginTau: 0.04, stochasticSamplesM: 4, budgetMs: 500 });
  const dpB = assessShopShadow22Dp(stateB, { unlockProfile: 'initially_unlocked', marginTau: 0.04, stochasticSamplesM: 4, budgetMs: 500 });

  assert.equal(dpA.pi0Value, dpB.pi0Value, 'pi0Value debe ser bit-a-bit idéntico');
  assert.equal(dpA.chosenValue, dpB.chosenValue, 'chosenValue debe ser bit-a-bit idéntico');
  const keyA = dpA.candidates.find(c => c.action.actionId === dpA.selectedAction.actionId)?.canonicalActionKey;
  const keyB = dpB.candidates.find(c => c.action.actionId === dpB.selectedAction.actionId)?.canonicalActionKey;
  assert.equal(keyA, keyB, 'Acción canónica elegida debe ser idéntica');

  const mapA = new Map(dpA.candidates.map(c => [c.canonicalActionKey, c.value]));
  const mapB = new Map(dpB.candidates.map(c => [c.canonicalActionKey, c.value]));
  assert.deepEqual([...mapA.keys()].sort(), [...mapB.keys()].sort());
  for (const [k, v] of mapA.entries()) {
    assert.equal(v, mapB.get(k), `Valor de ${k} debe ser exactamente igual (diff = 0.0)`);
  }

  // Static H1 purity checks on search-d1.ts and guardrail.ts
  for (const file of ['src/advisor/shadow22/search-d1.ts', 'src/advisor/shadow22/guardrail.ts']) {
    const src = readFileSync(resolve(file), 'utf8');
    assert.equal(/\bMath\.random\b/.test(src), false, `${file} no debe usar Math.random`);
    assert.equal(/\bDate\.now\b/.test(src), false, `${file} no debe usar Date.now`);
    assert.equal(/\bnode:fs\b|\bnode:crypto\b/.test(src), false, `${file} debe ser puro y apto para navegador`);
    assert.equal(/\bstate\.seed\b|\bstate\.runId\b/.test(src), false, `${file} no debe leer state.seed ni state.runId`);
  }
});
