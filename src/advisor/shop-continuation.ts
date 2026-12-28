import { ALL_JOKER_FACTS } from '../catalog/all-joker-facts.js';
import { BOOSTER_CATALOG } from '../catalog/booster-catalog.js';
import { voucherShopSlots } from '../catalog/vouchers.js';
import { creditLimit } from '../rules/economic-jokers.js';
import { valueFact } from '../rules/core.js';
import type { Card } from '../catalog/initial.js';
import type { CurrentShopOffer, Fact, GameStateV02 } from '../state/model.js';
import { bossScenario, canSellLuchador, computeBossDistance } from './boss-scenario.js';
import { generateShopCandidates } from './candidate-generator.js';
import type { GeneratedShopCandidate } from './candidate-generator.js';
import type { UtilityModelArtifact } from './decision-contract.js';
import { shopDeckHygiene } from './deck-hygiene.js';
import { estimateFastBlindMc, FAST_BLIND_MC_DEFAULT_SAMPLES } from './fast-blind-mc.js';
import { classifyHandIntent } from './hand-intent.js';
import type { HandIntentClassification } from './hand-intent.js';
import { UTILITY_MODEL_V2_1_BT } from './models/utility-v2.1-bt.js';
import type { ShopRevealTableArtifact, ShopRevealTableEntry } from './models/shop-reveal-b2.js';
import { estimatePartialRunScore } from './partial-score-proxy.js';
import type { PartialScoreProxyEstimate } from './partial-score-proxy.js';
import { normalizeCanonicalJokerId } from './shadow22/contract.js';
import {
  canonicalPublicPoolHash,
  createPoolStream,
  samplePackContents,
  sampleShopCardOffers,
  SHADOW22_TARGET_UNLOCK_PROFILE,
} from './shadow22/pool.js';
import type {
  PoolStream,
  SampledPackEntry,
  SampledShopCardOffer,
  Shadow22PoolContext,
  UnlockProfile,
} from './shadow22/pool.js';
import { cloneStateSharingDeck, resolveOpenPackMacroPi0 } from './shadow22/transition.js';
import { isFinalBossShop, ownsCashScalingJoker, projectEconomicHorizonBreakdown, shopAnte } from './shop-fallback.js';
import type { EconomicHorizonBreakdown } from './shop-fallback.js';
import { inferPrimaryHand } from './skip-tag-strategy.js';
import {
  computeSurvivalMix,
  extractStrategicFeatures,
  resolveLiquidityDeltaWeight,
} from './strategic-features.js';
import type { HorizonCashCacheEntry, SimulationSignal } from './strategic-features.js';
import { computeEffectiveHoldThreshold, interpolateRegimeParams, scoreFeatureVectorWithParams } from './utility-policy.js';

const value = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

export const REVEAL_CONTINUATION_REF_VERSION = 'b2-reveal-ref-v1' as const;

export type RevealFallbackReason =
  | 'unknown_deck'
  | 'no_mc'
  | 'table_shadow'
  | 'insufficient_support';

export interface RevealTableLookupHit {
  readonly key: string;
  readonly backoffLevel: 0 | 1 | 2;
  readonly entry: ShopRevealTableEntry;
}

/** Build `y₀`: post-payment deterministic state for a reveal action (`reroll` or `open_pack`),
 * applying ONLY guaranteed safe effects (cash payment, Flash Card +2 Mult on reroll, removing
 * spent pack offer or old card offers — zero hidden cards awarded). */
export function projectRevealBaseState(
  state: GameStateV02,
  candidate: GeneratedShopCandidate,
): GameStateV02 {
  const next = cloneStateSharingDeck(state);
  const moneyBefore = value(next.observed.money) ?? 0;
  const price = candidate.action.price;
  next.observed.money = valueFact(moneyBefore - price);

  if (candidate.action.kind === 'reroll') {
    const shop = value(next.observed.shop);
    if (shop) {
      shop.cardOffers = [];
    }
    const jctx = value(next.observed.jokerContext);
    if (jctx) {
      const curCost = value(jctx.visibleRerollCost) ?? value(jctx.rerollCost) ?? price;
      jctx.visibleRerollCost = valueFact(curCost + 1);
    }
    const jokers = value(next.observed.jokers);
    if (jokers) {
      for (const j of jokers) {
        if (normalizeCanonicalJokerId(j.catalogId) === 'flash' && j.counters.mult?.status === 'known') {
          j.counters.mult = valueFact(j.counters.mult.value + 2);
        }
      }
    }
    return next;
  }

  if (candidate.action.kind === 'open_pack') {
    const shop = value(next.observed.shop);
    if (shop?.packOffers && candidate.action.offerId) {
      shop.packOffers = shop.packOffers.filter(p => p.offerId !== candidate.action.offerId);
    }
    return next;
  }

  return next;
}

/** Canonical action identifier for a reveal action (strictly free of `offerId` / `runId` / raw seed). */
export function canonicalRevealActionTag(
  state: GameStateV02,
  candidate: GeneratedShopCandidate,
): string | null {
  if (candidate.action.kind === 'reroll') {
    const vouchers = value(state.observed.outOfScope)?.vouchers ?? [];
    const shop = value(state.observed.shop);
    const slotCount = Math.max(voucherShopSlots(vouchers), shop?.cardOffers.length ?? 0);
    return `reroll:${slotCount}`;
  }
  if (candidate.action.kind === 'open_pack') {
    const catalogId = candidate.action.metadata.catalogId ?? '';
    const def = BOOSTER_CATALOG.find(p => p.id === catalogId);
    const family = def?.family ?? candidate.action.metadata.packFamily ?? 'unknown';
    const size = def?.size ?? 'normal';
    const choose = def?.choose ?? 1;
    return `pack:${family}:${size}:${choose}`;
  }
  return null;
}

/** Construct the 3 ordered backoff keys `[level0Fine, level1NoAnte, level2NoAnteNoBlind]`
 * strictly from public H1 state features (never drops execution requirements, cash bucket, risk band, or synergies). */
export function buildRevealBucketKeys(
  state: GameStateV02,
  candidate: GeneratedShopCandidate,
  baseWinRate: number,
  options: {
    unlockProfile?: UnlockProfile | undefined;
    handIntent?: HandIntentClassification | undefined;
  } = {},
): readonly [string, string, string] | null {
  const actionTag = canonicalRevealActionTag(state, candidate);
  if (!actionTag) return null;

  const deckId = value(state.observed.deckId) ?? 'blue';
  const stakeId = value(state.observed.stakeId) ?? 'white';
  const unlockProfile = options.unlockProfile ?? SHADOW22_TARGET_UNLOCK_PROFILE;
  const profileTag = `${deckId}:${stakeId}:${unlockProfile}`;

  const ante = shopAnte(state) ?? 1;
  const anteBand = ante <= 3 ? 'A1-3' : ante <= 6 ? 'A4-6' : 'A7-8';
  const nextBlindKind = value(state.observed.nextBlind)?.kind ?? 'small';

  const owned = value(state.observed.jokers) ?? [];
  const slots = value(state.observed.resources.jokerSlots) ?? 5;
  const openSlots = Math.max(0, slots - owned.length);
  const slotsBand = openSlots <= 0 ? '0' : openSlots === 1 ? '1' : '2+';
  const canSell = owned.some(j => !(value(j.stickers)?.includes('eternal'))) ? 1 : 0;

  const jctx = value(state.observed.jokerContext);
  const consumables = value(jctx?.consumables) ?? [];
  const consSlots = value(jctx?.consumableSlots) ?? 2;
  const consRoom = consumables.filter(c => c.edition !== 'negative').length < consSlots ? 1 : 0;

  const moneyBefore = value(state.observed.money) ?? 0;
  const moneyAfter = candidate.action.moneyAfter ?? (moneyBefore - candidate.action.price);
  const moneyBand = moneyAfter < 0
    ? '<0'
    : moneyAfter >= 30
      ? '30+'
      : String(Math.floor(moneyAfter / 5) * 5);

  const pH = Number.isFinite(baseWinRate) ? Math.min(1, Math.max(0, baseWinRate)) : 0;
  const riskBand = pH < 0.40 ? 'low' : pH < 0.65 ? 'mid' : 'high';

  const cashScaler = ownsCashScalingJoker(state) ? 1 : 0;
  const finalBoss = isFinalBossShop(state) ? 1 : 0;

  const ownedCanon = new Set(owned.map(j => normalizeCanonicalJokerId(j.catalogId)));
  const vouchers = value(state.observed.outOfScope)?.vouchers ?? [];

  let synTag: string;
  if (candidate.action.kind === 'reroll') {
    const fl = ownedCanon.has('flash') ? 1 : 0;
    const cr = creditLimit(state) > 0 ? 1 : 0;
    synTag = `fl=${fl},cr=${cr}`;
  } else {
    const rc = ownedCanon.has('red_card') ? 1 : 0;
    const hl = ownedCanon.has('hallucination') && consRoom === 1 ? 1 : 0;
    const family = candidate.action.metadata.packFamily
      ?? BOOSTER_CATALOG.find(p => p.id === candidate.action.metadata.catalogId)?.family
      ?? 'unknown';
    if (family === 'celestial') {
      const intent = options.handIntent ?? classifyHandIntent(state);
      const hasIntent = intent.primary !== null ? 1 : 0;
      const tel = vouchers.includes('v_telescope') ? 1 : 0;
      const con = ownedCanon.has('constellation') ? 1 : 0;
      synTag = `rc=${rc},hl=${hl},in=${hasIntent},tel=${tel},con=${con}`;
    } else if (family === 'standard') {
      const holo = ownedCanon.has('hologram') ? 1 : 0;
      synTag = `rc=${rc},hl=${hl},holo=${holo}`;
    } else {
      synTag = `rc=${rc},hl=${hl}`;
    }
  }

  const core = `sl=${slotsBand}|cs=${canSell}|tr=${consRoom}|m=${moneyBand}|r=${riskBand}|sc=${cashScaler}|fb=${finalBoss}|${synTag}`;
  return [
    `${actionTag}|${profileTag}|${anteBand}|${nextBlindKind}|${core}`,
    `${actionTag}|${profileTag}|*|${nextBlindKind}|${core}`,
    `${actionTag}|${profileTag}|*|*|${core}`,
  ];
}

/** O(1) lookup with strict `minSeeds` (default 30) backoff across levels 0 -> 1 -> 2. */
export function lookupRevealTableEntry(
  table: ShopRevealTableArtifact,
  keys: readonly [string, string, string] | null,
): RevealTableLookupHit | null {
  if (!keys) return null;
  const minSeeds = table.minSeeds;
  for (let level = 0 as 0 | 1 | 2; level < 3; level = (level + 1) as 0 | 1 | 2) {
    const key = keys[level]!;
    const entry = table.entries[key];
    if (entry && entry.seedCount >= minSeeds) {
      return { key, backoffLevel: level, entry };
    }
  }
  return null;
}

/** Zero-alloc dot product of `meanDeltaF` with active regime weights + `meanDeltaJ`. */
export function scoreRevealDelta(
  weights: Readonly<Record<string, number>>,
  meanDeltaF: Readonly<Record<string, number>>,
  meanDeltaJ: number,
): number {
  let total = meanDeltaJ;
  for (const key in meanDeltaF) {
    const val = meanDeltaF[key]!;
    if (val === 0) continue;
    const w = weights[key]
      ?? (key === 'liquidityDeltaNorm'
        ? resolveLiquidityDeltaWeight(weights)
        : key === 'isOffBuildPlanet'
          ? weights.isPureUtilityEarly
          : undefined);
    if (w !== undefined) total += w * val;
  }
  return total;
}

export interface EnumeratedRevealOutcome {
  readonly weight: number;
  readonly rerollOffers?: readonly SampledShopCardOffer[] | undefined;
  readonly packEntries?: readonly SampledPackEntry[] | undefined;
  readonly handCards?: readonly Card[] | undefined;
}

export interface RevealReferenceOptions {
  readonly samples?: number | undefined;
  readonly mcSamples?: 8 | 16 | 32 | 64 | 128 | undefined;
  readonly unlockProfile?: UnlockProfile | undefined;
  readonly model?: UtilityModelArtifact | undefined;
  readonly baseSim?: SimulationSignal | undefined;
  readonly baseProxy?: PartialScoreProxyEstimate | undefined;
  readonly baseHorizonBreakdown?: EconomicHorizonBreakdown | null | undefined;
  readonly handIntent?: HandIntentClassification | undefined;
  readonly streamSalt?: string | undefined;
  /** Optional explicit small finite distribution for exact analytical expectation tests. */
  readonly enumeratedOutcomes?: readonly EnumeratedRevealOutcome[] | undefined;
}

export interface RevealReferenceResult {
  readonly ok: boolean;
  readonly reason?: string | undefined;
  readonly canonicalActionTag: string | null;
  readonly validSamples: number;
  readonly skippedIncomplete: number;
  readonly skippedReasons: readonly string[];
  readonly meanDeltaF: Record<string, number>;
  readonly meanDeltaJ: number;
  readonly baseMargin: number;
  readonly expectedDeltaMargin: number;
  readonly totalMargin: number;
}

function sampledOffersToCurrentShopOffers(sampled: readonly SampledShopCardOffer[]): CurrentShopOffer[] {
  return sampled.map((o, idx) => {
    const label = o.kind === 'joker' ? (ALL_JOKER_FACTS[o.catalogId]?.name ?? o.catalogId) : o.catalogId;
    return {
      offerId: `b2ref-offer-${idx}`,
      kind: o.kind === 'joker' ? 'joker' : 'unsupported',
      catalogId: o.catalogId,
      label,
      price: valueFact(o.price),
      edition: valueFact(o.edition),
      stickers: valueFact([...o.stickers]),
      ...(o.card ? { card: { ...o.card, instanceId: `b2ref-card-${idx}`, extraChips: 0 } } : {}),
    };
  });
}

function samplePublicHandFromDeck(state: GameStateV02, stream: PoolStream): Card[] {
  if (state.observed.deck.status !== 'known' || !('cards' in state.observed.deck.value)) return [];
  const deck = state.observed.deck.value.cards;
  const handSize = Math.min(deck.length, value(state.observed.resources.handSize) ?? 8);
  if (handSize <= 0) return [];
  const pool = [...deck];
  const drawn: Card[] = [];
  for (let i = 0; i < handSize && pool.length > 0; i++) {
    const idx = stream.nextInt(pool.length);
    drawn.push(structuredClone(pool[idx]!));
    pool.splice(idx, 1);
  }
  return drawn;
}

function runFastMcSignal(
  evalState: GameStateV02,
  baseWinRate: number | null,
  samples: 8 | 16 | 32 | 64 | 128,
  legalIntervention?: 'luchador_boss_disable' | undefined,
): SimulationSignal | null {
  const est = estimateFastBlindMc(evalState, {
    samples,
    strictObservedCounters: true,
    shop2B: true,
  });
  if (est.status !== 'estimated') return null;
  const nb = evalState.observed.nextBlind.status === 'known' ? evalState.observed.nextBlind.value : null;
  const blindKind = nb?.kind ?? 'unknown';
  const ante = nb?.ante ?? null;
  const bossName = blindKind === 'boss' && est.bossId && est.bossId !== 'none' ? est.bossId : null;
  return {
    baseWinRate: baseWinRate ?? est.winProb,
    candidateWinRate: est.winProb,
    candidateSpareHandRate: est.spareHandRate,
    scenario: { blindKind, ante, bossName, targetChips: est.target },
    samples: est.samples,
    winCount: est.winCount,
    relativeDeficit: est.meanRelativeDeficit,
    quantiles: { p10: est.p10Score, p50: est.medianScore, p90: est.p90Score },
    handsPerRound: est.handsPerRound,
    ...(legalIntervention ? { legalIntervention } : {}),
    provenance: 'simulated',
  };
}

/** Exact offline reference continuation evaluator for PR B2.5 (`BLOQUE2_PLAN.md` §4 B2.5):
 * evaluates `y₀` (post-payment safe effects) and `N` independent public H1 rollouts (default 64,
 * or an exact finite distribution when `enumeratedOutcomes` is provided), computing
 * `ΔF_j = F(s -> y_j) - F₀` and `ΔJ_j = J(s -> y_j) - J₀` under the unified B2.5 unit. */
export function evaluateRevealContinuationReference(
  state: GameStateV02,
  revealCandidate: GeneratedShopCandidate,
  options: RevealReferenceOptions = {},
): RevealReferenceResult {
  const actionTag = canonicalRevealActionTag(state, revealCandidate);
  const fail = (reason: string): RevealReferenceResult => ({
    ok: false,
    reason,
    canonicalActionTag: actionTag,
    validSamples: 0,
    skippedIncomplete: 0,
    skippedReasons: [reason],
    meanDeltaF: {},
    meanDeltaJ: 0,
    baseMargin: 0,
    expectedDeltaMargin: 0,
    totalMargin: 0,
  });

  if (state.phase !== 'shop' || !actionTag) return fail('not_a_supported_reveal');
  if (state.observed.deck.status !== 'known') return fail('unknown_deck');

  const model = options.model ?? UTILITY_MODEL_V2_1_BT;
  const unlockProfile = options.unlockProfile ?? SHADOW22_TARGET_UNLOCK_PROFILE;
  const mcSamples = options.mcSamples ?? FAST_BLIND_MC_DEFAULT_SAMPLES;
  const samples = options.samples ?? 64;
  const proxyOpts = { calibrated: true, strictObservedCounters: true, shop2B: true, nextBlindScenario: true };

  const baseProxy = options.baseProxy ?? estimatePartialRunScore(state, proxyOpts);
  const moneyBefore = value(state.observed.money) ?? 0;
  const baseHorizonBreakdown = options.baseHorizonBreakdown !== undefined
    ? options.baseHorizonBreakdown
    : projectEconomicHorizonBreakdown(state, moneyBefore, 3, false);
  const baseHorizonCash = baseHorizonBreakdown ? baseHorizonBreakdown.total : null;
  const bossDist = computeBossDistance(state);
  const baseAlreadyCanSellLuchador = canSellLuchador(state);
  const sharedHandIntent = options.handIntent ?? (() => {
    const baseIntent = classifyHandIntent(state);
    return (baseIntent.backed.length === 0 || baseIntent.status === 'tie')
      ? classifyHandIntent(state, { deckPrimary: inferPrimaryHand(state) })
      : baseIntent;
  })();

  const baseBossState = bossScenario(state, false);
  const bindingBoss = bossDist.distance !== null
    && bossDist.distance > 0
    && baseBossState !== undefined
    && baseProxy.logScoreToBoss < baseProxy.logScoreToNextBlind;
  const holdEvalState = bindingBoss && baseBossState ? baseBossState : state;
  const holdSim = options.baseSim ?? runFastMcSignal(holdEvalState, null, mcSamples);
  if (!holdSim || holdSim.provenance !== 'simulated') return fail('base_mc_unavailable');

  const survivalMix = computeSurvivalMix(state, baseProxy, holdSim.baseWinRate, true);
  const effParams = interpolateRegimeParams(model, survivalMix);
  const horizonCashCache = new WeakMap<GameStateV02, HorizonCashCacheEntry>();

  const holdCand: GeneratedShopCandidate = {
    action: {
      actionId: 'hold',
      kind: 'hold',
      revealsHiddenInfo: false,
      price: 0,
      moneyAfter: moneyBefore,
      interestLost: 0,
      legalBasis: 'h2_projected',
      steps: ['Siguiente ronda'],
      metadata: {},
    },
    projectedState: state,
  };

  const holdSimMap = new Map<string, SimulationSignal>([['hold', holdSim]]);
  const sharedFeatOpts = {
    baseProxy,
    baseHorizonCash,
    baseHorizonBreakdown,
    horizonCashCache,
    handIntent: sharedHandIntent,
    calibrated: true,
    mcRegime: true,
    strictObservedCounters: true,
    shop2B: true,
    nextBlindScenario: true,
    continuousDeficit: true,
    swapOpportunityCost: true,
    cashOnce: true,
    revealZeroBase: true,
    bossDistance: bossDist,
  };

  const fHold = extractStrategicFeatures(state, holdCand, { ...sharedFeatOpts, simByActionId: holdSimMap });
  const scoreHold = scoreFeatureVectorWithParams(fHold, effParams, false);

  // Build y₀ (post-payment deterministic state with safe effects only) and F₀, J₀.
  const y0 = projectRevealBaseState(state, revealCandidate);
  const hasFlashMultBump = revealCandidate.action.kind === 'reroll'
    && (value(state.observed.jokers) ?? []).some(j => normalizeCanonicalJokerId(j.catalogId) === 'flash' && j.counters.mult?.status === 'known');
  const y0Sim = hasFlashMultBump
    ? (runFastMcSignal(y0, holdSim.baseWinRate, mcSamples) ?? { ...holdSim, provenance: 'inherited' as const })
    : { ...holdSim, provenance: 'inherited' as const };
  const y0Cand: GeneratedShopCandidate = {
    ...revealCandidate,
    projectedState: y0,
    action: {
      ...revealCandidate.action,
      moneyAfter: value(y0.observed.money) ?? (moneyBefore - revealCandidate.action.price),
    },
  };
  const y0SimMap = new Map<string, SimulationSignal>([
    ['hold', holdSim],
    [y0Cand.action.actionId, y0Sim],
  ]);
  const f0 = extractStrategicFeatures(state, y0Cand, { ...sharedFeatOpts, simByActionId: y0SimMap });
  const j0 = 0;
  const baseMargin = scoreFeatureVectorWithParams(f0, effParams, false) + j0 - scoreHold;

  const poolCtx: Shadow22PoolContext = {
    policyVersion: options.streamSalt
      ? `${REVEAL_CONTINUATION_REF_VERSION}:${options.streamSalt}`
      : REVEAL_CONTINUATION_REF_VERSION,
    unlockProfile,
  };
  const publicHash = canonicalPublicPoolHash(state, poolCtx);
  const hygieneFromS = shopDeckHygiene(state);

  const deltaFSum: Record<string, number> = {};
  let deltaJSum = 0;
  let totalWeight = 0;
  let validSamples = 0;
  let skippedIncomplete = 0;
  const skippedReasons: string[] = [];

  const packDef = revealCandidate.action.kind === 'open_pack'
    ? BOOSTER_CATALOG.find(p => p.id === revealCandidate.action.metadata.catalogId)
    : undefined;
  if (revealCandidate.action.kind === 'open_pack' && !packDef) {
    return fail(`unknown_pack:${revealCandidate.action.metadata.catalogId ?? ''}`);
  }

  const totalIters = options.enumeratedOutcomes ? options.enumeratedOutcomes.length : samples;
  for (let idx = 0; idx < totalIters; idx++) {
    const enumItem = options.enumeratedOutcomes?.[idx];
    const weight = enumItem ? enumItem.weight : 1;
    if (!(weight > 0)) continue;

    const stream = createPoolStream(poolCtx.policyVersion!, publicHash, actionTag, idx);

    if (revealCandidate.action.kind === 'reroll') {
      const sampledOffers = enumItem?.rerollOffers
        ?? sampleShopCardOffers(state, poolCtx, { stream, excludeVisibleOffers: true });
      const y0WithOffers = cloneStateSharingDeck(y0);
      const y0Shop = value(y0WithOffers.observed.shop);
      if (!y0Shop) {
        skippedIncomplete++;
        skippedReasons.push('missing_shop_on_y0');
        continue;
      }
      y0Shop.cardOffers = sampledOffersToCurrentShopOffers(sampledOffers);
      // Generate legal non-reveal deterministic follow-ups on y0_with_offers (no nested reroll/pack/voucher).
      const postRaw = generateShopCandidates(y0WithOffers);
      const postHygiene = shopDeckHygiene(y0WithOffers);
      const postDet = postRaw.filter(c => {
        if (c.action.kind === 'hold') return true;
        if (c.action.revealsHiddenInfo) return false;
        if (c.action.kind === 'buy_voucher') return false;
        return postHygiene.permits(c);
      });

      const y0Proxy = estimatePartialRunScore(y0WithOffers, proxyOpts);
      const y0Money = value(y0WithOffers.observed.money) ?? 0;
      const y0HorizonBreakdown = projectEconomicHorizonBreakdown(y0WithOffers, y0Money, 3, false);
      const y0HorizonCash = y0HorizonBreakdown ? y0HorizonBreakdown.total : null;
      const y0HoldSim = y0Sim.provenance === 'simulated' ? y0Sim : holdSim;
      const y0Pass1SimMap = new Map<string, SimulationSignal>([['hold', y0HoldSim]]);

      // Score deterministic follow-ups relative to holding after payment (y₀), using frozen B2 prior.
      const y0BossDist = computeBossDistance(y0WithOffers);
      const y0BaseCanSellLuchador = canSellLuchador(y0WithOffers);
      const y0HoldCand = postDet.find(c => c.action.kind === 'hold')!;
      const y0FeatBase = {
        baseProxy: y0Proxy,
        baseHorizonCash: y0HorizonCash,
        baseHorizonBreakdown: y0HorizonBreakdown,
        handIntent: sharedHandIntent,
        calibrated: true,
        mcRegime: true,
        strictObservedCounters: true,
        shop2B: true,
        nextBlindScenario: true,
        continuousDeficit: true,
        swapOpportunityCost: true,
        cashOnce: true,
        revealZeroBase: true,
        bossDistance: y0BossDist,
      };
      const y0HoldFeat = extractStrategicFeatures(y0WithOffers, y0HoldCand, { ...y0FeatBase, simByActionId: y0Pass1SimMap });
      const y0HoldScore = scoreFeatureVectorWithParams(y0HoldFeat, effParams, false);

      // Pass-1 rank non-hold candidates to pick top-4 for paired Fast-MC (exact production K=4).
      const nonHoldPass1 = postDet
        .filter(c => c.action.kind !== 'hold')
        .map(c => {
          const feat = extractStrategicFeatures(y0WithOffers, c, { ...y0FeatBase, simByActionId: y0Pass1SimMap });
          const sc = scoreFeatureVectorWithParams(feat, effParams, false) - postHygiene.penalty(c);
          return { cand: c, pass1Score: sc };
        })
        .sort((a, b) => (b.pass1Score - a.pass1Score) || (a.cand.action.price - b.cand.action.price));

      const topForMc = nonHoldPass1.slice(0, 4);
      const y0Pass2SimMap = new Map<string, SimulationSignal>([['hold', y0HoldSim]]);
      for (const item of nonHoldPass1) {
        y0Pass2SimMap.set(item.cand.action.actionId, { ...y0HoldSim, provenance: 'inherited' });
      }
      for (const item of topForMc) {
        let evalTarget = bindingBoss ? (bossScenario(item.cand.projectedState, false) ?? item.cand.projectedState) : item.cand.projectedState;
        let intervention: 'luchador_boss_disable' | undefined;
        if (y0BossDist.distance === 0 && item.cand.boughtJokerCatalogId === 'luchador' && !y0BaseCanSellLuchador) {
          const disabled = bossScenario(item.cand.projectedState, true, true);
          if (disabled) {
            evalTarget = disabled;
            intervention = 'luchador_boss_disable';
          }
        }
        const sig = runFastMcSignal(evalTarget, y0HoldSim.candidateWinRate, mcSamples, intervention);
        if (sig) y0Pass2SimMap.set(item.cand.action.actionId, sig);
      }

      let bestFollow: { cand: GeneratedShopCandidate; marginOverY0: number; price: number; luchadorBonus: number; hygCost: number } | null = null;
      for (const item of nonHoldPass1) {
        const c = item.cand;
        const cSim = y0Pass2SimMap.get(c.action.actionId);
        const mcSimLuch = Boolean(
          y0BossDist.distance === 0 && cSim?.provenance === 'simulated' && cSim.legalIntervention === 'luchador_boss_disable',
        );
        let luchGain: number | undefined;
        if (!mcSimLuch && c.boughtJokerCatalogId === 'luchador' && y0Proxy.logScoreToBoss < 0 && !y0BaseCanSellLuchador && y0BossDist.hasSameAnteBoss) {
          const disabled = bossScenario(c.projectedState, true, true);
          if (disabled) {
            const rescued = estimatePartialRunScore(disabled, proxyOpts);
            const conf = (m: number) => 1 / (1 + Math.exp(-6 * m));
            const afterP = estimatePartialRunScore(c.projectedState, proxyOpts);
            luchGain = Math.max(0, conf(rescued.logScoreToNextBlind) - conf(afterP.logScoreToBoss));
          }
        }
        const feat = extractStrategicFeatures(y0WithOffers, c, {
          ...y0FeatBase,
          luchadorGain: luchGain,
          simByActionId: y0Pass2SimMap,
        });
        const luchBonus = luchGain === undefined || mcSimLuch ? 0 : 5 * y0BossDist.bossDiscount * luchGain;
        const hygCost = postHygiene.penalty(c);
        const marginOverY0 = scoreFeatureVectorWithParams(feat, effParams, false) + luchBonus - hygCost - y0HoldScore;
        if (
          !bestFollow
          || marginOverY0 > bestFollow.marginOverY0
          || (marginOverY0 === bestFollow.marginOverY0 && c.action.price < bestFollow.price)
        ) {
          bestFollow = { cand: c, marginOverY0, price: c.action.price, luchadorBonus: luchBonus, hygCost };
        }
      }

      const followThreshold = computeEffectiveHoldThreshold({
        baseThreshold: effParams.holdThreshold,
        holdActionWeight: effParams.weights.isHoldAction ?? 0,
        isFinalBoss: isFinalBossShop(y0WithOffers),
        ownsCashScaler: ownsCashScalingJoker(y0WithOffers),
        effHoldWinRate: y0HoldSim.candidateWinRate,
        bestNonHold: bestFollow
          ? { candidate: bestFollow.cand, features: f0, score: 0, marginOverHold: bestFollow.marginOverY0, topContributions: [] }
          : undefined,
        shop2B: true,
      });
      if (!bestFollow || bestFollow.marginOverY0 < followThreshold) {
        // Legal outcome: nothing after reroll beats holdThreshold -> y_j = y_0 -> ΔF_j = 0, ΔJ_j = 0.
        totalWeight += weight;
        validSamples++;
        continue;
      }

      // Compute F(s -> y_j) from ORIGINAL state `s` to final state `y_j` (cash & price represented ONCE!).
      const followCand = bestFollow.cand;
      const yFinal = followCand.projectedState;
      const finalMoney = value(yFinal.observed.money) ?? followCand.action.moneyAfter ?? y0Money;
      const totalNetPrice = Math.max(0, moneyBefore - finalMoney);
      const compositeCand: GeneratedShopCandidate = {
        ...followCand,
        action: {
          ...followCand.action,
          actionId: `b2ref-final:${idx}`,
          price: totalNetPrice,
          moneyAfter: finalMoney,
        },
        projectedState: yFinal,
      };
      const followSimFromY0 = y0Pass2SimMap.get(followCand.action.actionId);
      const finalSim: SimulationSignal = followSimFromY0?.provenance === 'simulated'
        ? { ...followSimFromY0, baseWinRate: holdSim.baseWinRate }
        : (runFastMcSignal(yFinal, holdSim.baseWinRate, mcSamples) ?? { ...holdSim, provenance: 'inherited' });
      const finalSimMap = new Map<string, SimulationSignal>([
        ['hold', holdSim],
        [compositeCand.action.actionId, finalSim],
      ]);

      const mcSimLuchFinal = Boolean(
        bossDist.distance === 0 && finalSim.provenance === 'simulated' && finalSim.legalIntervention === 'luchador_boss_disable',
      );
      let finalLuchGain: number | undefined;
      if (!mcSimLuchFinal && followCand.boughtJokerCatalogId === 'luchador' && baseProxy.logScoreToBoss < 0 && !baseAlreadyCanSellLuchador && bossDist.hasSameAnteBoss) {
        const disabled = bossScenario(yFinal, true, true);
        if (disabled) {
          const rescued = estimatePartialRunScore(disabled, proxyOpts);
          const conf = (m: number) => 1 / (1 + Math.exp(-6 * m));
          const afterP = estimatePartialRunScore(yFinal, proxyOpts);
          finalLuchGain = Math.max(0, conf(rescued.logScoreToNextBlind) - conf(afterP.logScoreToBoss));
        }
      }
      const fFinal = extractStrategicFeatures(state, compositeCand, {
        ...sharedFeatOpts,
        luchadorGain: finalLuchGain,
        simByActionId: finalSimMap,
      });
      const finalLuchBonus = finalLuchGain === undefined || mcSimLuchFinal ? 0 : 5 * bossDist.bossDiscount * finalLuchGain;
      const jFinal = finalLuchBonus - hygieneFromS.penalty(compositeCand);

      for (const key in fFinal.values) {
        const diff = (fFinal.values[key] ?? 0) - (f0.values[key] ?? 0);
        if (diff !== 0) deltaFSum[key] = (deltaFSum[key] ?? 0) + weight * diff;
      }
      for (const key in f0.values) {
        if (!(key in fFinal.values)) {
          const diff = -(f0.values[key] ?? 0);
          if (diff !== 0) deltaFSum[key] = (deltaFSum[key] ?? 0) + weight * diff;
        }
      }
      deltaJSum += weight * (jFinal - j0);
      totalWeight += weight;
      validSamples++;
      continue;
    }

    // open_pack rollout
    const entries = enumItem?.packEntries
      ?? samplePackContents(state, packDef!.id, poolCtx, { stream });
    const handCards = enumItem?.handCards
      ?? ((packDef!.family === 'arcana' || packDef!.family === 'spectral') ? samplePublicHandFromDeck(state, stream) : []);
    let packRes: ReturnType<typeof resolveOpenPackMacroPi0>;
    try {
      packRes = resolveOpenPackMacroPi0(state, {
        offerId: revealCandidate.action.offerId ?? 'pack',
        choose: packDef!.choose,
        entries,
        handCards,
        stream,
        unlockProfile,
        skipSchemaValidation: true,
      });
    } catch (err) {
      skippedIncomplete++;
      const code = typeof err === 'object' && err !== null && 'detail' in err
        ? String((err as { detail?: { code?: string } }).detail?.code ?? 'pack_macro_error')
        : 'pack_macro_error';
      skippedReasons.push(code);
      continue;
    }
    if (!packRes.ok || !packRes.state) {
      skippedIncomplete++;
      skippedReasons.push(packRes.errors[0]?.code ?? 'pack_macro_unsupported');
      continue;
    }

    const yFinal = packRes.state;
    const finalMoney = value(yFinal.observed.money) ?? (moneyBefore - revealCandidate.action.price);
    const pickedJokerEntry = packRes.picks
      .map(p => (p.action === 'pick' && p.entryIndex !== undefined ? entries[p.entryIndex] : undefined))
      .find(e => e?.kind === 'joker');
    const compositeCand: GeneratedShopCandidate = {
      action: {
        actionId: `b2ref-pack:${idx}`,
        kind: pickedJokerEntry ? 'buy_joker' : 'buy_consumable',
        revealsHiddenInfo: false,
        price: Math.max(0, moneyBefore - finalMoney),
        moneyAfter: finalMoney,
        interestLost: 0,
        legalBasis: 'h2_observed_partial',
        steps: ['Sobre resuelto'],
        metadata: {},
      },
      projectedState: yFinal,
      ...(pickedJokerEntry ? {
        boughtJokerCatalogId: normalizeCanonicalJokerId(pickedJokerEntry.catalogId),
        boughtJokerEdition: pickedJokerEntry.edition ?? 'base',
        boughtJokerStickers: pickedJokerEntry.stickers ?? [],
      } : {}),
    };

    let evalTarget = bindingBoss ? (bossScenario(yFinal, false) ?? yFinal) : yFinal;
    let intervention: 'luchador_boss_disable' | undefined;
    if (bossDist.distance === 0 && compositeCand.boughtJokerCatalogId === 'luchador' && !baseAlreadyCanSellLuchador) {
      const disabled = bossScenario(yFinal, true, true);
      if (disabled) {
        evalTarget = disabled;
        intervention = 'luchador_boss_disable';
      }
    }
    const finalSim = runFastMcSignal(evalTarget, holdSim.baseWinRate, mcSamples, intervention)
      ?? { ...holdSim, provenance: 'inherited' as const };
    const finalSimMap = new Map<string, SimulationSignal>([
      ['hold', holdSim],
      [compositeCand.action.actionId, finalSim],
    ]);

    const fFinal = extractStrategicFeatures(state, compositeCand, {
      ...sharedFeatOpts,
      simByActionId: finalSimMap,
    });
    const jFinal = -hygieneFromS.penalty(compositeCand);

    for (const key in fFinal.values) {
      const diff = (fFinal.values[key] ?? 0) - (f0.values[key] ?? 0);
      if (diff !== 0) deltaFSum[key] = (deltaFSum[key] ?? 0) + weight * diff;
    }
    for (const key in f0.values) {
      if (!(key in fFinal.values)) {
        const diff = -(f0.values[key] ?? 0);
        if (diff !== 0) deltaFSum[key] = (deltaFSum[key] ?? 0) + weight * diff;
      }
    }
    deltaJSum += weight * (jFinal - j0);
    totalWeight += weight;
    validSamples++;
  }

  if (validSamples === 0 || totalWeight <= 0) {
    return fail('no_valid_rollout_samples');
  }

  const meanDeltaF: Record<string, number> = {};
  for (const key in deltaFSum) {
    const avg = deltaFSum[key]! / totalWeight;
    if (Math.abs(avg) >= 1e-7) meanDeltaF[key] = Number(avg.toFixed(6));
  }
  const meanDeltaJ = Number((deltaJSum / totalWeight).toFixed(6));
  const expectedDeltaMargin = scoreRevealDelta(effParams.weights, meanDeltaF, meanDeltaJ);
  const totalMargin = baseMargin + expectedDeltaMargin;

  return {
    ok: true,
    canonicalActionTag: actionTag,
    validSamples,
    skippedIncomplete,
    skippedReasons,
    meanDeltaF,
    meanDeltaJ,
    baseMargin: Number(baseMargin.toFixed(6)),
    expectedDeltaMargin: Number(expectedDeltaMargin.toFixed(6)),
    totalMargin: Number(totalMargin.toFixed(6)),
  };
}
