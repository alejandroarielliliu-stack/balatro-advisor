/** Shadow 2.2 multi-round Balatro 1.0.1o simulator (BLUE / WHITE, strict H1, CRN-isolated).
 *
 * Reuses directly:
 * - `src/rules/*` (`beginRound`, `applyRoundEvent`, `finishRound`, `applyShopAction`,
 *   `applyVoucherPurchase`, `applyShopPlayingCard`, `reroll-quote`, `generation-jokers`, `shop-pricing`)
 * - `src/advisor/shadow22/pool.ts` (`unlockProfile: 'initially_unlocked'` for BalatroBot parity)
 * - `audit/live-policy/` (`P1-2A.1` round-engine via `chooseHandWithExternalTiming`, `round-belief.mjs`,
 *   `joker_order.mjs`, `consumables.mjs`, `verdant_leaf.mjs`, `sweep.mjs` pack/shop mappers, `adaptLiveState`)
 * - In-process Advisor (`utility-2.1-mc` + `A2`, zero Worker IPC overhead). */
import { ALL_JOKER_FACTS } from '../../../dist/src/catalog/all-joker-facts.js';
import { BOOSTER_CATALOG } from '../../../dist/src/catalog/booster-catalog.js';
import { blindRequirement, handCapacityForBoss, implementedBossEffects } from '../../../dist/src/catalog/blinds.js';
import { CONSUMABLE_KINDS } from '../../../dist/src/catalog/generation-jokers.js';
import { HAND_BASES, standardDeck } from '../../../dist/src/catalog/initial.js';
import { initialCounters } from '../../../dist/src/catalog/joker-counters.js';
import { jokerResourceDelta } from '../../../dist/src/catalog/joker-resources.js';
import { voucherConsumableSlots, voucherResources, voucherShopSlots } from '../../../dist/src/catalog/vouchers.js';
import { createNewRun } from '../../../dist/src/run/start.js';
import { beginRound, applyRoundEvent, finishRound } from '../../../dist/src/rules/round.js';
import { applyShopAction, freshJokerInstance } from '../../../dist/src/rules/shop.js';
import { applyVoucherPurchase } from '../../../dist/src/rules/voucher-shop.js';
import { applyShopPlayingCard } from '../../../dist/src/rules/shop-playing-card.js';
import { generationCardsAdded, generationEvent, generationShopInventoryChanged } from '../../../dist/src/rules/generation-jokers.js';
import { historyResourceDelta } from '../../../dist/src/rules/history-jokers.js';
import { initializeShopRerolls, observedRerollQuote, rerollContextAfterObservation } from '../../../dist/src/rules/reroll-quote.js';
import { quoteShopPrice, repriceShopOffers } from '../../../dist/src/rules/shop-pricing.js';
import { creditLimit } from '../../../dist/src/rules/economic-jokers.js';
import { PLANET_HANDS } from '../../../dist/src/rules/planet.js';
import { assessShopWithSelectiveSim, FAST_MC_SELECTIVE_BUDGET_MS, FAST_MC_SELECTIVE_MAX_CANDIDATES, FAST_MC_SELECTIVE_SAMPLES } from '../../../dist/src/advisor/selective-sim.js';
import { UTILITY_MODEL_V2_1_BT } from '../../../dist/src/advisor/models/utility-v2.1-bt.js';
import { guideBlindChoice } from '../../../dist/src/advisor/blind-guidance.js';
import { estimateBlindSurvival } from '../../../dist/src/advisor/next-blind-survival.js';
import { ACTIVE_SHOP_POLICY_VERSION } from '../../../dist/src/advisor/run-diagnosis.js';
import { buildStructuredShopPlan } from '../../../dist/src/advisor/shadow22/actions.js';
import { normalizeCanonicalJokerId, resolvePhaseAConfig } from '../../../dist/src/advisor/shadow22/contract.js';
import { exitShop } from '../../../dist/src/advisor/shadow22/transition.js';
import {
  buildEligibleJokerPool,
  eligibleBossesForAnte,
  normalizeCanonicalConsumableId,
  sampleNextVoucher,
  samplePackContents,
  sampleShopCardOffers,
  sampleShopPacks,
  sampleUpcomingBoss,
} from '../../../dist/src/advisor/shadow22/pool.js';
import { adaptLiveState } from '../../live-policy/advice.mjs';
import { observedMouthLock } from '../../live-policy/choose_hand.mjs';
import { planInRoundScoringConsumable, planSafeConsumableUse } from '../../live-policy/consumables.mjs';
import { syncDeckFromBetweenRoundMultiset } from '../../live-policy/deck-tracker.mjs';
import { planJokerOrder, planPreBlindJokerOrder } from '../../live-policy/joker_order.mjs';
import { chooseHandWithExternalTiming } from '../../live-policy/round-adapter.mjs';
import { createRoundBeliefTracker } from '../../live-policy/round-belief.mjs';
import { advanceTracker, initialTracker } from '../../live-policy/session.mjs';
import {
  consultSweepShop,
  executeStructuredSwap,
  mapAdvisorShopAction,
  pickDeterministicPack,
} from '../../live-policy/sweep.mjs';
import { planVerdantLeafSell } from '../../live-policy/verdant_leaf.mjs';
import { CRN_DOMAINS, CRN_SCOPES, createCrnStream, crnDrawWithoutReplacement, crnShuffle } from './crn.mjs';
import {
  adoptObservedRotatingTargets,
  applySimConsumableUse,
  applySimSkipTag,
  buildEndRoundRotatingChoices,
  ensureKnownRotatingCounters,
  getOfferRotatingCounters,
  runWithCrnChoices,
  sampleAnteSkipTags,
} from './sim-effects.mjs';
import {
  buildVisibleFromWorld,
  HAND_ORDER,
  hydrateStateFromSnapshot,
  knownFact,
  presetFact,
} from './sim-visible.mjs';

const BLIND_KINDS = ['small', 'big', 'boss'];
const STANDARD_HANDS = HAND_ORDER.slice(0, 9);
const TELESCOPE_HAND_TIE_ORDER = [
  'flush_five', 'flush_house', 'five_kind', 'straight_flush', 'four_kind',
  'full_house', 'flush', 'straight', 'three_kind', 'two_pair', 'pair', 'high_card',
];
const INSTANT_TAROTS = new Set([
  'c_high_priestess', 'c_emperor', 'c_hermit',
  'c_wheel_of_fortune', 'c_temperance', 'c_judgement',
]);

const factVal = f => (f?.status === 'known' ? f.value : undefined);

function sourceChoice(offerId) {
  const m = /^api-(card|voucher|pack|joker|consumable)-(\d+)$/.exec(offerId ?? '');
  return m ? { offerId, area: m[1], id: Number(m[2]) } : {};
}

function mapStructuredShopAction(state, shop, structuredPlan) {
  if (structuredPlan) {
    if (structuredPlan.actionKind === 'hold') return { kind: 'hold', method: 'next_round', plan: structuredPlan };
    if (structuredPlan.actionKind === 'reroll') return { kind: 'reroll', method: 'reroll', plan: structuredPlan };
    if (structuredPlan.actionKind === 'swap_joker' && structuredPlan.sellInstanceId && structuredPlan.offerId) {
      return {
        kind: 'swap_joker',
        method: 'swap',
        sell: { ...sourceChoice(structuredPlan.sellInstanceId), ...(structuredPlan.soldCatalogId ? { catalogId: structuredPlan.soldCatalogId } : {}) },
        buy: { ...sourceChoice(structuredPlan.offerId), ...(structuredPlan.boughtCatalogId ? { catalogId: structuredPlan.boughtCatalogId } : {}) },
        plan: structuredPlan,
      };
    }
    if (structuredPlan.actionKind === 'sell_joker' && structuredPlan.sellInstanceId) {
      return { kind: 'sell_joker', method: 'sell', ...sourceChoice(structuredPlan.sellInstanceId), plan: structuredPlan };
    }
    if (structuredPlan.actionKind === 'open_pack' && structuredPlan.offerId) {
      return { kind: 'pack', method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
    }
    if ((structuredPlan.actionKind === 'buy_use_planet' || structuredPlan.actionKind === 'buy_use_tarot') && structuredPlan.offerId) {
      return { kind: 'buy_use', method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
    }
    if (['buy_joker', 'buy_voucher', 'buy_playing_card', 'buy_consumable'].includes(structuredPlan.actionKind) && structuredPlan.offerId) {
      return { kind: structuredPlan.actionKind, method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
    }
  }
  if (!shop) return { kind: 'unavailable', method: null };
  if (shop.kind === 'hold') return { kind: 'hold', method: 'next_round' };
  if (shop.kind === 'reroll') return { kind: 'reroll', method: 'reroll' };
  if (shop.kind === 'pack') return { kind: 'pack', method: 'buy', ...sourceChoice(shop.offerId) };
  if (shop.kind === 'buy') return { kind: `buy_${shop.offerKind}`, method: 'buy', ...sourceChoice(shop.offerId) };
  if (shop.visiblePurchase) {
    const { offerId, kind } = shop.visiblePurchase;
    const first = String(shop.title ?? '').split(' → ')[0];
    return { kind: first.startsWith('Compra y usa ') ? 'buy_use' : `buy_${kind}`, method: 'buy', ...sourceChoice(offerId) };
  }
  return { kind: 'unmapped_plan', method: null };
}

/** Zero-IPC in-process Advisor matching `audit/live-policy/advice.mjs` (`utility-2.1-mc` + `A2`). */
export function createInProcessAdvisor(options = {}) {
  const phaseA = resolvePhaseAConfig(options.phaseA ?? 'A2');
  const strictObservedCounters = phaseA.recoverCounters;
  const shopCal2B = Boolean(phaseA.shopCal2B);
  const watchdogMs = options.watchdogMs ?? 15_000;

  return {
    phaseA,
    async consult(visible, tracker) {
      let projection;
      try {
        projection = adaptLiveState(visible, tracker, { phaseA });
      } catch (err) {
        return { status: 'unavailable', error: String(err), action: null };
      }
      const { state } = projection;
      const started = performance.now();
      try {
        if (state.phase === 'shop') {
          const shadow = assessShopWithSelectiveSim(state, {
            model: UTILITY_MODEL_V2_1_BT,
            calibrated: true,
            mcRegime: true,
            ...(strictObservedCounters ? { strictObservedCounters: true } : {}),
            ...(shopCal2B ? { shopCal2B: true } : {}),
            selectiveSim: {
              engine: 'fast-mc',
              samples: FAST_MC_SELECTIVE_SAMPLES,
              maxCandidates: FAST_MC_SELECTIVE_MAX_CANDIDATES,
              uncertaintyThreshold: 0,
              budgetMs: FAST_MC_SELECTIVE_BUDGET_MS,
              ...(strictObservedCounters ? { strictObservedCounters: true } : {}),
            },
          });
          const chosenAction = shadow.selectedAction;
          const chosenEntry = shadow.ranked.find(r => r.candidate.action.actionId === chosenAction.actionId) ?? null;
          const structuredPlan = phaseA.structuredSwaps && chosenAction
            ? buildStructuredShopPlan(chosenAction, {
                soldCatalogId: chosenEntry?.candidate?.soldJokerCatalogId,
                boughtCatalogId: chosenEntry?.candidate?.boughtJokerCatalogId,
              })
            : null;
          return {
            status: 'ready',
            policy: ACTIVE_SHOP_POLICY_VERSION,
            phaseA,
            elapsedMs: Math.round((performance.now() - started) * 10) / 10,
            action: mapStructuredShopAction(state, shadow.shop, structuredPlan),
            advice: {
              shop: shadow.shop,
              structuredPlan,
              shadow: {
                regime: shadow.regime,
                uncertainty: shadow.uncertainty,
                selectedActionKind: chosenAction?.kind ?? null,
                baseWinRate: shadow.selectiveSim.baseWinRate,
              },
            },
          };
        }

        if (state.phase === 'blind_select') {
          const response = guideBlindChoice(state, {}, (projected, context) => {
            const t0 = performance.now();
            const est = context === 'boss'
              ? estimateBlindSurvival(projected, { sampling: 'adaptive' })
              : estimateBlindSurvival(projected);
            return performance.now() - t0 < watchdogMs
              ? est
              : { status: 'unavailable', reason: 'Plazo excedido.' };
          });
          if (!response.ok) {
            return { status: 'unavailable', errors: response.errors, action: null };
          }
          const rec = response.value.recommendation;
          return {
            status: 'ready',
            policy: response.value.policyVersion,
            phaseA,
            elapsedMs: Math.round((performance.now() - started) * 10) / 10,
            action: {
              kind: rec.preferred ?? rec.status,
              method: rec.preferred === 'play' ? 'select' : rec.preferred,
            },
            advice: response.value,
          };
        }

        return { status: 'not_applicable', action: null };
      } catch (err) {
        return { status: 'unavailable', error: String(err), action: null };
      }
    },
    async close() {},
  };
}

/** Authoritative multi-round simulation state with isolated CRN streams per `(worldKey, ante, round, domain)`. */
export class SimWorld {
  constructor({
    worldKey = 'w0',
    rngScope = CRN_SCOPES.TEACHER_CRN,
    unlockProfile = 'initially_unlocked',
    state,
    ante = 1,
    roundNum = 0,
    currentBlindKind = 'small',
    phase = 'BLIND_SELECT',
    currentAnteBossId = null,
    anteTags = null,
    seenBossIds = [],
    apiIdByInstance = new Map(),
    nextApiId = 1,
  }) {
    this.worldKey = String(worldKey);
    this.rngScope = String(rngScope || CRN_SCOPES.TEACHER_CRN);
    this.unlockProfile = unlockProfile;
    this.state = state;
    this.ante = ante;
    this.roundNum = roundNum;
    this.currentBlindKind = currentBlindKind;
    this.phase = phase;
    this.won = false;
    this.lost = false;
    this.shopIndexInRun = 0;
    this.seenBossIds = [...seenBossIds];
    this.skippedKindsThisAnte = new Set();
    this.playedCardIdsThisAnte = new Set();
    this.roundRotatingTargets = {};
    this.currentAnteVoucherOffer = null; // Persists across Small & Big shops of the same Ante
    this.currentAnteVoucherRedeemed = false; // Exact Balatro 1.0.1o rule: max 1 natural Ante voucher per Ante
    this.rerollCountInShop = 0;
    this.packOpenCountInRun = 0;
    this.effectStepCounter = 0;
    this.bossRerollCountInAnte = 0;
    this.ectoplasmPenalty = 0;
    this.totalHandsPlayed = 0;
    this.totalUnusedDiscards = 0;
    this.oxTargetHand = null;
    this.activeRound = null;
    this.pendingCashout = null;
    this.openPack = null;
    this.pendingPackQueue = [];
    this.apiIdByInstance = new Map(apiIdByInstance);
    this.instanceByApiId = new Map();
    for (const [inst, id] of this.apiIdByInstance.entries()) this.instanceByApiId.set(id, inst);
    this._nextApiId = nextApiId;

    this.ensureContextInitialized();
    this.currentAnteBossId = currentAnteBossId ?? this.rollBossForAnte(this.ante, 0);
    if (!this.seenBossIds.includes(this.currentAnteBossId)) this.seenBossIds.push(this.currentAnteBossId);
    this.anteTags = anteTags ?? sampleAnteSkipTags(this.ante, this.crn(CRN_DOMAINS.SKIP_TAG, 0, this.ante, 0));
    this.syncNextBlindFact();
  }

  crn(domain, subIndex = 0, anteOverride = this.ante, roundOverride = this.roundNum) {
    return createCrnStream(this.worldKey, anteOverride, roundOverride, domain, subIndex, this.rngScope);
  }

  nextEffectStream() {
    return this.crn(CRN_DOMAINS.EFFECT_RNG, this.effectStepCounter++);
  }

  allocApiId() {
    return this._nextApiId++;
  }

  registerApiId(instanceId, apiId) {
    this.apiIdByInstance.set(instanceId, apiId);
    this.instanceByApiId.set(apiId, instanceId);
    return apiId;
  }

  ensureApiId(instanceId) {
    if (this.apiIdByInstance.has(instanceId)) return this.apiIdByInstance.get(instanceId);
    return this.registerApiId(instanceId, this.allocApiId());
  }

  apiIdFromOfferId(offerId) {
    const m = /^api-(?:card|voucher|pack|joker|consumable)-(\d+)$/.exec(offerId ?? '');
    return m ? Number(m[1]) : this.ensureApiId(offerId);
  }

  ensureContextInitialized() {
    const s = this.state;
    const jctx = factVal(s.observed.jokerContext) ?? {};
    if (!jctx.consumables || jctx.consumables.status !== 'known') jctx.consumables = knownFact([]);
    if (!jctx.consumableSlots || jctx.consumableSlots.status !== 'known') {
      const vouchers = factVal(s.observed.outOfScope)?.vouchers ?? [];
      jctx.consumableSlots = knownFact(voucherConsumableSlots('blue', vouchers));
    }
    if (!jctx.tags || jctx.tags.status !== 'known') jctx.tags = knownFact([]);
    if (!jctx.blindsSkipped || jctx.blindsSkipped.status !== 'known') jctx.blindsSkipped = knownFact(0);
    if (!jctx.startingDeckSize || jctx.startingDeckSize.status !== 'known') jctx.startingDeckSize = knownFact(52);
    if (!jctx.tarotsUsed || jctx.tarotsUsed.status !== 'known') jctx.tarotsUsed = knownFact(0);
    if (!jctx.planetsUsed || jctx.planetsUsed.status !== 'known') jctx.planetsUsed = knownFact([]);
    if (!jctx.visibleHands || jctx.visibleHands.status !== 'known') jctx.visibleHands = knownFact([...STANDARD_HANDS]);
    if (!jctx.handCounts) {
      jctx.handCounts = Object.fromEntries(HAND_ORDER.map(h => [h, knownFact(0)]));
    }
    if (!jctx.roundHandCounts) {
      jctx.roundHandCounts = Object.fromEntries(HAND_ORDER.map(h => [h, knownFact(0)]));
    }
    s.observed.jokerContext = knownFact(jctx);

    // Ensure handBases has explicit values map (required for The Arm / Planet levelUps)
    const hb = factVal(s.observed.handBases);
    if (!hb || !('values' in hb)) {
      const values = {};
      for (const h of HAND_ORDER) {
        const [chips, mult] = HAND_BASES[h];
        values[h] = knownFact({ level: 1, chips, mult });
      }
      s.observed.handBases = knownFact({ values });
    }
  }

  poolContext(extra = {}) {
    const jctx = factVal(this.state.observed.jokerContext) ?? {};
    return {
      unlockProfile: this.unlockProfile,
      stakeId: 'white',
      grosMichelExtinct: Boolean(factVal(jctx.grosMichelExtinct)),
      seenBossIds: this.seenBossIds,
      shopIndexInRun: this.shopIndexInRun,
      ...extra,
    };
  }

  syncResources() {
    const s = this.state;
    const vouchers = factVal(s.observed.outOfScope)?.vouchers ?? [];
    const jokers = factVal(s.observed.jokers) ?? [];
    const base = voucherResources('blue', vouchers);
    const delta = jokerResourceDelta(jokers.map(j => j.catalogId));
    const bean = historyResourceDelta(jokers).handSize;
    const negs = jokers.filter(j => factVal(j.edition) === 'negative').length;
    s.observed.resources = {
      handsPerRound: knownFact(Math.max(1, base.hands + delta.hands)),
      discardsPerRound: knownFact(Math.max(0, base.discards + delta.discards)),
      handSize: knownFact(Math.max(1, base.handSize + delta.handSize + bean - this.ectoplasmPenalty)),
      jokerSlots: knownFact(5 + (vouchers.includes('v_antimatter') ? 1 : 0) + negs),
    };
  }

  rollBossForAnte(ante, rerollIdx = 0) {
    const stream = this.crn(CRN_DOMAINS.BOSS_ROLL, rerollIdx, ante, 0);
    const boss = sampleUpcomingBoss(this.state, ante, this.poolContext(), { stream });
    return boss.id;
  }

  rerollCurrentAnteBoss(stream) {
    this.bossRerollCountInAnte++;
    const nextBoss = this.rollBossForAnte(this.ante, this.bossRerollCountInAnte);
    this.currentAnteBossId = nextBoss;
    if (!this.seenBossIds.includes(nextBoss)) this.seenBossIds.push(nextBoss);
    this.syncNextBlindFact();
    void stream;
  }

  syncNextBlindFact() {
    const bossValidAtAnte = blindRequirement(this.ante, 'boss', this.currentAnteBossId, 'blue', 'white').ok;
    const proxyBossId = bossValidAtAnte
      ? this.currentAnteBossId
      : (this.ante === 8 ? 'violet_vessel' : this.ante === 1 ? 'the_club' : 'the_house');
    const rulesBossId = this.currentBlindKind === 'boss' ? proxyBossId : 'none';
    const req = blindRequirement(this.ante, this.currentBlindKind, rulesBossId, 'blue', 'white');
    const smallReq = blindRequirement(this.ante, 'small', 'none', 'blue', 'white');
    const bossMult = this.currentAnteBossId === 'the_needle' ? 1 : this.currentAnteBossId === 'the_wall' ? 4 : this.currentAnteBossId === 'violet_vessel' ? 6 : 2;
    const target = req.ok
      ? req.target
      : (smallReq.ok && this.currentBlindKind === 'boss' ? smallReq.target * bossMult : 300);
    const reward = req.ok ? req.reward : (this.currentBlindKind === 'small' ? 3 : this.currentBlindKind === 'big' ? 4 : this.ante === 8 ? 8 : 5);
    this.state.observed.nextBlind = knownFact({
      ante: this.ante,
      kind: this.currentBlindKind,
      bossId: knownFact(rulesBossId),
      target: presetFact(target),
      reward: presetFact(reward),
    });
    const bossReq = blindRequirement(this.ante, 'boss', proxyBossId, 'blue', 'white');
    this.state.observed.visibleBoss = knownFact({
      ante: this.ante,
      kind: 'boss',
      bossId: knownFact(proxyBossId),
      target: presetFact(bossReq.ok ? bossReq.target : (smallReq.ok ? smallReq.target * bossMult : 600)),
      reward: presetFact(bossReq.ok ? bossReq.reward : (this.ante === 8 ? 8 : 5)),
    });
  }

  mutation() {
    return { expectedRevision: this.state.revision, updatedAt: '2026-12-22T00:00:00Z' };
  }

  bumpRevision() {
    this.state.revision += 1;
  }

  removeFromActiveHand(idSet) {
    if (this.activeRound?.round) {
      this.activeRound.round.hand = this.activeRound.round.hand.filter(id => !idSet.has(id));
      this.activeRound.round.remaining = this.activeRound.round.remaining.filter(id => !idSet.has(id));
      this.activeRound.round.spent = this.activeRound.round.spent.filter(id => !idSet.has(id));
    }
    if (this.openPack?.handCardIds) {
      this.openPack.handCardIds = this.openPack.handCardIds.filter(id => !idSet.has(id));
    }
  }

  /** Advance from `BLIND_SELECT` into `SELECTING_HAND` using `src/rules/round.ts:beginRound`. */
  enterBlind(options = {}) {
    this.roundNum += 1;
    this.effectStepCounter = 0;
    ensureKnownRotatingCounters(this, this.nextEffectStream());
    this.syncResources();
    this.syncNextBlindFact();

    const bossId = this.currentBlindKind === 'boss' ? this.currentAnteBossId : 'none';
    const deckCards = factVal(this.state.observed.deck)?.cards ?? [];
    for (const c of deckCards) delete c.debuff;

    // Apply Pillar / Verdant Leaf initial debuffs on deck cards (respected natively by scoring.ts)
    if (bossId === 'the_pillar') {
      for (const c of deckCards) {
        if (this.playedCardIdsThisAnte.has(c.instanceId)) c.debuff = true;
      }
    } else if (bossId === 'verdant_leaf') {
      for (const c of deckCards) c.debuff = true;
    }

    // Consume pending Juggle Tags (+3 hand size for this round only)
    const jctx = factVal(this.state.observed.jokerContext);
    const pendingTags = factVal(jctx.tags) ?? [];
    const juggleCount = pendingTags.filter(t => t === 'tag_juggle').length;
    if (juggleCount > 0) {
      jctx.tags = knownFact(pendingTags.filter(t => t !== 'tag_juggle'));
    }

    // The Ox: freeze most-played hand at blind entry
    this.oxTargetHand = null;
    if (bossId === 'the_ox') {
      let bestHand = 'high_card';
      let bestCount = -1;
      for (const h of TELESCOPE_HAND_TIE_ORDER) {
        const cnt = factVal(jctx.handCounts?.[h]) ?? 0;
        if (cnt > bestCount) {
          bestCount = cnt;
          bestHand = h;
        }
      }
      this.oxTargetHand = bestHand;
    }

    // Isolated CRN deck draw order for this blind (`blind_draw` domain!)
    const drawStream = this.crn(CRN_DOMAINS.BLIND_DRAW, 0);
    const shuffledIds = options.fixedInitialHandIds
      ? [
          ...options.fixedInitialHandIds,
          ...crnShuffle(deckCards.map(c => c.instanceId).filter(id => !options.fixedInitialHandIds.includes(id)), drawStream),
        ]
      : crnShuffle(deckCards.map(c => c.instanceId), drawStream);

    // Pre-generate Certificate/Marble choices if owned so beginRound knows generatedHandIds count
    const effectStream = this.nextEffectStream();
    const jokersNow = factVal(this.state.observed.jokers) ?? [];
    const baseHandSize = factVal(this.state.observed.resources.handSize) ?? 8;
    const cap = handCapacityForBoss(baseHandSize, bossId);
    const certCount = jokersNow.filter(j => j.catalogId === 'certificate').length;

    const stateForBegin = this.state.phase === 'shop' && this.state.observed.shop.status === 'known'
      ? structuredClone(this.state)
      : {
          ...structuredClone(this.state),
          phase: 'shop',
          phaseData: { origin: { status: 'unknown', reason: 'Adaptador de entrada a ciega.' } },
          observed: {
            ...structuredClone(this.state.observed),
            shop: knownFact({ shopId: `sim-entry-a${this.ante}r${this.roundNum}`, cardOffers: [], ignoredOtherOffers: [] }),
          },
        };

    // For bosses outside `implementedBossEffects` OR Hieroglyph-rewound bosses below their minAnte
    // (e.g. The Serpent minAnte=5 at Ante 4), proxy through a zero-side-effect rules boss with
    // identical target/reward while SimWorld enforces the real boss mechanics & exposes true identity.
    let needsPostBeginDisableProxy = false;
    const bossValidAtAnte = this.currentBlindKind !== 'boss' || blindRequirement(this.ante, 'boss', bossId, 'blue', 'white').ok;
    const proxyMinAnteBypass = this.currentBlindKind === 'boss' && !bossValidAtAnte;
    if (this.currentBlindKind === 'boss' && (!implementedBossEffects(bossId) || proxyMinAnteBypass)) {
      if (this.ante === 8) {
        // Showdown 2x bosses (100,000): violet_vessel (300,000) with bossDisabled=true -> 300,000 / 3 = 100,000 exact.
        const vv = blindRequirement(8, 'boss', 'violet_vessel', 'blue', 'white');
        stateForBegin.observed.nextBlind = knownFact({
          ante: 8, kind: 'boss', bossId: knownFact('violet_vessel'), target: presetFact(vv.target), reward: presetFact(vv.reward),
        });
        needsPostBeginDisableProxy = true;
      } else if (this.ante === 1) {
        // Ante 1 The Pillar (600, $5): the_club with bossDisabled=true -> 600, $5, zero suit debuffs.
        const cl = blindRequirement(1, 'boss', 'the_club', 'blue', 'white');
        stateForBegin.observed.nextBlind = knownFact({
          ante: 1, kind: 'boss', bossId: knownFact('the_club'), target: presetFact(cl.target), reward: presetFact(cl.reward),
        });
        needsPostBeginDisableProxy = true;
      } else {
        // Ante 2-7 2x bosses (The Fish, The Wheel, The Mark, The Pillar, The Ox, Hieroglyph-rewound Serpent): the_house has identical target/reward and 0 scoring side effects.
        const hs = blindRequirement(this.ante, 'boss', 'the_house', 'blue', 'white');
        stateForBegin.observed.nextBlind = knownFact({
          ante: this.ante, kind: 'boss', bossId: knownFact('the_house'), target: presetFact(hs.target), reward: presetFact(hs.reward),
        });
      }
    }

    let resObj;
    const runBegin = (handCountOverride = null, seedChoices = []) => runWithCrnChoices(
      choices => {
        const certCards = choices.filter(c => c.key.endsWith(':certificate') && c.value?.instanceId).map(c => c.value.instanceId);
        const needCount = handCountOverride !== null ? handCountOverride : Math.min(cap, shuffledIds.length + certCards.length);
        const initHand = [...certCards, ...shuffledIds.slice(0, Math.max(0, needCount - certCards.length))];
        return beginRound(stateForBegin, initHand, { enteringFromShop: options.enteringFromShop ?? false }, choices);
      },
      this,
      effectStream,
      seedChoices,
    );

    let { res, choices: resolvedBeginChoices } = runBegin(null, []);
    if (!res.ok && res.errors?.[0]?.code === 'invalid_initial_hand') {
      // E.g. Madness destroyed Juggler/Turtle Bean during select_blind, changing required hand size; reuse exact CRN choices!
      const m = /necesitan\s+(\d+)\s+cartas/i.exec(res.errors[0].message ?? '');
      const exactNeed = m ? Number(m[1]) : Math.min(cap, shuffledIds.length);
      ({ res } = runBegin(exactNeed, resolvedBeginChoices));
    }
    if (!res.ok) {
      throw new Error(`beginRound falló en A${this.ante}R${this.roundNum} (${bossId}): ${JSON.stringify(res.errors)}`);
    }
    resObj = res.value;

    // Order `resObj.remaining` strictly by our isolated `blind_draw` shuffle!
    const orderRank = new Map(shuffledIds.map((id, idx) => [id, idx]));
    resObj.remaining.sort((a, b) => (orderRank.get(a) ?? 999999) - (orderRank.get(b) ?? 999999));

    // Apply Juggle Tag bonus draws (+3 per tag via legal capacityOverflow)
    if (juggleCount > 0 && resObj.remaining.length > 0) {
      const extra = Math.min(3 * juggleCount, resObj.remaining.length);
      const drawn = resObj.remaining.splice(0, extra);
      resObj.hand.push(...drawn);
      resObj.capacityOverflow += extra;
    }

    this.state = resObj.game;
    const bossDisabled = Boolean(factVal(factVal(this.state.observed.jokerContext)?.bossDisabled));
    if (needsPostBeginDisableProxy) {
      this.state.observed.jokerContext.value.bossDisabled = knownFact(true);
    }

    // Chicot disables Pillar / Verdant Leaf debuffs on entry
    if (bossDisabled && (bossId === 'the_pillar' || bossId === 'verdant_leaf')) {
      for (const c of factVal(this.state.observed.deck)?.cards ?? []) delete c.debuff;
    }

    // Amber Acorn: shuffle physical jokers on boss entry (unless disabled by Chicot)
    if (bossId === 'amber_acorn' && !bossDisabled) {
      const jList = factVal(this.state.observed.jokers) ?? [];
      if (jList.length > 1) {
        this.state.observed.jokers = knownFact(crnShuffle(jList, this.nextEffectStream()));
      }
    }

    // Visibility-boss masking on initial hand
    const hiddenHandIds = new Set();
    const curDeck = new Map((factVal(this.state.observed.deck)?.cards ?? []).map(c => [c.instanceId, c]));
    const hasPareidolia = (factVal(this.state.observed.jokers) ?? []).some(j => j.catalogId === 'pareidolia');
    if (!bossDisabled) {
      if (bossId === 'the_house') {
        for (const id of resObj.hand) hiddenHandIds.add(id);
      } else if (bossId === 'the_wheel') {
        const ws = this.nextEffectStream();
        for (const id of resObj.hand) {
          if (ws.nextFloat() < 1 / 7) hiddenHandIds.add(id);
        }
      } else if (bossId === 'the_mark') {
        for (const id of resObj.hand) {
          const c = curDeck.get(id);
          if (c && (hasPareidolia || (c.enhancement !== 'stone' && ['J', 'Q', 'K'].includes(c.rank)))) {
            hiddenHandIds.add(id);
          }
        }
      }
    }

    // Crimson Heart: pick 1 random debuffed joker for Hand 1
    let crimsonDebuffedJokerId = null;
    if (bossId === 'crimson_heart' && !bossDisabled) {
      const jList = factVal(this.state.observed.jokers) ?? [];
      if (jList.length > 0) crimsonDebuffedJokerId = this.nextEffectStream().pickUniform(jList).instanceId;
    }

    // Cerulean Bell: pick 1 random forced card in hand
    let forcedCardId = null;
    if (bossId === 'cerulean_bell' && !bossDisabled && resObj.hand.length > 0) {
      forcedCardId = this.nextEffectStream().pickUniform(resObj.hand);
    }

    this.activeRound = {
      round: resObj,
      bossId,
      bossDisabled,
      proxyBossDisabled: needsPostBeginDisableProxy,
      proxyMinAnteBypass,
      verdantLeafCleared: bossDisabled,
      hiddenHandIds,
      crimsonDebuffedJokerId,
      forcedCardId,
    };
    this.phase = 'SELECTING_HAND';
    void certCount;
  }

  /** Execute one `play` / `discard` / `sell_joker` / `rearrange` / `use` inside `SELECTING_HAND`. */
  stepInRound(decision) {
    const ar = this.activeRound;
    if (!ar) throw new Error('stepInRound sin ronda activa.');
    const method = decision.method;

    if (method === 'rearrange') {
      const order = decision.params?.jokers;
      const jokers = factVal(this.state.observed.jokers) ?? [];
      if (Array.isArray(order) && order.length === jokers.length) {
        const reordered = order.map(i => jokers[i]).filter(Boolean);
        if (reordered.length === jokers.length) {
          this.state.observed.jokers = knownFact(reordered);
          ar.round.game = this.state;
        }
      }
      return { handScore: null };
    }

    if (method === 'use') {
      const idx = decision.params?.consumable;
      const jctx = factVal(this.state.observed.jokerContext);
      const items = factVal(jctx.consumables) ?? [];
      if (!items[idx]) return { handScore: null };
      const [cons] = items.splice(idx, 1);
      const targetIdxs = decision.params?.cards ?? [];
      const targetIds = targetIdxs.map(i => ar.round.hand[i]).filter(Boolean);
      const useRes = applySimConsumableUse(this, cons, targetIds, ar.round.hand, this.nextEffectStream());
      if (useRes.ok) {
        ar.round.game = this.state;
      } else {
        items.splice(idx, 0, cons);
      }
      return { handScore: null };
    }

    if (method === 'sell') {
      const jIdx = decision.params?.joker;
      const jokers = factVal(this.state.observed.jokers) ?? [];
      const sold = jokers[jIdx];
      if (!sold) return { handScore: null };
      const { res } = runWithCrnChoices(
        choices => applyRoundEvent(ar.round, { type: 'sell_joker', instanceId: sold.instanceId, cardIds: [], drawnCardIds: [], choices }, this.mutation()),
        this,
        this.nextEffectStream(),
      );
      if (res.ok) {
        ar.round = res.value.round;
        this.state = ar.round.game;
        if (ar.bossId === 'verdant_leaf' && !ar.verdantLeafCleared) {
          ar.verdantLeafCleared = true;
          for (const c of factVal(this.state.observed.deck)?.cards ?? []) delete c.debuff;
        }
        if (sold.catalogId === 'luchador' || factVal(factVal(this.state.observed.jokerContext)?.bossDisabled)) {
          if (sold.catalogId === 'luchador' || !ar.proxyBossDisabled) {
            ar.bossDisabled = true;
            ar.hiddenHandIds.clear();
            ar.crimsonDebuffedJokerId = null;
            ar.forcedCardId = null;
            for (const c of factVal(this.state.observed.deck)?.cards ?? []) delete c.debuff;
          }
        }
        if (ar.round.status === 'won') this.transitionToRoundEval();
      }
      return { handScore: null };
    }

    if (method === 'play' || method === 'discard') {
      const cardIdxs = decision.params?.cards ?? [];
      let cardIds = cardIdxs.map(i => ar.round.hand[i]).filter(Boolean);
      if (!cardIds.length) cardIds = [ar.round.hand[0]].filter(Boolean);
      if (ar.forcedCardId && ar.round.hand.includes(ar.forcedCardId) && !cardIds.includes(ar.forcedCardId)) {
        if (cardIds.length < 5) cardIds.push(ar.forcedCardId);
        else cardIds[cardIds.length - 1] = ar.forcedCardId;
      }
      // Enforce The Psychic 5-card rule defensively if pilot ever falls back;
      // if fewer than 5 cards exist in hand (e.g. Ectoplasm/Stuntman/empty deck), Balatro 1.0.1o
      // consumes 1 hand with 0 score and discards the played cards without triggering scoring.
      if (method === 'play' && ar.bossId === 'the_psychic' && !ar.bossDisabled && cardIds.length < 5) {
        if (ar.round.hand.length >= 5) {
          for (const id of ar.round.hand) {
            if (cardIds.length >= 5) break;
            if (!cardIds.includes(id)) cardIds.push(id);
          }
        } else {
          const spentSet = new Set(cardIds);
          ar.round.hand = ar.round.hand.filter(id => !spentSet.has(id));
          ar.round.spent.push(...cardIds);
          ar.round.handsLeft = Math.max(0, ar.round.handsLeft - 1);
          const capP = handCapacityForBoss(factVal(ar.round.game.observed.resources.handSize) ?? 8, ar.bossId);
          const drawP = Math.max(0, Math.min(capP - ar.round.hand.length, ar.round.remaining.length));
          if (drawP > 0) ar.round.hand.push(...ar.round.remaining.splice(0, drawP));
          this.state = ar.round.game;
          this.totalHandsPlayed += 1;
          for (const id of cardIds) this.playedCardIdsThisAnte.add(id);
          this.bumpRevision();
          if (ar.round.handsLeft === 0 || ar.round.hand.length === 0) {
            ar.round.status = 'lost';
            this.transitionToRoundEval();
          }
          return { handScore: null };
        }
      }

      const retained = ar.round.hand.filter(id => !cardIds.includes(id));
      let bossDiscardedCardIds;
      if (method === 'play' && ar.bossId === 'the_hook' && !ar.bossDisabled) {
        const nHook = Math.min(2, retained.length);
        bossDiscardedCardIds = crnDrawWithoutReplacement(retained, nHook, this.nextEffectStream()).picked;
      }

      // Handle Crimson Heart by swapping the debuffed joker with a same-rarity passive placeholder
      // (egg=Common, gift=Uncommon, campfire@X1.0=Rare) preserving sellValue & negative slot so
      // Balatro 1.0.1o interactions (Baseball Card x1.5 on debuffed Uncommon, Abstract +3 Mult,
      // Stencil occupied slot, Swashbuckler sell value, Negative slot) stay exact while disabling
      // the debuffed joker's own ability, edition, and resource modifiers (e.g. Turtle Bean/Juggler/Drunkard).
      let savedCrimson = null;
      if (ar.crimsonDebuffedJokerId && !ar.bossDisabled) {
        const jList = factVal(ar.round.game.observed.jokers) ?? [];
        const cIdx = jList.findIndex(j => j.instanceId === ar.crimsonDebuffedJokerId);
        if (cIdx >= 0) {
          const orig = jList[cIdx];
          savedCrimson = {
            idx: cIdx,
            joker: orig,
            resources: structuredClone(ar.round.game.observed.resources),
            capacityOverflow: ar.round.capacityOverflow,
          };
          const rarity = ALL_JOKER_FACTS[orig.catalogId]?.rarity ?? 1;
          const placeholderCat = rarity === 2 ? 'gift' : rarity === 3 ? 'campfire' : 'egg';
          const origEd = factVal(orig.edition) ?? 'base';
          const placeholder = {
            instanceId: orig.instanceId,
            catalogId: placeholderCat,
            edition: knownFact(origEd === 'negative' ? 'negative' : 'base'),
            stickers: knownFact([]),
            sellValue: structuredClone(orig.sellValue),
            counters: placeholderCat === 'campfire' ? { x100: knownFact(100) } : {},
          };
          jList[cIdx] = placeholder;
          this.state = ar.round.game;
          this.syncResources();
          const tmpCap = handCapacityForBoss(factVal(ar.round.game.observed.resources.handSize) ?? 8, ar.bossDisabled ? 'none' : ar.bossId);
          const genHeld = (ar.round.generatedHandIds ?? []).filter(id => ar.round.hand.includes(id)).length;
          const neededOverflow = Math.max(0, ar.round.hand.length - (tmpCap + genHeld));
          if (neededOverflow > ar.round.capacityOverflow) {
            ar.round.capacityOverflow = neededOverflow;
          }
        }
      }

      // Compute exact draws expected by `applyRoundEvent` (after any Crimson Heart resource sync)
      const removedSet = new Set([...cardIds, ...(bossDiscardedCardIds ?? [])]);
      const handAfterRemoveLen = ar.round.hand.filter(id => !removedSet.has(id)).length;
      const cap = handCapacityForBoss(factVal(ar.round.game.observed.resources.handSize) ?? 8, ar.bossDisabled ? 'none' : ar.bossId);
      const serpentProxyActive = Boolean(ar.proxyMinAnteBypass && !ar.bossDisabled && ar.bossId === 'the_serpent');
      const desiredSerpentDraws = serpentProxyActive ? Math.min(3, ar.round.remaining.length) : null;
      const drawCount = (!ar.bossDisabled && ar.bossId === 'the_serpent' && !ar.proxyMinAnteBypass)
        ? Math.min(3, ar.round.remaining.length)
        : Math.max(0, Math.min(cap - handAfterRemoveLen, ar.round.remaining.length));

      // DNA / Glass / Six Sense / Misprint can change whether round finishes or hand size;
      // reuse the exact CRN `choices` synthesized on attempt 1 so Misprint/Lucky/Space NEVER reroll on retry!
      const effectStream = this.nextEffectStream();
      const attemptApply = (draws, seedChoices = []) => runWithCrnChoices(
        choices => applyRoundEvent(
          ar.round,
          {
            type: method,
            cardIds,
            drawnCardIds: draws,
            ...(bossDiscardedCardIds !== undefined ? { bossDiscardedCardIds } : {}),
            choices,
          },
          this.mutation(),
        ),
        this,
        effectStream,
        seedChoices,
      );

      let { res, choices: resolvedChoices } = attemptApply(ar.round.remaining.slice(0, drawCount), []);
      if (!res.ok && res.errors?.[0]?.code === 'invalid_draws') {
        const m = /exactamente\s+(\d+)\s+cartas/i.exec(res.errors[0].message ?? '');
        const exactN = m ? Number(m[1]) : 0;
        ({ res } = attemptApply(ar.round.remaining.slice(0, exactN), resolvedChoices));
      }

      // Restore Crimson Heart debuffed joker before inspecting outcome
      if (savedCrimson) {
        const targetRound = res.ok ? res.value.round : ar.round;
        const targetState = targetRound.game;
        const jList = factVal(targetState.observed.jokers) ?? [];
        const pIdx = jList.findIndex(j => j.instanceId === savedCrimson.joker.instanceId);
        if (pIdx >= 0) jList[pIdx] = savedCrimson.joker;
        else jList.splice(Math.min(savedCrimson.idx, jList.length), 0, savedCrimson.joker);
        targetState.observed.resources = savedCrimson.resources;
        targetRound.capacityOverflow = savedCrimson.capacityOverflow;
        if (!res.ok) ar.round.capacityOverflow = savedCrimson.capacityOverflow;
      }

      if (!res.ok) {
        throw new Error(`applyRoundEvent(${method}) falló en A${this.ante}R${this.roundNum}: ${JSON.stringify(res.errors)}`);
      }

      const prevHandSet = new Set(ar.round.hand);
      const actualDrawnCount = Math.max(0, ar.round.remaining.length - res.value.round.remaining.length);
      ar.round = res.value.round;
      this.state = ar.round.game;
      const handScore = res.value.handScore;

      // Enforce exact The Serpent draw-3 rule when running under Hieroglyph minAnte proxy
      if (serpentProxyActive && ar.round.status === 'active' && desiredSerpentDraws !== null) {
        if (desiredSerpentDraws > actualDrawnCount) {
          const extraN = Math.min(desiredSerpentDraws - actualDrawnCount, ar.round.remaining.length);
          if (extraN > 0) {
            ar.round.hand.push(...ar.round.remaining.splice(0, extraN));
            ar.round.capacityOverflow += extraN;
          }
        } else if (desiredSerpentDraws < actualDrawnCount) {
          const putBackN = actualDrawnCount - desiredSerpentDraws;
          const newlyDrawn = ar.round.hand.filter(id => !prevHandSet.has(id));
          const toReturn = newlyDrawn.slice(newlyDrawn.length - putBackN);
          const returnSet = new Set(toReturn);
          ar.round.hand = ar.round.hand.filter(id => !returnSet.has(id));
          ar.round.remaining.unshift(...toReturn);
        }
      }

      if (method === 'play') {
        this.totalHandsPlayed += 1;
        for (const id of cardIds) this.playedCardIdsThisAnte.add(id);
        // The Ox: playing the frozen most-played hand sets money to $0
        if (ar.bossId === 'the_ox' && !ar.bossDisabled && handScore?.hand && handScore.hand === this.oxTargetHand) {
          this.state.observed.money = knownFact(0);
        }
      }

      // Update hidden cards for newly drawn cards
      const newlyDrawn = ar.round.hand.filter(id => !prevHandSet.has(id));
      for (const id of removedSet) ar.hiddenHandIds.delete(id);
      if (!ar.bossDisabled && newlyDrawn.length > 0) {
        const curDeck = new Map((factVal(this.state.observed.deck)?.cards ?? []).map(c => [c.instanceId, c]));
        const hasPareidolia = (factVal(this.state.observed.jokers) ?? []).some(j => j.catalogId === 'pareidolia');
        if (ar.bossId === 'the_fish' && method === 'play') {
          for (const id of newlyDrawn) ar.hiddenHandIds.add(id);
        } else if (ar.bossId === 'the_wheel') {
          const ws = this.nextEffectStream();
          for (const id of newlyDrawn) if (ws.nextFloat() < 1 / 7) ar.hiddenHandIds.add(id);
        } else if (ar.bossId === 'the_mark') {
          for (const id of newlyDrawn) {
            const c = curDeck.get(id);
            if (c && (hasPareidolia || (c.enhancement !== 'stone' && ['J', 'Q', 'K'].includes(c.rank)))) {
              ar.hiddenHandIds.add(id);
            }
          }
        }
      }

      // Rotate Crimson Heart debuffed joker & Cerulean Bell forced card if round continues
      if (ar.round.status === 'active' && ar.round.hand.length === 0) {
        // Balatro 1.0.1o rule: drawing the entire deck empty with 0 cards in hand ends the blind in defeat.
        ar.round.status = 'lost';
        this.transitionToRoundEval();
      } else if (ar.round.status === 'active') {
        if (ar.bossId === 'crimson_heart' && !ar.bossDisabled && method === 'play') {
          const jList = factVal(this.state.observed.jokers) ?? [];
          ar.crimsonDebuffedJokerId = jList.length ? this.nextEffectStream().pickUniform(jList).instanceId : null;
        }
        if (ar.bossId === 'cerulean_bell' && !ar.bossDisabled) {
          if (!ar.forcedCardId || !ar.round.hand.includes(ar.forcedCardId)) {
            ar.forcedCardId = ar.round.hand.length ? this.nextEffectStream().pickUniform(ar.round.hand) : null;
          }
        }
      } else {
        this.transitionToRoundEval();
      }
      return { handScore };
    }

    return { handScore: null };
  }

  transitionToRoundEval() {
    const ar = this.activeRound;
    if (!ar) return;
    if (ar.round.status === 'lost') {
      // Clear Pillar/Verdant Leaf debuffs on deck cleanly
      for (const c of factVal(this.state.observed.deck)?.cards ?? []) delete c.debuff;
      this.lost = true;
      this.phase = 'GAME_OVER';
      return;
    }
    this.phase = 'ROUND_EVAL';
  }

  /** Settle `ROUND_EVAL` (`cash_out`) via `src/rules/round.ts:finishRound` and enter `SHOP` (or win Ante 8). */
  cashOutRound() {
    const ar = this.activeRound;
    if (!ar) throw new Error('cashOutRound sin ronda activa.');
    const unusedDiscards = ar.round.discardsLeft;
    this.totalUnusedDiscards += unusedDiscards;

    const rotating = buildEndRoundRotatingChoices(this, this.nextEffectStream());
    const { res } = runWithCrnChoices(
      choices => finishRound(ar.round, this.mutation(), {}, choices),
      this,
      this.nextEffectStream(),
      rotating,
    );
    if (!res.ok) {
      throw new Error(`finishRound falló en A${this.ante}R${this.roundNum}: ${JSON.stringify(res.errors)}`);
    }

    this.state = res.value.state;
    // Clear any residual boss debuffs on deck cards
    for (const c of factVal(this.state.observed.deck)?.cards ?? []) delete c.debuff;
    const cashout = res.value.cashout;
    const cleared = { ante: this.ante, kind: this.currentBlindKind };
    this.activeRound = null;
    this.oxTargetHand = null;

    if (res.value.goalReached) {
      this.won = true;
      this.phase = 'ROUND_EVAL';
      return { cashout, goalReached: true, cleared };
    }

    // Advance blind cursor for next blind after shop
    if (this.currentBlindKind === 'small') {
      this.currentBlindKind = 'big';
    } else if (this.currentBlindKind === 'big') {
      this.currentBlindKind = 'boss';
    } else {
      this.ante += 1;
      this.currentBlindKind = 'small';
      this.skippedKindsThisAnte = new Set();
      this.playedCardIdsThisAnte = new Set();
      this.currentAnteVoucherOffer = null;
      this.currentAnteVoucherRedeemed = false;
      this.bossRerollCountInAnte = 0;
      this.currentAnteBossId = this.rollBossForAnte(this.ante, 0);
      if (!this.seenBossIds.includes(this.currentAnteBossId)) this.seenBossIds.push(this.currentAnteBossId);
      this.anteTags = sampleAnteSkipTags(this.ante, this.crn(CRN_DOMAINS.SKIP_TAG, 0, this.ante, 0));
    }

    this.enterShop(cleared);
    return { cashout, goalReached: false, cleared };
  }

  /** Populate fresh H1 shop offers via `shadow22/pool.ts` and isolated `shop_offers` CRN streams. */
  enterShop(originCleared) {
    this.shopIndexInRun += 1;
    this.rerollCountInShop = 0;
    this.syncResources();
    this.syncNextBlindFact();

    const jctx = factVal(this.state.observed.jokerContext);
    const pendingTags = factVal(jctx.tags) ?? [];
    const remainingTags = [];
    let couponActive = false;
    let d6Active = false;
    let extraVoucherCount = 0;
    const jokerModTags = [];

    for (const tag of pendingTags) {
      if (tag === 'tag_coupon' && !couponActive) { couponActive = true; continue; }
      if (tag === 'tag_d_six' && !d6Active) { d6Active = true; continue; }
      if (tag === 'tag_voucher') { extraVoucherCount++; continue; }
      if (['tag_uncommon', 'tag_rare', 'tag_foil', 'tag_holo', 'tag_polychrome', 'tag_negative'].includes(tag)) {
        jokerModTags.push(tag);
        continue;
      }
      remainingTags.push(tag);
    }
    jctx.tags = knownFact(remainingTags);

    const vouchersOwned = factVal(this.state.observed.outOfScope)?.vouchers ?? [];
    const baseReroll = d6Active ? 0 : Math.max(0, 5 - 2 * ['v_reroll_surplus', 'v_reroll_glut'].filter(v => vouchersOwned.includes(v)).length);
    const chaosCount = (factVal(this.state.observed.jokers) ?? []).filter(j => j.catalogId === 'chaos').length;
    jctx.rerollCost = knownFact(baseReroll);
    jctx.freeRerolls = knownFact(chaosCount);
    jctx.visibleRerollCost = knownFact(chaosCount > 0 ? 0 : baseReroll);

    // Sample card offers via isolated CRN stream `(world, ante, round, 'shop_offers', 0)`
    const cardStream = this.crn(CRN_DOMAINS.SHOP_OFFERS, 0);
    const slotCount = voucherShopSlots(vouchersOwned);
    const sampledCards = sampleShopCardOffers(
      this.state,
      this.poolContext({ couponActive }),
      { count: slotCount, excludeVisibleOffers: false, stream: cardStream },
    );

    // Apply queued joker-create / joker-modify skip tags cleanly
    for (const modTag of jokerModTags) {
      if (modTag === 'tag_uncommon' || modTag === 'tag_rare') {
        const rarity = modTag === 'tag_rare' ? 3 : 2;
        const pool = buildEligibleJokerPool(this.state, rarity, this.poolContext(), { excludeVisibleOffers: false });
        if (pool.length && sampledCards.length > 0) {
          const picked = cardStream.pickUniform(pool);
          sampledCards[0] = {
            kind: 'joker',
            catalogId: picked,
            rarity,
            edition: 'base',
            stickers: [],
            price: 0,
            sellValue: ALL_JOKER_FACTS[picked]?.sell ?? 3,
            couponed: true,
          };
        }
      } else {
        const ed = modTag === 'tag_foil' ? 'foil' : modTag === 'tag_holo' ? 'holographic' : modTag === 'tag_polychrome' ? 'polychrome' : 'negative';
        const jIdx = sampledCards.findIndex(o => o.kind === 'joker' && o.edition === 'base');
        if (jIdx >= 0) {
          sampledCards[jIdx] = { ...sampledCards[jIdx], edition: ed, price: 0, couponed: true };
        }
      }
    }

    const cardOffers = sampledCards.map(o => this.toCurrentShopOffer(o, couponActive || Boolean(o.couponed)));

    // Packs via isolated CRN stream `(world, ante, round, 'shop_offers', 500)`
    const packStream = this.crn(CRN_DOMAINS.SHOP_OFFERS, 500);
    const sampledPacks = sampleShopPacks(this.state, this.poolContext({ couponActive }), { count: 2, stream: packStream });
    const packOffers = sampledPacks.map(p => {
      const apiId = this.allocApiId();
      const offerId = `api-pack-${apiId}`;
      this.registerApiId(offerId, apiId);
      return { offerId, catalogId: p.catalogId, price: knownFact(p.price), ...(couponActive ? { couponed: true } : {}) };
    });

    // Ante Voucher persists across Small & Big shops until bought (max 1 per Ante!) or Ante changes
    if (!this.currentAnteVoucherOffer && !this.currentAnteVoucherRedeemed) {
      const vStream = this.crn(CRN_DOMAINS.SHOP_OFFERS, 600, this.ante, 0);
      const sampledV = sampleNextVoucher(this.state, this.poolContext(), { stream: vStream });
      if (sampledV) {
        const apiId = this.allocApiId();
        const offerId = `api-voucher-${apiId}`;
        this.registerApiId(offerId, apiId);
        this.currentAnteVoucherOffer = { offerId, catalogId: sampledV.catalogId, price: knownFact(sampledV.price) };
      }
    }
    const voucherOffers = [];
    if (this.currentAnteVoucherOffer && !vouchersOwned.includes(this.currentAnteVoucherOffer.catalogId)) {
      const q = quoteShopPrice(this.state, { kind: 'voucher', catalogId: this.currentAnteVoucherOffer.catalogId });
      this.currentAnteVoucherOffer.price = q.price.status === 'known' ? q.price : this.currentAnteVoucherOffer.price;
      voucherOffers.push(structuredClone(this.currentAnteVoucherOffer));
    }
    for (let k = 0; k < extraVoucherCount; k++) {
      const extraV = sampleNextVoucher(this.state, this.poolContext(), { stream: this.crn(CRN_DOMAINS.SHOP_OFFERS, 610 + k) });
      if (extraV && !voucherOffers.some(v => v.catalogId === extraV.catalogId)) {
        const apiId = this.allocApiId();
        const offerId = `api-voucher-${apiId}`;
        this.registerApiId(offerId, apiId);
        voucherOffers.push({ offerId, catalogId: extraV.catalogId, price: knownFact(extraV.price) });
      }
    }

    this.state.phase = 'shop';
    this.state.phaseData = { origin: knownFact(originCleared) };
    this.state.observed.shop = knownFact({
      shopId: `sim-shop-${this.roundNum}`,
      cardOffers,
      voucherOffers,
      packOffers,
      ignoredOtherOffers: [],
      ...(d6Active ? { pricingTags: ['tag_d_six'] } : {}),
    });
    initializeShopRerolls(this.state);
    this.phase = 'SHOP';
  }

  toCurrentShopOffer(sampled, couponed = false) {
    const apiId = this.allocApiId();
    const offerId = `api-card-${apiId}`;
    this.registerApiId(offerId, apiId);
    if (sampled.kind === 'joker') {
      const canon = normalizeCanonicalJokerId(sampled.catalogId);
      const offerCounters = getOfferRotatingCounters(this, canon, this.crn(CRN_DOMAINS.EFFECT_RNG, 900 + this.roundNum));
      return {
        offerId,
        catalogId: canon,
        label: ALL_JOKER_FACTS[canon]?.name ?? canon,
        kind: 'joker',
        price: knownFact(couponed ? 0 : sampled.price),
        edition: knownFact(sampled.edition),
        stickers: knownFact([...sampled.stickers]),
        ...(offerCounters ? { counters: offerCounters } : {}),
        ...(couponed ? { couponed: true } : {}),
      };
    }
    if (sampled.kind === 'playing_card' && sampled.card) {
      return {
        offerId,
        catalogId: 'playing_card',
        label: sampled.catalogId,
        kind: 'unsupported',
        price: knownFact(couponed ? 0 : sampled.price),
        edition: knownFact(sampled.card.edition),
        stickers: knownFact([]),
        ...(couponed ? { couponed: true } : {}),
        card: { ...sampled.card, instanceId: `shop-card-${apiId}`, extraChips: 0 },
      };
    }
    return {
      offerId,
      catalogId: sampled.catalogId,
      label: sampled.catalogId,
      kind: 'unsupported',
      price: knownFact(couponed ? 0 : sampled.price),
      edition: knownFact('base'),
      stickers: knownFact([]),
      ...(couponed ? { couponed: true } : {}),
    };
  }

  /** Execute one shop action (`buy`, `sell`, `reroll`, `use`, `rearrange`, `next_round`) on `SimWorld`. */
  stepShop(decision) {
    const method = decision.method;
    const params = decision.params ?? {};

    if (method === 'rearrange') {
      const order = params.jokers;
      const jokers = factVal(this.state.observed.jokers) ?? [];
      if (Array.isArray(order) && order.length === jokers.length) {
        const reordered = order.map(i => jokers[i]).filter(Boolean);
        if (reordered.length === jokers.length) this.state.observed.jokers = knownFact(reordered);
      }
      return;
    }

    if (method === 'use') {
      const idx = params.consumable;
      const jctx = factVal(this.state.observed.jokerContext);
      const items = factVal(jctx.consumables) ?? [];
      if (!items[idx]) return;
      const [cons] = items.splice(idx, 1);
      const useRes = applySimConsumableUse(this, cons, [], [], this.nextEffectStream());
      if (!useRes.ok) items.splice(idx, 0, cons);
      return;
    }

    if (method === 'next_round') {
      // B7: Canonical exitShop transition (preserves persistent anteVoucher, clears expiring offers,
      // applies end-of-shop Perkeo hook cleanly, and transitions SHOP -> BLIND_SELECT).
      const jokers = factVal(this.state.observed.jokers) ?? [];
      const items = factVal(factVal(this.state.observed.jokerContext)?.consumables) ?? [];
      let perkeoTargetInstanceId;
      if (jokers.some(j => j.catalogId === 'perkeo') && items.length) {
        perkeoTargetInstanceId = this.nextEffectStream().pickUniform(items).instanceId;
      }
      const exited = exitShop(this.state, {
        applyPreBlindOrder: false,
        ...(perkeoTargetInstanceId ? { perkeoTargetInstanceId } : {}),
      });
      if (exited.ok && exited.state) {
        this.state = exited.state;
      } else {
        this.state.phase = 'blind_select';
      }
      this.state.phaseData = {
        skipTag: this.currentBlindKind === 'boss'
          ? { status: 'unknown', reason: 'La ciega jefe no tiene etiqueta de salto.' }
          : knownFact(this.currentBlindKind === 'small' ? this.anteTags.small : this.anteTags.big),
      };
      this.phase = 'BLIND_SELECT';
      return;
    }

    if (method === 'reroll') {
      const cost = observedRerollQuote(this.state) ?? 5;
      const money = factVal(this.state.observed.money) ?? 0;
      const credit = creditLimit(this.state);
      if (money - cost < -credit) return;
      this.state.observed.money = knownFact(money - cost);
      this.state.observed.jokerContext = knownFact(rerollContextAfterObservation(this.state));
      // Flash Card +2 Mult on reroll
      const trace = [];
      generationEvent({ state: this.state, stage: 'reroll', cards: [], trace, use: () => {} });
      this.rerollCountInShop += 1;
      const rerollStream = this.crn(CRN_DOMAINS.SHOP_OFFERS, 100 + this.rerollCountInShop);
      const vouchers = factVal(this.state.observed.outOfScope)?.vouchers ?? [];
      const slotCount = voucherShopSlots(vouchers);
      const sampled = sampleShopCardOffers(
        this.state,
        this.poolContext({ couponActive: false }),
        { count: slotCount, excludeVisibleOffers: true, stream: rerollStream },
      );
      const shop = factVal(this.state.observed.shop);
      shop.cardOffers = sampled.map(o => this.toCurrentShopOffer(o, false));
      this.bumpRevision();
      return;
    }

    if (method === 'sell') {
      if (Number.isSafeInteger(params.joker)) {
        const jokers = factVal(this.state.observed.jokers) ?? [];
        const target = jokers[params.joker];
        if (!target) return;
        const { res } = runWithCrnChoices(
          choices => applyShopAction(this.state, { type: 'sell', instanceId: target.instanceId, choices }, this.mutation()),
          this,
          this.nextEffectStream(),
        );
        if (res.ok) this.state = res.value.state;
        return;
      }
      if (Number.isSafeInteger(params.consumable)) {
        const jctx = factVal(this.state.observed.jokerContext);
        const items = factVal(jctx.consumables) ?? [];
        const target = items[params.consumable];
        if (!target) return;
        items.splice(params.consumable, 1);
        const money = factVal(this.state.observed.money) ?? 0;
        this.state.observed.money = knownFact(money + (target.sellValue ?? 1));
        this.bumpRevision();
      }
      return;
    }

    if (method === 'buy') {
      const shop = factVal(this.state.observed.shop);
      if (!shop) return;

      if (Number.isSafeInteger(params.voucher)) {
        const offer = shop.voucherOffers?.[params.voucher];
        if (!offer) return;
        if (offer.catalogId === 'v_hieroglyph' || offer.catalogId === 'v_petroglyph') {
          const ownedV = factVal(this.state.observed.outOfScope)?.vouchers ?? [];
          const price = factVal(offer.price) ?? 10;
          const money = factVal(this.state.observed.money) ?? 0;
          if (!ownedV.includes(offer.catalogId) && money - price >= -creditLimit(this.state)) {
            ownedV.push(offer.catalogId);
            this.state.observed.money = knownFact(money - price);
            shop.voucherOffers.splice(params.voucher, 1);
            if (this.currentAnteVoucherOffer?.catalogId === offer.catalogId) {
              this.currentAnteVoucherOffer = null;
              this.currentAnteVoucherRedeemed = true;
            }
            if (this.ante > 1) {
              this.ante -= 1;
              // Ensure currentAnteBossId remains legal at the decremented Ante
              const legalBosses = eligibleBossesForAnte(this.ante, []);
              if (!legalBosses.some(b => b.id === this.currentAnteBossId)) {
                this.currentAnteBossId = this.rollBossForAnte(this.ante, ++this.bossRerollCountInAnte);
                if (!this.seenBossIds.includes(this.currentAnteBossId)) this.seenBossIds.push(this.currentAnteBossId);
              }
            }
            this.syncResources();
            this.syncNextBlindFact();
            this.bumpRevision();
          }
          return;
        }
        const res = applyVoucherPurchase(this.state, { type: 'buy_voucher', offerId: offer.offerId }, this.mutation());
        if (res.ok) {
          this.state = res.value.state;
          if (this.currentAnteVoucherOffer?.catalogId === offer.catalogId) {
            this.currentAnteVoucherOffer = null;
            this.currentAnteVoucherRedeemed = true;
          }
          // Voucher Overstock increases shop card slots immediately in Balatro 1.0.1o
          if (offer.catalogId === 'v_overstock_norm' || offer.catalogId === 'v_overstock_plus') {
            const extra = sampleShopCardOffers(
              this.state,
              this.poolContext(),
              { count: 1, excludeVisibleOffers: true, stream: this.crn(CRN_DOMAINS.SHOP_OFFERS, 700 + this.rerollCountInShop) },
            );
            if (extra[0]) factVal(this.state.observed.shop).cardOffers.push(this.toCurrentShopOffer(extra[0], false));
          }
        }
        return;
      }

      if (Number.isSafeInteger(params.pack)) {
        const offer = shop.packOffers?.[params.pack];
        if (!offer) return;
        const price = factVal(offer.price) ?? 0;
        const money = factVal(this.state.observed.money) ?? 0;
        if (money - price < -creditLimit(this.state)) return;
        this.state.observed.money = knownFact(money - price);
        shop.packOffers.splice(params.pack, 1);
        this.bumpRevision();
        this.openBoosterPack(offer.catalogId, 'SHOP');
        return;
      }

      if (Number.isSafeInteger(params.card)) {
        const offer = shop.cardOffers[params.card];
        if (!offer) return;
        if (offer.kind === 'joker') {
          const apiId = this.allocApiId();
          const instId = `api-joker-${apiId}`;
          this.registerApiId(instId, apiId);
          const res = applyShopAction(this.state, { type: 'buy', offerId: offer.offerId, instanceId: instId }, this.mutation());
          if (res.ok) {
            this.state = res.value.state;
            ensureKnownRotatingCounters(this, this.nextEffectStream());
          }
          return;
        }
        if (offer.card) {
          const res = applyShopPlayingCard(this.state, { type: 'buy_playing_card', offerId: offer.offerId }, this.mutation());
          if (res.ok) this.state = res.value.state;
          return;
        }
        // Buy consumable into tray (Planets / Tarots / Spectrals)
        const price = factVal(offer.price) ?? 3;
        const money = factVal(this.state.observed.money) ?? 0;
        const jctx = factVal(this.state.observed.jokerContext);
        const items = factVal(jctx.consumables) ?? [];
        const slots = factVal(jctx.consumableSlots) ?? 2;
        if (money - price < -creditLimit(this.state)) return;
        if (items.filter(c => c.edition !== 'negative').length >= slots) return;
        this.state.observed.money = knownFact(money - price);
        shop.cardOffers.splice(params.card, 1);
        const canon = normalizeCanonicalConsumableId(offer.catalogId);
        const kind = CONSUMABLE_KINDS[canon] ?? 'tarot';
        const apiId = this.allocApiId();
        const instId = `api-consumable-${apiId}`;
        this.registerApiId(instId, apiId);
        items.push({
          instanceId: instId,
          catalogId: canon,
          kind,
          edition: 'base',
          sellValue: Math.max(1, Math.floor(price / 2)),
          ...(kind === 'planet' && PLANET_HANDS[canon] ? { handId: PLANET_HANDS[canon] } : {}),
        });
        this.bumpRevision();
      }
    }
  }

  openBoosterPack(packCatalogId, returnPhase = 'SHOP') {
    const def = BOOSTER_CATALOG.find(p => p.id === packCatalogId);
    if (!def) return;
    this.packOpenCountInRun += 1;

    // Hallucination hook on open_pack
    const jokers = factVal(this.state.observed.jokers) ?? [];
    if (jokers.some(j => j.catalogId === 'hallucination')) {
      runWithCrnChoices(
        choices => {
          try {
            generationEvent({ state: this.state, stage: 'open_pack', cards: [], choices, trace: [], use: () => {} });
            return { ok: true };
          } catch (e) {
            return { ok: false, errors: e?.errors ?? [{ code: 'err', message: String(e) }] };
          }
        },
        this,
        this.nextEffectStream(),
      );
    }

    const packStream = this.crn(CRN_DOMAINS.PACK_OPEN, this.packOpenCountInRun * 10);
    const sampled = samplePackContents(this.state, packCatalogId, this.poolContext(), { stream: packStream });
    const entries = sampled.map((e, i) => {
      const offerCounters = e.kind === 'joker'
        ? getOfferRotatingCounters(this, normalizeCanonicalJokerId(e.catalogId), this.crn(CRN_DOMAINS.EFFECT_RNG, 900 + this.roundNum))
        : null;
      return {
        ...e,
        entryId: `pack-${this.packOpenCountInRun}-e${i}`,
        ...(offerCounters ? { counters: offerCounters } : {}),
      };
    });

    let handCardIds = [];
    if (def.family === 'arcana' || def.family === 'spectral') {
      const handStream = this.crn(CRN_DOMAINS.PACK_OPEN, this.packOpenCountInRun * 10 + 1);
      const deckCards = factVal(this.state.observed.deck)?.cards ?? [];
      const handSize = factVal(this.state.observed.resources.handSize) ?? 8;
      handCardIds = crnDrawWithoutReplacement(deckCards.map(c => c.instanceId), handSize, handStream).picked;
    }

    this.openPack = {
      catalogId: packCatalogId,
      family: def.family,
      remainingChoices: def.choose,
      entries,
      handCardIds,
      returnPhase,
    };
    this.phase = 'SMODS_BOOSTER_OPENED';
  }

  /** Apply one booster pack pick (`{ method: 'pack', params: { card, targets, skip } }`). */
  stepPack(decision) {
    const op = this.openPack;
    if (!op) return;
    const params = decision.params ?? {};

    if (params.skip || !Number.isSafeInteger(params.card) || !op.entries[params.card]) {
      // Skipping triggers Red Card +3 Mult!
      generationEvent({ state: this.state, stage: 'skip_pack', cards: [], trace: [], use: () => {} });
      this.closeBoosterPack();
      return;
    }

    const [entry] = op.entries.splice(params.card, 1);
    if (entry.kind === 'joker') {
      const jokers = factVal(this.state.observed.jokers) ?? [];
      const slots = factVal(this.state.observed.resources.jokerSlots) ?? 5;
      if (jokers.length < slots) {
        const apiId = this.allocApiId();
        const instId = `api-joker-${apiId}`;
        this.registerApiId(instId, apiId);
        const created = freshJokerInstance(entry.catalogId, instId, entry.edition ?? 'base', this.state);
        if (entry.counters) {
          created.counters = { ...created.counters, ...structuredClone(entry.counters) };
        }
        generationShopInventoryChanged(this.state, created, 'add', [], () => {});
        jokers.push(created);
        ensureKnownRotatingCounters(this, this.nextEffectStream());
        if (entry.edition === 'negative') this.state.observed.resources.jokerSlots = knownFact(slots + 1);
        this.syncResources();
        if (created.catalogId === 'astronomer') repriceShopOffers(this.state);
      }
    } else if (entry.kind === 'playing_card' && entry.card) {
      const deckCards = factVal(this.state.observed.deck)?.cards ?? [];
      const newCard = {
        ...entry.card,
        instanceId: `std-${this.allocApiId()}-${entry.card.rank}${entry.card.suit}`,
        extraChips: 0,
      };
      this.state.observed.deck = knownFact({ cards: [...deckCards, newCard] });
      generationCardsAdded(this.state, [newCard], [], () => {});
    } else {
      const targetIds = (params.targets ?? []).map(i => op.handCardIds[i]).filter(Boolean);
      const consObj = {
        instanceId: entry.entryId,
        catalogId: entry.catalogId,
        kind: CONSUMABLE_KINDS[normalizeCanonicalConsumableId(entry.catalogId)] ?? entry.kind,
        edition: 'base',
        sellValue: 1,
      };
      applySimConsumableUse(this, consObj, targetIds, op.handCardIds, this.nextEffectStream());
    }

    op.remainingChoices -= 1;
    if (op.remainingChoices <= 0 || op.entries.length === 0) {
      this.closeBoosterPack();
    }
  }

  closeBoosterPack() {
    const returnPhase = this.openPack?.returnPhase ?? 'SHOP';
    this.openPack = null;
    if (this.pendingPackQueue.length > 0) {
      const nextPack = this.pendingPackQueue.shift();
      this.openBoosterPack(nextPack, returnPhase);
      return;
    }
    this.phase = returnPhase;
  }

  /** Skip Small or Big blind in `BLIND_SELECT` and apply its Skip Tag. */
  skipCurrentBlind() {
    if (this.currentBlindKind === 'boss') return;
    const tagId = this.currentBlindKind === 'small' ? this.anteTags.small : this.anteTags.big;
    this.skippedKindsThisAnte.add(this.currentBlindKind);

    const jctx = factVal(this.state.observed.jokerContext);
    jctx.blindsSkipped = knownFact((factVal(jctx.blindsSkipped) ?? 0) + 1);

    const { immediatePacks } = applySimSkipTag(this, tagId, this.nextEffectStream());

    this.currentBlindKind = this.currentBlindKind === 'small' ? 'big' : 'boss';
    this.syncNextBlindFact();

    if (immediatePacks.length > 0) {
      const first = immediatePacks.shift();
      this.pendingPackQueue.push(...immediatePacks);
      this.openBoosterPack(first, 'BLIND_SELECT');
    } else {
      this.phase = 'BLIND_SELECT';
    }
  }
}

/** Create a brand-new Ante 1 Small Blind `SimWorld` (BLUE / WHITE). */
export function createFreshSimWorld({
  worldKey = 'w0',
  rngScope = CRN_SCOPES.TEACHER_CRN,
  unlockProfile = 'initially_unlocked',
} = {}) {
  const created = createNewRun({
    runId: `sim-${worldKey}`,
    updatedAt: '2026-12-22T00:00:00Z',
    deckId: 'blue',
    profileConfirmed: true,
  });
  if (!created.ok) throw new Error(JSON.stringify(created.errors));
  const state = created.value;
  state.observed.deck = knownFact({ cards: standardDeck() });
  return new SimWorld({
    worldKey,
    rngScope,
    unlockProfile,
    state,
    ante: 1,
    roundNum: 0,
    currentBlindKind: 'small',
    phase: 'BLIND_SELECT',
  });
}

/** Match recorded H1 played-card specs from earlier blinds of the same Ante onto hydrated deck IDs (B4 The Pillar). */
export function matchPlayedCardSpecsToDeckIds(specs, deckCards) {
  const matched = new Set();
  const used = new Set();
  for (const sp of specs ?? []) {
    // Exact match on full public card signature first
    let found = deckCards.find(c =>
      !used.has(c.instanceId)
      && c.rank === sp.rank
      && c.suit === sp.suit
      && (c.enhancement ?? 'none') === (sp.enhancement ?? 'none')
      && (c.edition ?? 'base') === (sp.edition ?? 'base')
      && (c.seal ?? 'none') === (sp.seal ?? 'none')
      && Number(c.extraChips ?? 0) === Number(sp.extraChips ?? 0),
    );
    // Fallback if a card was enhanced/sealed AFTER being played earlier in the Ante (same rank+suit)
    if (!found) {
      found = deckCards.find(c => !used.has(c.instanceId) && c.rank === sp.rank && c.suit === sp.suit);
    }
    if (!found) return { ok: false, unmatchedSpec: sp, ids: matched };
    used.add(found.instanceId);
    matched.add(found.instanceId);
  }
  return { ok: true, unmatchedSpec: null, ids: matched };
}

/** Hydrate a `SimWorld` directly from a recorded BalatroBot `visible` + `tracker` snapshot. */
export function hydrateSimWorldFromSnapshot({
  visible,
  tracker = null,
  worldKey = 'w0',
  rngScope = CRN_SCOPES.TEACHER_CRN,
  unlockProfile = 'initially_unlocked',
  seenBossIds = null,
  grosMichelExtinct = false,
  playedCardSpecsThisAnte = null,
}) {
  const { state, bossId, anteTags, apiIdByInstance, nextApiId, ectoplasmPenalty } = hydrateStateFromSnapshot(visible, tracker);
  if (grosMichelExtinct && state.observed.jokerContext.status === 'known') {
    state.observed.jokerContext.value.grosMichelExtinct = knownFact(true);
  }
  let blindKind = 'small';
  // B2: Authoritative Ante reconstruction preserving Hieroglyph/Petroglyph rewinds.
  // Only advance beyond visible.ante_num when the post-Boss blind panel is genuinely stale
  // (lastCleared.kind === 'boss' AND not all 3 blinds are UPCOMING yet).
  let ante = Number.isSafeInteger(visible.ante_num) ? visible.ante_num : 1;
  if (visible.state === 'SHOP' && tracker?.lastCleared) {
    const idx = BLIND_KINDS.indexOf(tracker.lastCleared.kind);
    blindKind = BLIND_KINDS[(idx + 1) % 3];
    const allUpcoming = BLIND_KINDS.every(k => visible.blinds?.[k]?.status === 'UPCOMING');
    const staleBossPanel = tracker.lastCleared.kind === 'boss' && !allUpcoming;
    if (staleBossPanel) {
      ante = tracker.lastCleared.ante + 1;
    } else if (!Number.isSafeInteger(visible.ante_num)) {
      ante = tracker.lastCleared.ante + (tracker.lastCleared.kind === 'boss' ? 1 : 0);
    }
  } else {
    for (const k of BLIND_KINDS) {
      if (['SELECT', 'CURRENT'].includes(visible.blinds?.[k]?.status)) {
        blindKind = k;
        break;
      }
    }
  }
  const mergedSeenBosses = [...new Set([...(Array.isArray(seenBossIds) ? seenBossIds : []), bossId])];
  const world = new SimWorld({
    worldKey,
    rngScope,
    unlockProfile,
    state,
    ante,
    roundNum: Number.isSafeInteger(visible.round_num) ? visible.round_num : 0,
    currentBlindKind: blindKind,
    phase: visible.state === 'SHOP' ? 'SHOP' : 'BLIND_SELECT',
    currentAnteBossId: bossId,
    anteTags,
    seenBossIds: mergedSeenBosses,
    apiIdByInstance,
    nextApiId,
  });
  world.ectoplasmPenalty = ectoplasmPenalty ?? 0;
  world.shopIndexInRun = Math.max(visible.state === 'SHOP' ? 1 : 0, world.roundNum);
  if (visible.state === 'SHOP') {
    const shop = factVal(world.state.observed.shop);
    if (shop?.voucherOffers?.[0]) world.currentAnteVoucherOffer = structuredClone(shop.voucherOffers[0]);
    else world.currentAnteVoucherRedeemed = true;
  }
  // B1: Adopt publicly observed rotating targets from owned jokers AND shop joker offers
  adoptObservedRotatingTargets(world);
  // B4: Hydrate playedCardIdsThisAnte for The Pillar fidelity
  if (Array.isArray(playedCardSpecsThisAnte) && playedCardSpecsThisAnte.length > 0) {
    const deckCards = factVal(world.state.observed.deck)?.cards ?? [];
    const matched = matchPlayedCardSpecsToDeckIds(playedCardSpecsThisAnte, deckCards);
    if (!matched.ok && bossId === 'the_pillar') {
      throw new Error(`No se pudo reconstruir el historial de The Pillar: carta no encontrada (${JSON.stringify(matched.unmatchedSpec)}).`);
    }
    world.playedCardIdsThisAnte = matched.ids;
  }
  world.totalHandsPlayed = Number.isSafeInteger(tracker?.handsPlayed) ? tracker.handsPlayed : 0;
  world.totalUnusedDiscards = Number.isSafeInteger(tracker?.unusedDiscards) ? tracker.unusedDiscards : 0;
  return world;
}

/** Run a full or prefix-continued trajectory in `SimWorld` using exact `π₀ = A2 + P1-2A.1` logic
 * matching `audit/live-policy/sweep.mjs`. */
export async function simulateRun({
  world,
  advisor = null,
  tracker: initialTrackerArg = null,
  maxActions = 600,
  initialShopSteps = 0,
  initialShopConsUses = 0,
  initialSeenShopAdvice = null,
  stopAfterSingleBlind = false,
  fixedInitialHandIds = null,
} = {}) {
  const started = performance.now();
  const ownAdvisor = !advisor;
  const activeAdvisor = advisor ?? createInProcessAdvisor({ phaseA: 'A2' });
  let tracker = initialTrackerArg ? structuredClone(initialTrackerArg) : initialTracker(`sim-${world.worldKey}`);
  let vis = buildVisibleFromWorld(world);
  syncDeckFromBetweenRoundMultiset(tracker, vis);
  const roundBelief = createRoundBeliefTracker();
  roundBelief.observeBetweenRound(vis, tracker);

  const shopActionCounts = { all: {}, a47: {} };
  let shopSteps = Number.isSafeInteger(initialShopSteps) && initialShopSteps >= 0 ? initialShopSteps : 0;
  let shopConsUses = Number.isSafeInteger(initialShopConsUses) && initialShopConsUses >= 0 ? initialShopConsUses : 0;
  let roundConsUses = 0;
  let lastConsRound = -1;
  let verdantSellAttemptedRound = -1;
  let seenShopAdvice = new Set(Array.isArray(initialSeenShopAdvice) ? initialSeenShopAdvice : []);
  let mouthLock;
  let lastRearrangeSig = '';
  let idSeq = 1;
  let step = 0;
  let blindsCleared = 0;
  let bossesCleared = 0;
  let lastBlindResult = null;
  const p1FirstActions = [];
  const swaps = { recommended: 0, executable: 0, completed: 0, rejectedPreSell: 0, orphanSells: 0, divergences: 0 };

  const applyStep = async (decision, origin) => {
    const id = idSeq++;
    const beforeVis = vis;
    const nextTracker = advanceTracker(tracker, beforeVis, decision);

    if (beforeVis.state === 'BLIND_SELECT') {
      if (decision.method === 'skip') world.skipCurrentBlind();
      else {
        world.enterBlind({
          enteringFromShop: false,
          ...(fixedInitialHandIds && blindsCleared === 0 ? { fixedInitialHandIds } : {}),
        });
      }
    } else if (beforeVis.state === 'SELECTING_HAND') {
      world.stepInRound(decision);
    } else if (beforeVis.state === 'ROUND_EVAL') {
      const cashRes = world.cashOutRound();
      blindsCleared += 1;
      if (cashRes.cleared?.kind === 'boss') bossesCleared += 1;
      lastBlindResult = {
        won: true,
        cashoutEarned: cashRes.cashout?.earned ?? 0,
        moneyAfter: factVal(world.state.observed.money) ?? 0,
        handsLeft: beforeVis.round?.hands_left ?? 0,
        discardsLeft: beforeVis.round?.discards_left ?? 0,
        score: beforeVis.round?.chips ?? 0,
        goalReached: cashRes.goalReached,
      };
    } else if (beforeVis.state === 'SHOP') {
      world.stepShop(decision);
    } else if (beforeVis.state === 'SMODS_BOOSTER_OPENED') {
      world.stepPack(decision);
    }

    const afterVis = buildVisibleFromWorld(world);
    syncDeckFromBetweenRoundMultiset(nextTracker, afterVis);
    roundBelief.confirmAction({ actionId: id, beforeVisible: beforeVis, decision, afterVisible: afterVis, tracker: nextTracker });
    vis = afterVis;
    tracker = nextTracker;
    void origin;
    return { id };
  };

  try {
    while (++step <= maxActions) {
      if (world.won) break;
      if (world.lost || vis.state === 'GAME_OVER') {
        if (!lastBlindResult) {
          lastBlindResult = {
            won: false,
            cashoutEarned: 0,
            moneyAfter: vis.money,
            handsLeft: vis.round?.hands_left ?? 0,
            discardsLeft: vis.round?.discards_left ?? 0,
            score: vis.round?.chips ?? 0,
            goalReached: false,
          };
        }
        break;
      }
      if (stopAfterSingleBlind && blindsCleared >= 1) break;

      if (vis.state === 'BLIND_SELECT') {
        shopSteps = 0;
        shopConsUses = 0;
        seenShopAdvice = new Set();
        const kind = world.currentBlindKind;
        if (kind === 'boss' || stopAfterSingleBlind) {
          await applyStep({ method: 'select', params: {}, reason: `Sim select (${kind}).` }, 'sweep_policy');
          continue;
        }
        const advice = await activeAdvisor.consult(vis, tracker);
        const method = advice.action?.method === 'skip' ? 'skip' : 'select';
        await applyStep({ method, params: {}, reason: `Sim blind (${advice.action?.kind ?? advice.status}).` }, 'sweep_policy');
        continue;
      }

      if (vis.state === 'SELECTING_HAND') {
        if (vis.round_num !== lastConsRound) {
          lastConsRound = vis.round_num;
          roundConsUses = 0;
        }
        if (roundConsUses < 6) {
          const safeUse = planSafeConsumableUse(vis);
          if (safeUse) {
            roundConsUses++;
            await applyStep(safeUse, 'consumable_tool');
            continue;
          }
        }
        const reorder = planJokerOrder(vis, { protectDagger: false });
        const jSig = `${vis.ante_num}:${vis.round_num}:${(vis.jokers?.cards ?? []).map(j => `${j.id ?? j.key}:${j.state?.hidden ? 'H' : 'V'}`).join(',')}`;
        if (reorder && lastRearrangeSig !== jSig) {
          lastRearrangeSig = jSig;
          await applyStep(reorder, 'joker_order');
          continue;
        }
        let adapted = null;
        try { adapted = adaptLiveState(vis, tracker); } catch { /* pilot fallback */ }
        mouthLock = observedMouthLock(vis, mouthLock);
        if (verdantSellAttemptedRound !== vis.round_num) {
          const verdantSell = planVerdantLeafSell(vis, adapted, mouthLock, roundBelief.getDrawBelief());
          if (verdantSell) {
            verdantSellAttemptedRound = vis.round_num;
            await applyStep(verdantSell, 'verdant_leaf_tool');
            continue;
          }
        }
        const { result: ch } = chooseHandWithExternalTiming(
          vis, adapted, mouthLock, roundBelief.getDrawBelief(), roundBelief.getJokerBelief(),
        );
        if (roundConsUses < 6) {
          const scoringUse = planInRoundScoringConsumable(vis, ch);
          if (scoringUse) {
            roundConsUses++;
            await applyStep(scoringUse, 'consumable_tool');
            continue;
          }
        }
        if (p1FirstActions.length < 1 && vis.round?.hands_played === 0 && vis.round?.discards_used === 0) {
          p1FirstActions.push({ method: ch.method, cards: [...(ch.params?.cards ?? [])] });
        }
        await applyStep(ch, 'hand_tool');
        continue;
      }

      if (vis.state === 'ROUND_EVAL') {
        await applyStep({ method: 'cash_out', params: {}, reason: 'Sim cash_out.' }, 'hand_tool');
        continue;
      }

      if (vis.state === 'SMODS_BOOSTER_OPENED') {
        const pick = pickDeterministicPack(vis);
        await applyStep(pick, 'pack_tool');
        continue;
      }

      if (vis.state === 'SHOP') {
        if (shopConsUses < 8) {
          const safeUse = planSafeConsumableUse(vis);
          if (safeUse) {
            shopConsUses++;
            await applyStep(safeUse, 'consumable_tool');
            continue;
          }
        }

        const exitShopToBlind = async reason => {
          const preBlind = planPreBlindJokerOrder(vis);
          if (preBlind) await applyStep(preBlind, 'joker_order');
          await applyStep({ method: 'next_round', params: {}, reason }, 'sweep_policy');
        };

        const { advice } = await consultSweepShop(activeAdvisor, vis, tracker);
        const actionKind = advice.action?.kind ?? 'unavailable';
        shopActionCounts.all[actionKind] = (shopActionCounts.all[actionKind] ?? 0) + 1;
        if (vis.ante_num >= 4 && vis.ante_num <= 7) {
          shopActionCounts.a47[actionKind] = (shopActionCounts.a47[actionKind] ?? 0) + 1;
        }

        const sig = advice.action?.method === 'swap'
          ? `${advice.status}:swap:${advice.action.sell?.id ?? ''}:${advice.action.buy?.id ?? ''}`
          : `${advice.status}:${advice.action?.kind ?? ''}:${advice.action?.area ?? ''}:${advice.action?.id ?? ''}`;

        const remainingShopSteps = Math.max(0, 10 - shopSteps);
        let adaptedForSwap = null;
        if (advice.action?.method === 'swap') {
          swaps.recommended++;
          try { adaptedForSwap = adaptLiveState(vis, tracker, { phaseA: activeAdvisor.phaseA }).state; } catch { /* ignore */ }
        }
        const mapped = mapAdvisorShopAction(advice, vis, { remainingShopSteps, adaptedState: adaptedForSwap });
        if (advice.action?.method === 'swap') {
          if (mapped) swaps.executable++;
          else swaps.rejectedPreSell++;
        }
        const isLoop = mapped && mapped.method !== 'reroll' && mapped.method !== 'next_round' && seenShopAdvice.has(sig);
        if (!mapped || isLoop || ++shopSteps > 10) {
          await exitShopToBlind('Sim salida de tienda.');
          continue;
        }
        seenShopAdvice.add(sig);
        if (mapped.method === 'next_round') {
          await exitShopToBlind('Sim Advisor hold.');
          continue;
        }
        if (mapped.method === 'swap') {
          await executeStructuredSwap({
            mapped,
            title: advice.advice?.shop?.title ?? '',
            execStep: applyStep,
            getVisible: () => vis,
            getTracker: () => tracker,
            phaseA: activeAdvisor.phaseA,
            writeRow: null,
            anomalies: [],
            step,
            swaps,
          });
          shopSteps++;
          continue;
        }
        const beforeConsIds = new Set((vis.consumables?.cards ?? []).map(c => c.id));
        await applyStep({ method: mapped.method, params: mapped.params, reason: `Sim Advisor: ${actionKind}.` }, 'sweep_policy');
        if (mapped.followUpUse && vis.state === 'SHOP') {
          const afterCons = vis.consumables?.cards ?? [];
          const newIdx = afterCons.findIndex(c => !beforeConsIds.has(c.id));
          if (newIdx >= 0 && (afterCons[newIdx].set === 'PLANET' || INSTANT_TAROTS.has(afterCons[newIdx].key))) {
            await applyStep({ method: 'use', params: { consumable: newIdx }, reason: `Sim buy_use: ${afterCons[newIdx].key}.` }, 'sweep_policy');
          }
        }
        continue;
      }

      break;
    }
  } finally {
    if (ownAdvisor) await activeAdvisor.close();
  }

  return {
    worldKey: world.worldKey,
    rngScope: world.rngScope,
    outcome: world.won ? 'won' : world.lost ? 'lost' : 'aborted',
    won: Boolean(world.won),
    survivedNextBlind: Boolean(world.won || blindsCleared >= 1),
    survivedNextBoss: Boolean(world.won || bossesCleared >= 1),
    blindsCleared,
    bossesCleared,
    finalAnte: world.ante,
    finalRound: world.roundNum,
    finalMoney: factVal(world.state.observed.money) ?? 0,
    lastBlindResult,
    p1FirstAction: p1FirstActions[0] ?? null,
    shopActionCounts,
    swaps,
    steps: step,
    elapsedMs: Math.round((performance.now() - started) * 10) / 10,
  };
}
