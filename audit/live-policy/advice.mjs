/** Read-only bridge from visible BalatroBot observations to local Advisor advice. */
import { createHash } from 'node:crypto';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { ALL_JOKER_FACTS } from '../../dist/src/catalog/all-joker-facts.js';
import { blindRequirement } from '../../dist/src/catalog/blinds.js';
import { BOSS_CATALOG } from '../../dist/src/catalog/bosses.js';
import { validateCurrentState } from '../../dist/src/state/validation.js';
import { resolvePhaseAConfig } from '../../dist/src/advisor/shadow22/contract.js';
import {
  ACTIVE_SHOP_POLICY_PROFILE,
  buildSelectiveSimOptionsForProfile,
  compactSelectiveSimTelemetry,
  resolveModelForShopPolicyProfile,
  resolveShopPolicyProfile,
} from '../../dist/src/advisor/shop-policy-profile.js';
import { reconcilePublicCounters } from '../../dist/src/advisor/shadow22/public-state.js';
import { buildStructuredShopPlan } from '../../dist/src/advisor/shadow22/actions.js';
import { SHADOW22_TARGET_UNLOCK_PROFILE } from '../../dist/src/advisor/shadow22/pool.js';
import {
  assessShopShadow22Dp,
  SHADOW22_DP_DEFAULT_MARGIN_TAU,
  SHADOW22_DP_DEFAULT_STOCHASTIC_M,
  SHADOW22_DP_POLICY_VERSION,
} from '../../dist/src/advisor/shadow22/search-d1.js';
import { adaptVisibleState, projectBetweenRoundDeckMultiset } from '../../tools/playtest-visible-state.mjs';
import { matchHandToDeckInstanceIds } from './deck-tracker.mjs';
import { extractBalatroBotPublicCounters } from './public-counters-adapter.mjs';
import {
  buildExploratoryShopRecommendation,
  evaluateTargetedExploration,
  resolveExploreMode,
} from '../training/shadow22/targeted-explore.mjs';

const value = fact => fact?.status === 'known' ? fact.value : undefined;
const known = value => ({ status:'known', source:'manual', value });
const allowed = ['state','ante_num','round_num','won','money','deck','stake','round','hand','jokers',
  'consumables','used_vouchers','blinds','shop','vouchers','packs','pack'];
const handFields = ['chips','mult','level','played','played_this_round'];
const blindKinds = ['small','big','boss'];
const BOSS_BY_NAME_EN = new Map(BOSS_CATALOG.map(b => [b.nameEn.toLowerCase(), b.id]));

function extractDpVisibleContext(visible, tracker) {
  if (visible?.state !== 'SHOP') return null;
  const origin = tracker?.lastCleared;
  const nextKind = origin && blindKinds.includes(origin.kind)
    ? blindKinds[(blindKinds.indexOf(origin.kind) + 1) % 3]
    : currentBlind(visible);
  const expectedAnte = origin && Number.isSafeInteger(origin.ante)
    ? origin.ante + Number(origin.kind === 'boss')
    : visible.ante_num;
  const staleBossPanel = Boolean(
    origin?.kind === 'boss'
    && (visible.ante_num !== expectedAnte || !blindKinds.every(k => visible.blinds?.[k]?.status === 'UPCOMING')),
  );
  if (staleBossPanel) return null;
  const bossName = String(visible.blinds?.boss?.name ?? '').trim().toLowerCase();
  const visibleBossId = BOSS_BY_NAME_EN.get(bossName);
  const bossScore = visible.blinds?.boss?.score;
  const nextScore = nextKind ? visible.blinds?.[nextKind]?.score : undefined;
  return {
    ...(Number.isSafeInteger(visible.ante_num) ? { visibleAnte: visible.ante_num } : {}),
    ...(Number.isFinite(nextScore) && nextScore > 0 ? { visibleNextBlindTarget: nextScore } : {}),
    ...(visibleBossId ? { visibleBossId } : {}),
    ...(Number.isFinite(bossScore) && bossScore > 0 ? { visibleBossTarget: bossScore } : {}),
  };
}

export function visibleState(raw) {
  const result = Object.fromEntries(allowed.filter(key => raw[key] !== undefined)
    .map(key => [key, structuredClone(raw[key])]));
  for (const area of ['hand','jokers','shop','vouchers','packs','consumables','pack']) {
    if (!Array.isArray(result[area]?.cards)) continue;
    result[area].cards = result[area].cards.map(card => card.state?.hidden
      ? { id:card.id,state:{ hidden:true } } : card);
  }
  result.hands = Object.fromEntries(Object.entries(raw.hands ?? {}).map(([name, hand]) => [
    name, Object.fromEntries(handFields.filter(key => hand[key] !== undefined).map(key => [key, hand[key]])),
  ]));
  const deckMultiset = projectBetweenRoundDeckMultiset(raw);
  if (deckMultiset) result.deckMultiset = deckMultiset;
  return result;
}

function currentBlind(visible) {
  return blindKinds.find(kind => ['SELECT','CURRENT'].includes(visible.blinds?.[kind]?.status));
}

export function adaptLiveState(input, tracker, options = {}) {
  const phaseA = resolvePhaseAConfig(options.phaseA ?? (options.recoverCounters !== undefined || options.structuredSwaps !== undefined || options.shopCal2B !== undefined ? options : undefined));
  const visible = visibleState(input);
  let ante = visible.ante_num;
  let blindKind = currentBlind(visible);
  let staleBossPanel = false;
  let scenarioUnavailable = false;
  const usedVouchers = Array.isArray(visible.used_vouchers)
    ? visible.used_vouchers
    : Object.keys(visible.used_vouchers ?? {});
  const hasAnteReduceVoucher = usedVouchers.includes('v_hieroglyph') || usedVouchers.includes('v_petroglyph');
  if (visible.state === 'SHOP') {
    const origin = tracker.lastCleared;
    if (!origin || !blindKinds.includes(origin.kind) || !Number.isSafeInteger(origin.ante)) {
      throw new Error('La tienda necesita la ciega ganada anterior, con ante y clase.');
    }
    blindKind = blindKinds[(blindKinds.indexOf(origin.kind)+1)%3];
    const derivedAnte = origin.ante + Number(origin.kind === 'boss');
    ante = derivedAnte;
    const liveNextBlind = visible.blinds?.[blindKind];
    const liveBossId = blindKind === 'boss'
      ? (BOSS_BY_NAME_EN.get(String(liveNextBlind?.name ?? '').trim().toLowerCase()) ?? 'unknown')
      : 'none';
    const expectedLiveReq = Number.isSafeInteger(visible.ante_num) && visible.ante_num >= 1
      ? blindRequirement(visible.ante_num, blindKind, liveBossId, 'blue')
      : { ok: false };
    const liveNextMatchesAnte = !expectedLiveReq.ok || liveNextBlind?.score === expectedLiveReq.target;
    const liveNextValid = Boolean(
      liveNextBlind
      && ['UPCOMING', 'SELECT'].includes(liveNextBlind.status)
      && Number.isFinite(liveNextBlind.score)
      && liveNextBlind.score > 0
      && liveNextMatchesAnte,
    );
    if (origin.kind === 'boss') {
      const allUpcoming = blindKinds.every(kind => visible.blinds?.[kind]?.status === 'UPCOMING');
      if (hasAnteReduceVoucher && Number.isSafeInteger(visible.ante_num) && visible.ante_num < derivedAnte) {
        if (allUpcoming && liveNextValid) {
          // Post-Boss Hieroglyph/Petroglyph: trust refreshed live panel instead of calibrating against old Ante.
          ante = visible.ante_num;
        } else {
          ante = visible.ante_num;
          scenarioUnavailable = true;
          visible.blinds = {};
        }
      } else if (visible.ante_num !== derivedAnte || !allUpcoming) {
        staleBossPanel = true;
        visible.blinds = {};
      }
    } else if (Number.isSafeInteger(visible.ante_num) && visible.ante_num !== derivedAnte) {
      // Mid-Ante Hieroglyph/Petroglyph (or Ante shift): reconstruct from live panel when consistent, else mark unavailable.
      if (liveNextValid) {
        ante = visible.ante_num;
      } else {
        ante = visible.ante_num;
        scenarioUnavailable = true;
        visible.blinds = {};
      }
    }
  }
  if (!blindKind) throw new Error('Falta la ciega activa en la observación.');
  if (visible.state === 'BLIND_SELECT' && visible.blinds[blindKind]?.tag_name === 'Speed Tag') {
    visible.blinds[blindKind].tag_name = 'Skip Tag'; // Base-game key tag_skip.
  }
  const projection = adaptVisibleState(visible,{...tracker,ante,blindKind});
  const { state, limitations } = projection;
  const context = value(state.observed.jokerContext);
  if (visible.state === 'SHOP') {
    if (Number.isSafeInteger(visible.round?.reroll_cost)) {
      context.visibleRerollCost = known(visible.round.reroll_cost);
    }
    const shop = value(state.observed.shop);
    for (const offer of [...shop.cardOffers,...(shop.packOffers ?? [])]) {
      if (value(offer.price)===0) offer.couponed = true;
    }
  }
  if (staleBossPanel) limitations.push('Se descartó el panel antiguo tras ganar al jefe; la Pequeña siguiente se deriva del perfil.');
  if (scenarioUnavailable) {
    limitations.push('El panel de ciegas tras cambio de Ante (Hieroglyph/Petroglyph) es inconsistente; escenario marcado no disponible.');
    if (state.observed.nextBlind.status === 'known') {
      state.observed.nextBlind.value.target = {
        status: 'unknown',
        reason: 'Meta no verificada tras cambio de Ante (Hieroglyph/Petroglyph); no se calibra contra meta vieja ni preset.',
      };
    }
    state.observed.visibleBoss = {
      status: 'unknown',
      reason: 'Jefe no verificado tras cambio de Ante (Hieroglyph/Petroglyph).',
    };
  }
  if (Array.isArray(tracker.deckCards) && !visible.deckMultiset) {
    if (state.phase === 'in_round') {
      const handCards = visible.hand?.cards ?? [];
      if (handCards.some(card => card.state?.hidden)) {
        state.observed.deck = known({cards:structuredClone(tracker.deckCards)});
        limitations.push('El mazo modificado procede del registro de acciones visibles facilitado para la sesión.');
      } else {
        const matchedHeldIds = matchHandToDeckInstanceIds(handCards, tracker.deckCards);
        if (matchedHeldIds) {
          state.observed.deck = known({cards:structuredClone(tracker.deckCards)});
          state.phaseData.heldCardIds = known(matchedHeldIds);
          limitations.push('El mazo modificado procede del registro de acciones visibles facilitado para la sesión.');
        } else {
          state.observed.deck = { status:'unknown', reason:'La mano visible diverge del mazo incremental observado; se omite para preservar H1.' };
        }
      }
    } else {
      state.observed.deck = known({cards:structuredClone(tracker.deckCards)});
      limitations.push('El mazo modificado procede del registro de acciones visibles facilitado para la sesión.');
    }
  }
  if (state.phase==='blind_select') {
    const totals = {};
    if (Number.isSafeInteger(tracker.handsPlayed)) totals.handsPlayed = known(tracker.handsPlayed);
    if (Number.isSafeInteger(tracker.unusedDiscards)) totals.unusedDiscards = known(tracker.unusedDiscards);
    for (const key of ['handsPlayed','unusedDiscards']) {
      totals[key] ??= { status:'unknown',reason:'La sesión no suministró el acumulado confirmado.' };
    }
    state.skipTagTotals = totals;
  }
  const roster = value(state.observed.jokers) ?? [];
  const rawJokersById = new Map((visible.jokers?.cards ?? []).filter(c => !c?.state?.hidden && Number.isSafeInteger(c?.id)).map(c => [c.id, c]));
  for (const joker of roster) {
    const cardId = Number(joker.instanceId.slice('api-joker-'.length));
    for (const [key, counter] of Object.entries(tracker.jokerCounters?.[cardId] ?? {})) {
      if (Number.isSafeInteger(counter) && Object.hasOwn(joker.counters,key)) joker.counters[key] = known(counter);
    }
    if (!phaseA.recoverCounters) {
      // Exact 7f41dd1 A0 control behavior: only Ramen + Ancient public tooltip conciliation.
      const rawCard = rawJokersById.get(cardId);
      const eff = String(rawCard?.value?.effect ?? '');
      if (eff) {
        if (joker.catalogId === 'ramen' && joker.counters.x100?.status !== 'known') {
          const m = /^X(\d+(?:\.\d+)?)\s+Mult\b/i.exec(eff) ?? /Currently\s+X(\d+(?:\.\d+)?)\s+Mult/i.exec(eff);
          if (m) {
            const x100 = Math.round(Number(m[1]) * 100);
            if (Number.isSafeInteger(x100) && x100 >= 101 && x100 <= 200) joker.counters.x100 = known(x100);
          }
        } else if (joker.catalogId === 'ancient' && joker.counters.suit?.status !== 'known') {
          const suitIdx = /\bSpades?\b/i.test(eff) ? 0 : /\bHearts?\b/i.test(eff) ? 1 : /\bDiamonds?\b/i.test(eff) ? 2 : /\bClubs?\b/i.test(eff) ? 3 : -1;
          if (suitIdx >= 0) joker.counters.suit = known(suitIdx);
        }
      }
    }
  }
  let finalState = state;
  let counterRecovery = null;
  if (phaseA.recoverCounters) {
    const publicObs = extractBalatroBotPublicCounters(visible, roster);
    const reconciled = reconcilePublicCounters(state, publicObs);
    finalState = reconciled.state;
    counterRecovery = reconciled.report;
  }
  const validated = validateCurrentState(finalState);
  if (!validated.ok) throw new Error('Proyección inválida: '+JSON.stringify(validated.errors));
  return {...projection,state:validated.value,phaseA,counterRecovery,scenarioUnavailable};
}

function sourceChoice(offerId) {
  const match = /^api-(card|voucher|pack|joker|consumable)-(\d+)$/.exec(offerId ?? '');
  return match ? { offerId, area:match[1], id:Number(match[2]) } : {};
}

function shopAction(state, shop, structuredPlan = null) {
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
      return {
        kind: 'sell_joker',
        method: 'sell',
        ...sourceChoice(structuredPlan.sellInstanceId),
        plan: structuredPlan,
      };
    }
    if (structuredPlan.actionKind === 'open_pack' && structuredPlan.offerId) {
      return { kind: 'pack', method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
    }
    if ((structuredPlan.actionKind === 'buy_use_planet' || structuredPlan.actionKind === 'buy_use_tarot') && structuredPlan.offerId) {
      return { kind: 'buy_use', method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
    }
    if ((structuredPlan.actionKind === 'buy_joker' || structuredPlan.actionKind === 'buy_voucher' || structuredPlan.actionKind === 'buy_playing_card' || structuredPlan.actionKind === 'buy_consumable') && structuredPlan.offerId) {
      return { kind: structuredPlan.actionKind, method: 'buy', ...sourceChoice(structuredPlan.offerId), plan: structuredPlan };
    }
  }
  if (!shop) return { kind:'unavailable',method:null };
  if (shop.kind==='hold') return { kind:'hold',method:'next_round' };
  if (shop.kind==='reroll') return { kind:'reroll',method:'reroll' };
  if (shop.kind==='compare') return { kind:'compare',method:null };
  if (shop.kind==='pack') return { kind:'pack',method:'buy',...sourceChoice(shop.offerId) };
  if (shop.kind==='buy') return { kind:'buy_'+shop.offerKind,method:'buy',...sourceChoice(shop.offerId) };
  const [first] = shop.title.split(' → ');
  if (first==='Renueva la tienda') return { kind:'reroll',method:'reroll' };
  if (shop.visiblePurchase) {
    const { offerId,kind } = shop.visiblePurchase;
    return { kind:first.startsWith('Compra y usa ')?'buy_use':'buy_'+kind,method:'buy',...sourceChoice(offerId) };
  }
  if (first.startsWith('Vende ')) {
    const label = first.slice(6);
    const candidates = (value(state.observed.jokers) ?? [])
      .filter(joker => ALL_JOKER_FACTS[joker.catalogId]?.name===label || joker.catalogId===label);
    if (candidates.length===1) return { kind:'sell_joker',method:'sell',...sourceChoice(candidates[0].instanceId) };
  }
  return { kind:'unmapped_plan',method:null,first };
}

function compactEstimate(estimate) {
  if (!estimate) return null;
  const { trials:_trials,...summary } = estimate;
  return summary;
}

function deterministicUnitFloat(seedText) {
  const hex = createHash('sha256').update(seedText).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 0x100000000;
}

function pickEpsilonCandidate(shadow, state, epsilon, stepSalt) {
  if (!(epsilon > 0) || !Array.isArray(shadow.ranked) || shadow.ranked.length < 2) return null;
  const u = deterministicUnitFloat(`eps:${state.runId}:${state.revision}:${stepSalt}`);
  if (u >= epsilon) return null;
  // Never explore suicidal overrides (skipping a $0 pack, selling Astronomer with free offers, or selling unknown-counter scalers).
  const hasFreePack = shadow.ranked.some(r => r.candidate.action.kind === 'open_pack' && r.candidate.action.metadata.isFree);
  const safePool = shadow.ranked.filter(r => {
    const a = r.candidate.action;
    if (hasFreePack && a.kind === 'hold') return false;
    if (a.metadata.sellsAstronomer && hasFreePack) return false;
    if ((r.features?.values?.sellsUnknownCounterScaler ?? 0) > 0) return false;
    return true;
  }).slice(0, 3);
  if (safePool.length < 2) return null;
  // Pick among runner-ups (index 1..safePool.length-1) so exploration actually produces counterfactual diversity.
  const idx = 1 + Math.floor(deterministicUnitFloat(`pick:${state.runId}:${state.revision}:${stepSalt}`) * (safePool.length - 1));
  return safePool[idx] ?? null;
}

async function workerLoop() {
  const { assessRunWithShopPlans,cachedRunEstimator,LEGACY_MC_SHOP_POLICY_VERSION,LEGACY_UTILITY_SHOP_POLICY_VERSION,RUN_DIAGNOSIS_POLICY } = await import('../../dist/src/advisor/run-diagnosis.js');
  const {
    assessShopWithSelectiveSim,
    buildDecisionAuditTrace,
    buildShopStateBaseKey,
    evaluateSubsetShopRetry,
  } = await import('../../dist/src/advisor/selective-sim.js');
  const { SHADOW_POLICY_VERSION } = await import('../../dist/src/advisor/utility-policy.js');
  const { UTILITY_MODEL_V2_1_BT } = await import('../../dist/src/advisor/models/utility-v2.1-bt.js');
  const { UTILITY_MODEL_V2_2 } = await import('../../dist/src/advisor/models/utility-v2.2.js');
  const { guideBlindChoice } = await import('../../dist/src/advisor/blind-guidance.js');
  const { estimateBlindSurvival } = await import('../../dist/src/advisor/next-blind-survival.js');
  const shopEstimate = cachedRunEstimator();
  const fastMcCache = new Map();
  let lastShopEval = null;
  let shopCallSeq = 0;

  const hasFreeOffer = st => {
    const shopVal = st.observed.shop?.status === 'known' ? st.observed.shop.value : null;
    return Boolean(
      shopVal?.packOffers?.some(p => value(p.price) === 0)
      || shopVal?.cardOffers?.some(c => value(c.price) === 0),
    );
  };
  parentPort.on('message',({state,watchdogMs,policyMode,epsilon,phaseA,b2Flags,detailedTelemetry,exploreMode,exploreContext,dpOptions,selectiveSimBudgetMs})=>{
    try {
      const resolvedProfile = resolveShopPolicyProfile({
        policy: policyMode,
        phaseA,
        ...(b2Flags ? { b2Flags } : {}),
        consumer: 'sweep',
      });
      const resolvedPhaseA = resolvedProfile.phaseA;
      const resolvedExploreMode = resolveExploreMode(exploreContext?.disabled ? 'none' : exploreMode);
      if (state.phase==='shop') {
        shopCallSeq++;
        if (policyMode === SHADOW22_DP_POLICY_VERSION) {
          const vhRaw = dpOptions?.visitHistory ?? null;
          const visitHistory = vhRaw
            ? {
                ...(Number.isSafeInteger(vhRaw.remainingShopSteps) ? { remainingShopSteps: vhRaw.remainingShopSteps } : {}),
                ...(Array.isArray(vhRaw.seenStateActionKeys) ? { seenStateActionKeys: new Set(vhRaw.seenStateActionKeys) } : {}),
                ...(Array.isArray(vhRaw.soldJokerCatalogIds) ? { soldJokerCatalogIds: new Set(vhRaw.soldJokerCatalogIds) } : {}),
                ...(Array.isArray(vhRaw.boughtJokerCatalogIds) ? { boughtJokerCatalogIds: new Set(vhRaw.boughtJokerCatalogIds) } : {}),
                ...(Number.isSafeInteger(vhRaw.rerollsInVisit) ? { rerollsInVisit: vhRaw.rerollsInVisit } : {}),
              }
            : undefined;
          const dp = assessShopShadow22Dp(state, {
            unlockProfile: SHADOW22_TARGET_UNLOCK_PROFILE,
            marginTau: Number.isFinite(dpOptions?.marginTau) ? dpOptions.marginTau : SHADOW22_DP_DEFAULT_MARGIN_TAU,
            stochasticSamplesM: Number.isSafeInteger(dpOptions?.stochasticSamplesM) && dpOptions.stochasticSamplesM > 0
              ? dpOptions.stochasticSamplesM
              : SHADOW22_DP_DEFAULT_STOCHASTIC_M,
            ...(dpOptions?.visibleContext ?? {}),
            ...(visitHistory ? { visitHistory } : {}),
          });
          const pi0Cand = dp.candidates.find(c => c.isPi0);
          const advice = {
            diagnosis: { priority: null, reason: dp.shop.reason, next: null, later: null, limitations: [] },
            shop: dp.shop,
            structuredPlan: dp.structuredPlan,
            shadow: {
              regime: dp.regime,
              uncertainty: dp.pi0Assessment.uncertainty,
              modelVersion: dp.modelVersion,
              phaseA: resolvedPhaseA,
              selectedActionKind: dp.selectedAction.kind,
              pi0ActionKind: pi0Cand?.action.kind ?? dp.pi0Assessment.selectedAction.kind,
              switchedFromPi0: dp.switchedFromPi0,
              pi0Value: dp.pi0Value,
              chosenValue: dp.chosenValue,
              deltaValueOverPi0: dp.deltaValueOverPi0,
              marginTau: dp.marginTau,
              stochasticSamplesM: dp.stochasticSamplesM,
              visitStateActionKey: dp.visitStateActionKey,
              guardrail: dp.guardrail,
              domainGuard: dp.domainGuard,
              dpTiming: dp.timing,
              exploredActionId: null,
              selectiveSim: {
                engine: 'fast-mc',
                triggered: dp.pi0Assessment.selectiveSim.triggered,
                simulatedCount: dp.pi0Assessment.selectiveSim.simulatedActionIds.length,
                baseWinRate: dp.pi0Assessment.selectiveSim.baseWinRate,
                elapsedMs: dp.pi0Assessment.selectiveSim.elapsedMs,
                budgetExhausted: dp.pi0Assessment.selectiveSim.budgetExhausted,
              },
            },
          };
          parentPort.postMessage({
            status: 'ready',
            policy: SHADOW22_DP_POLICY_VERSION,
            action: shopAction(state, dp.shop, dp.structuredPlan),
            advice,
          });
          return;
        }
        if (policyMode==='utility-2.1-mc' || policyMode==='utility-b2-dev' || policyMode==='utility-2.1-mc-a0' || policyMode==='utility-2.1-bt' || policyMode==='shadow-2.2' || policyMode==='shadow-2.0') {
          const is22 = resolvedProfile.id==='shadow-2.2';
          const isB2Dev = resolvedProfile.id==='utility-b2-dev';
          const is21Mc = resolvedProfile.id==='utility-2.1-mc' || resolvedProfile.id==='utility-2.1-mc-a0' || isB2Dev;
          const is21 = resolvedProfile.id==='utility-2.1-bt' || is21Mc;
          const strictObservedCounters = resolvedProfile.strictObservedCounters;
          const curShop = state.observed.shop?.status === 'known' ? state.observed.shop.value : null;
          const curCardOfferIds = new Set((curShop?.cardOffers ?? []).map(c => c.offerId));
          const curHasFree = hasFreeOffer(state);
          const extraKey = JSON.stringify(resolvedProfile.b2Flags);
          const maybeSubset = Boolean(
            lastShopEval
            && lastShopEval.profileId === resolvedProfile.id
            && lastShopEval.arm === resolvedPhaseA.arm
            && lastShopEval.extraKey === extraKey
            && lastShopEval.hasFree === curHasFree
            && curCardOfferIds.size < lastShopEval.cardOfferIds.size
            && [...curCardOfferIds].every(id => lastShopEval.cardOfferIds.has(id)),
          );
          let shadow = null;
          if (maybeSubset) {
            if (lastShopEval.baseKey === null) {
              lastShopEval.baseKey = buildShopStateBaseKey(lastShopEval.state, lastShopEval.profileId, lastShopEval.arm, lastShopEval.extraKey);
            }
            const curBaseKey = buildShopStateBaseKey(state, resolvedProfile.id, resolvedPhaseA.arm, extraKey);
            if (curBaseKey === lastShopEval.baseKey) {
              const profileOpts = buildSelectiveSimOptionsForProfile(resolvedProfile, { estimate: shopEstimate });
              const { selectiveSim: _unusedSim, ...shadowBaseOpts } = profileOpts;
              const retryBudget = Number.isFinite(selectiveSimBudgetMs)
                ? Math.max(0, selectiveSimBudgetMs)
                : resolvedProfile.selectiveSimDefaults.budgetMs;
              shadow = evaluateSubsetShopRetry(lastShopEval.shadow, state, shadowBaseOpts, {
                maxCandidates: resolvedProfile.selectiveSimDefaults.maxCandidates,
                samples: resolvedProfile.selectiveSimDefaults.samples,
                budgetMs: retryBudget,
                isFastMc: is21Mc,
                prevState: lastShopEval.state,
                fastMcCache,
              });
            }
          }
          if (!shadow) {
            const freshOpts = buildSelectiveSimOptionsForProfile(resolvedProfile, {
              estimate: shopEstimate,
              fastMcCache,
              ...(Number.isFinite(selectiveSimBudgetMs) ? { timeBudgetMs: selectiveSimBudgetMs } : {}),
            });
            if (Number.isFinite(selectiveSimBudgetMs) && freshOpts.selectiveSim && typeof freshOpts.selectiveSim === 'object') {
              freshOpts.selectiveSim = { ...freshOpts.selectiveSim, budgetMs: Math.max(0, selectiveSimBudgetMs) };
            }
            shadow = assessShopWithSelectiveSim(state, freshOpts);
            lastShopEval = {
              state,
              profileId: resolvedProfile.id,
              arm: resolvedPhaseA.arm,
              extraKey,
              baseKey: null,
              hasFree: curHasFree,
              cardOfferIds: curCardOfferIds,
              shadow,
            };
          }
          let chosenShop = shadow.shop;
          let chosenAction = shadow.selectedAction;
          let chosenEntry = shadow.ranked.find(r => r.candidate.action.actionId === shadow.selectedAction.actionId) ?? null;
          let exploredActionId = null;
          let targetedExploration = null;
          if ((is21 || is22) && resolvedExploreMode === 'targeted') {
            const targeted = evaluateTargetedExploration(shadow, state, {
              exploreMode: resolvedExploreMode,
              ...(exploreContext ?? {}),
              strictObservedCounters,
            });
            targetedExploration = targeted?.exploration ?? null;
            if (targeted?.entry) {
              const act = targeted.entry.candidate.action;
              chosenAction = act;
              chosenEntry = targeted.entry;
              exploredActionId = act.actionId;
              chosenShop = buildExploratoryShopRecommendation(
                act,
                targeted.exploration.triggerKind,
                targeted.exploration.propensity,
              );
            }
          } else {
            const explored = (is21 || is22) ? pickEpsilonCandidate(shadow, state, Number(epsilon) || 0, shopCallSeq) : null;
            if (explored) {
              const act = explored.candidate.action;
              chosenAction = act;
              chosenEntry = explored;
              exploredActionId = act.actionId;
              if (act.kind === 'hold') chosenShop = { kind: 'hold', reason: `ε-exploración: ${act.steps.join(' → ')}` };
              else if (act.kind === 'reroll') chosenShop = { kind: 'reroll', reason: `ε-exploración: ${act.steps.join(' → ')}` };
              else if (act.kind === 'open_pack' && act.offerId) chosenShop = { kind: 'pack', offerId: act.offerId, ...(act.metadata.isFree ? { free: true, basis: 'free' } : { basis: 'pool_ev' }), reason: `ε-exploración: ${act.steps.join(' → ')}` };
              else if ((act.kind === 'buy_joker' || act.kind === 'buy_voucher' || act.kind === 'buy_playing_card') && act.offerId) {
                const offerKind = act.kind === 'buy_joker' ? 'joker' : act.kind === 'buy_voucher' ? 'voucher' : 'playing_card';
                chosenShop = { kind: 'buy', offerKind, offerId: act.offerId, moneyAfter: act.moneyAfter ?? 0, reason: `ε-exploración: ${act.steps.join(' → ')}` };
              } else if ((act.kind === 'buy_use_planet' || act.kind === 'buy_use_tarot' || act.kind === 'buy_consumable') && act.offerId) {
                chosenShop = { kind: 'plan', title: act.steps.join(' → '), moneyAfter: act.moneyAfter, partial: false, reason: `ε-exploración: ${act.steps.join(' → ')}`, visiblePurchase: { offerId: act.offerId, kind: 'consumable' } };
              } else {
                chosenShop = { kind: 'plan', title: act.steps.join(' → '), moneyAfter: act.moneyAfter, partial: false, reason: `ε-exploración: ${act.steps.join(' → ')}` };
              }
            }
          }
          const structuredPlan = resolvedPhaseA.structuredSwaps && chosenAction
            ? buildStructuredShopPlan(chosenAction, {
                soldCatalogId: chosenEntry?.candidate?.soldJokerCatalogId,
                boughtCatalogId: chosenEntry?.candidate?.boughtJokerCatalogId,
              })
            : null;
          const baseTag = is22 ? 'shadow-utility-2.2' : isB2Dev ? 'utility-b2-dev' : is21Mc ? LEGACY_MC_SHOP_POLICY_VERSION : is21 ? LEGACY_UTILITY_SHOP_POLICY_VERSION : SHADOW_POLICY_VERSION;
          const policyTag = (is21 || is22) && resolvedExploreMode === 'targeted'
            ? `${baseTag}-expT`
            : (is21 || is22) && Number(epsilon) > 0
              ? `${baseTag}-eps${epsilon}`
              : baseTag;
          const auditTrace = detailedTelemetry
            ? buildDecisionAuditTrace(state, shadow, {
                model: resolveModelForShopPolicyProfile(resolvedProfile),
                calibrated: resolvedProfile.calibrated,
                mcRegime: resolvedProfile.mcRegime,
                shop2B: resolvedProfile.shop2B,
                nextBlindScenario: resolvedProfile.b2Flags.nextBlindScenario,
                continuousDeficit: resolvedProfile.b2Flags.continuousDeficit,
                swapOpportunityCost: resolvedProfile.b2Flags.swapOpportunityCost,
                cashOnce: resolvedProfile.b2Flags.cashOnce,
                revealContinuation: resolvedProfile.b2Flags.revealContinuation,
              })
            : null;
          const advice = {
            diagnosis: { priority: null, reason: chosenShop.reason, next: null, later: null, limitations: [] },
            shop: chosenShop,
            ...(structuredPlan ? { structuredPlan } : {}),
            shadow: {
              regime: shadow.regime,
              uncertainty: shadow.uncertainty,
              modelVersion: shadow.modelVersion,
              policyProfile: resolvedProfile,
              phaseA: resolvedPhaseA,
              selectedActionKind: chosenAction?.kind ?? null,
              selectedActionId: chosenAction?.actionId ?? null,
              exploredActionId,
              ...(targetedExploration ? { exploration: targetedExploration } : {}),
              selectiveSim: compactSelectiveSimTelemetry(shadow.selectiveSim, is21Mc ? 'fast-mc' : 'legacy'),
              ...(auditTrace ? { auditTrace } : {}),
            },
          };
          parentPort.postMessage({status:'ready',policy:policyTag,action:shopAction(state,chosenShop,structuredPlan),advice});
          return;
        }
        const advice = assessRunWithShopPlans(state,shopEstimate,10_000);
        parentPort.postMessage({status:'ready',policy:RUN_DIAGNOSIS_POLICY,action:shopAction(state,advice.shop),advice});
        return;
      }
      const response = guideBlindChoice(state,{},(projected,context)=>{
        const started = performance.now();
        const estimate = context==='boss' ? estimateBlindSurvival(projected,{sampling:'adaptive'}) : estimateBlindSurvival(projected);
        return performance.now()-started<watchdogMs ? estimate
          : {status:'unavailable',reason:'La estimación de puntuación excedió el plazo del navegador.'};
      });
      if (!response.ok) {
        parentPort.postMessage({status:'unavailable',errors:response.errors,action:null}); return;
      }
      const advice = response.value;
      const { recommendation,policyVersion:policy } = advice;
      parentPort.postMessage({status:'ready',policy,action:{kind:recommendation.preferred??recommendation.status,
        method:recommendation.preferred==='play'?'select':recommendation.preferred},advice:{
        ...advice,binding:undefined,stateToken:undefined,optionsToken:undefined,
        nextBlindEstimate:compactEstimate(advice.nextBlindEstimate),bossEstimate:compactEstimate(advice.bossEstimate),
      }});
    } catch (error) {
      parentPort.postMessage({status:'unavailable',error:String(error),action:null});
    }
  });
}

/** One session, sequential requests. A stalled Advisor never advances the game. */
export function createLiveAdvisor(options = {}) {
  const policyMode = options.policy ?? ACTIVE_SHOP_POLICY_PROFILE.id;
  const epsilon = Number(options.epsilon) || 0;
  const exploreMode = resolveExploreMode(options.exploreMode);
  if (exploreMode !== 'none' && epsilon > 0) {
    throw new Error('No se puede combinar exploreMode="targeted" con epsilon > 0.');
  }
  const hasExplicitPhaseA = Boolean(
    options.phaseA
    || options.arm !== undefined
    || options.recoverCounters !== undefined
    || options.structuredSwaps !== undefined
    || options.shopCal2B !== undefined
    || options.shop2B !== undefined,
  );
  // Active utility-b2-dev shares the promoted A2-2b profile with browser (`shop-policy-profile.ts`);
  // explicit phaseA arms and historical rollback profiles remain strictly isolated.
  const b2Flags = options.b2Flags ?? undefined;
  const detailedTelemetryDefault = Boolean(options.detailedTelemetry);
  const policyProfile = policyMode === SHADOW22_DP_POLICY_VERSION
    ? null
    : resolveShopPolicyProfile({
        policy: policyMode,
        phaseA: hasExplicitPhaseA
          ? (options.phaseA ?? {
              arm: options.arm,
              recoverCounters: options.recoverCounters,
              structuredSwaps: options.structuredSwaps,
              shopCal2B: options.shopCal2B,
              shop2B: options.shop2B,
            })
          : undefined,
        ...(b2Flags ? { b2Flags } : {}),
        consumer: 'sweep',
      });
  const phaseA = policyProfile
    ? policyProfile.phaseA
    : resolvePhaseAConfig(
        hasExplicitPhaseA
          ? (options.phaseA ?? {
              arm: options.arm,
              recoverCounters: options.recoverCounters,
              structuredSwaps: options.structuredSwaps,
              shopCal2B: options.shopCal2B,
              shop2B: options.shop2B,
            })
          : { arm: 'A2' },
      );
  const dpMarginTau = options.dpMarginTau !== undefined ? Number(options.dpMarginTau) : undefined;
  const dpStochasticM = options.dpStochasticM !== undefined ? Number(options.dpStochasticM) : undefined;
  let worker;
  return {
    policy: policyMode,
    policyProfile,
    phaseA,
    exploreMode,
    async consult(visible,tracker,consultOptions = {}) {
      let projection;
      try { projection=adaptLiveState(visible,tracker,{phaseA}); }
      catch(error) { return {status:'unavailable',error:String(error),action:null}; }
      const { state,limitations,compatibilityAssumption,counterRecovery } = projection;
      if (!['shop','blind_select'].includes(state.phase)) return {status:'not_applicable',action:null,limitations};
      const dpOptions = policyMode === SHADOW22_DP_POLICY_VERSION && state.phase === 'shop'
        ? {
            ...(Number.isFinite(dpMarginTau) ? { marginTau: dpMarginTau } : {}),
            ...(Number.isSafeInteger(dpStochasticM) && dpStochasticM > 0 ? { stochasticSamplesM: dpStochasticM } : {}),
            visibleContext: extractDpVisibleContext(visible, tracker),
            visitHistory: consultOptions?.dpVisitHistory ?? null,
          }
        : null;
      worker ??= new Worker(new URL(import.meta.url),{execArgv:[]});
      const active = worker, watch=15_000;
      const started = performance.now();
      const answer = await new Promise(resolve=>{
        const finish = response=>{
          clearTimeout(timer);
          active.off('message',finish);
          active.off('error',failed);
          resolve(response);
        };
        const failed=error=>{
          worker=undefined;
          void active.terminate();
          finish({status:'unavailable',error:String(error),action:null});
        };
        const timer=setTimeout(()=>failed(new Error('Tiempo de consulta agotado.')),state.phase==='shop'?watch:2*watch+1000);
        active.once('message',finish);
        active.once('error',failed);
        active.postMessage({
          state,
          watchdogMs: watch,
          policyMode,
          epsilon,
          phaseA,
          ...(b2Flags ? { b2Flags } : {}),
          ...(Boolean(consultOptions?.detailedTelemetry ?? detailedTelemetryDefault) ? { detailedTelemetry: true } : {}),
          exploreMode,
          exploreContext: consultOptions?.exploreContext ?? null,
          ...(Number.isFinite(consultOptions?.selectiveSimBudgetMs) ? { selectiveSimBudgetMs: consultOptions.selectiveSimBudgetMs } : {}),
          ...(dpOptions ? { dpOptions } : {}),
        });
      });
      const context=value(state.observed.jokerContext);
      const jokers=value(state.observed.jokers);
      const missingCounters=jokers?.flatMap(joker => Object.entries(joker.counters)
        .filter(([,fact])=>fact.status==='unknown').map(([key])=>joker.catalogId+'.'+key));
      return {...answer,phaseA,elapsedMs:Math.round(performance.now()-started),actualModsPresent:true,compatibilityAssumption,limitations,
        input:{nextBlind:value(state.observed.nextBlind)??null,boss:value(state.observed.visibleBoss)??null,
          deckKnown:state.observed.deck.status==='known',owned:{
            vouchers:value(state.observed.outOfScope)?.vouchers ?? [],
            jokers:jokers?.map(joker=>joker.catalogId) ?? null,
          },
          pendingTags:value(context?.tags)??null,missingCounters:missingCounters??null,
          counterRecovery:counterRecovery ?? null,offers:projection.snapshot}};
    },
    async close() { if (worker) await worker.terminate(); worker=undefined; },
  };
}

if (!isMainThread) await workerLoop();
