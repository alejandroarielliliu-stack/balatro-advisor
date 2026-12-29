import {UTILITY_MODEL_B2_BT} from './models/utility-b2-bt.js';
import {UTILITY_MODEL_V2_0_SEED} from './models/utility-v2.0-seed.js';
import {UTILITY_MODEL_V2_1_BT} from './models/utility-v2.1-bt.js';
import {UTILITY_MODEL_V2_2} from './models/utility-v2.2.js';
import {VALUE_MODEL_V2_2} from './models/value-v2.2.js';
import type {UtilityModelArtifact} from './decision-contract.js';
import {
 FAST_MC_SELECTIVE_BUDGET_MS,
 FAST_MC_SELECTIVE_MAX_CANDIDATES,
 FAST_MC_SELECTIVE_SAMPLES,
 SELECTIVE_SIM_BUDGET_MS,
 SELECTIVE_SIM_MAX_CANDIDATES,
 SELECTIVE_SIM_SAMPLES,
 SELECTIVE_SIM_UNCERTAINTY_THRESHOLD,
} from './selective-sim.js';
import type {assessShopWithSelectiveSim,SelectiveEstimateFn,SelectiveSimResult} from './selective-sim.js';
import {resolvePhaseAConfig} from './shadow22/contract.js';
import type {PhaseAArm,PhaseAOptions,ResolvedPhaseAConfig} from './shadow22/contract.js';
import type {ShopPlan} from './shop-context.js';
import {DEFAULT_B2_FEATURE_FLAGS,FEATURE_SCHEMA_VERSION} from './decision-contract.js';
import type {B2FeatureFlags,FeatureExtractorVersion} from './decision-contract.js';
import type {SimulationProvenance,SimulationQuantiles,SimulationScenarioMeta} from './strategic-features.js';
import type {SelectiveSimScenarioReason,SkippedSimCandidate} from './selective-sim.js';

export type ShopPolicyConsumer='browser'|'sweep';

export type ShopPolicyProfileId=
 |'utility-2.1-mc'
 |'utility-b2-dev'
 |'utility-2.1-mc-a0'
 |'utility-2.1-bt'
 |'shadow-2.2'
 |'shadow-2.0'
 |'legacy-1.9';

export interface ShopPolicySelectiveSimDefaults {
 readonly samples:8|16|32|64|128;
 readonly maxCandidates:number;
 readonly uncertaintyThreshold:number;
 readonly budgetMs:number;
}

export interface ShopPolicyConsumerDifferences {
 readonly consumer:ShopPolicyConsumer;
 readonly budgetMs:number;
 readonly maxCandidates:number;
 readonly hasManualObjective:boolean;
 readonly unknownDeckFallback:'calibrated_proxy_no_sim'|'analytic_proxy_no_sim';
}

export interface ShopPolicyProfile {
 readonly id:ShopPolicyProfileId;
 readonly policyVersion:string;
 readonly historical:boolean;
 readonly extractorVersion:FeatureExtractorVersion;
 readonly b2Flags:Readonly<B2FeatureFlags>;
 readonly phaseA:ResolvedPhaseAConfig;
 readonly calibrated:boolean;
 readonly mcRegime:boolean;
 readonly strictObservedCounters:boolean;
 readonly shopCal2B:boolean;
 readonly shop2B:boolean;
 readonly selectiveSimEngine:'fast-mc'|'legacy'|'none';
 readonly selectiveSimDefaults:ShopPolicySelectiveSimDefaults;
 readonly consumerDifferences?:ShopPolicyConsumerDifferences|undefined;
}

export interface CompactSelectiveSimTelemetry {
 readonly engine:'fast-mc'|'legacy';
 readonly triggered:boolean;
 readonly simulatedCount:number;
 readonly baseWinRate:number|null;
 readonly elapsedMs:number;
 readonly budgetExhausted:boolean;
 readonly scenario:SimulationScenarioMeta|null;
 readonly nextScenario?:SimulationScenarioMeta|null|undefined;
 readonly visibleBossScenario?:SimulationScenarioMeta|null|undefined;
 readonly distance?:number|null|undefined;
 readonly scenarioReason?:SelectiveSimScenarioReason|undefined;
 readonly samples:number;
 readonly baseWinCount:number|null;
 readonly baseRelativeDeficit:number|null;
 readonly baseQuantiles:SimulationQuantiles|null;
 readonly baseHandsPerRound:number|null;
 readonly provenance:SimulationProvenance;
 readonly skippedCandidates:readonly SkippedSimCandidate[];
 readonly reusedSimulatedCount?:number|undefined;
 readonly newlySimulatedCount?:number|undefined;
}

const FAST_MC_DEFAULTS:ShopPolicySelectiveSimDefaults=Object.freeze({
 samples:FAST_MC_SELECTIVE_SAMPLES,
 maxCandidates:FAST_MC_SELECTIVE_MAX_CANDIDATES,
 uncertaintyThreshold:0,
 budgetMs:FAST_MC_SELECTIVE_BUDGET_MS,
});

const LEGACY_SIM_DEFAULTS:ShopPolicySelectiveSimDefaults=Object.freeze({
 samples:SELECTIVE_SIM_SAMPLES,
 maxCandidates:SELECTIVE_SIM_MAX_CANDIDATES,
 uncertaintyThreshold:SELECTIVE_SIM_UNCERTAINTY_THRESHOLD,
 budgetMs:SELECTIVE_SIM_BUDGET_MS,
});

const NO_SIM_DEFAULTS:ShopPolicySelectiveSimDefaults=Object.freeze({
 samples:SELECTIVE_SIM_SAMPLES,
 maxCandidates:0,
 uncertaintyThreshold:1,
 budgetMs:0,
});

/** Frozen `utility-2.1-mc` (`A2-2b`) rollback / control profile kept strictly on `UTILITY_MODEL_V2_1_BT` with all B2 flags disabled. */
export const V2_1_MC_SHOP_POLICY_PROFILE:ShopPolicyProfile=Object.freeze({
 id:'utility-2.1-mc',
 policyVersion:'utility-2.1-mc',
 historical:true,
 extractorVersion:FEATURE_SCHEMA_VERSION,
 b2Flags:DEFAULT_B2_FEATURE_FLAGS,
 phaseA:resolvePhaseAConfig('A2-2b'),
 calibrated:true,
 mcRegime:true,
 strictObservedCounters:true,
 shopCal2B:false,
 shop2B:true,
 selectiveSimEngine:'fast-mc',
 selectiveSimDefaults:FAST_MC_DEFAULTS,
});

/** Single shared active shop policy profile consumed by both browser (`assessRunWithActiveShopPolicy`)
 * and sweep (`createLiveAdvisor`). Promotes `utility-b2-dev` (`UTILITY_MODEL_B2_BT` + `features-b2-5` +
 * `A2-2b` + `shop2B` + strict observed counters + calibrated proxy + MC regime + bounded `fast-mc`). */
export const ACTIVE_SHOP_POLICY_PROFILE:ShopPolicyProfile=Object.freeze({
 id:'utility-b2-dev',
 policyVersion:'utility-b2-dev',
 historical:false,
 extractorVersion:'features-b2-5',
 b2Flags:Object.freeze({...DEFAULT_B2_FEATURE_FLAGS,traceV2:true,nextBlindScenario:true,continuousDeficit:true,swapOpportunityCost:true,cashOnce:true,revealContinuation:false,btRecalibrated:true}),
 phaseA:resolvePhaseAConfig('A2-2b'),
 calibrated:true,
 mcRegime:true,
 strictObservedCounters:true,
 shopCal2B:false,
 shop2B:true,
 selectiveSimEngine:'fast-mc',
 selectiveSimDefaults:FAST_MC_DEFAULTS,
});

/** Alias for the promoted Bloque 2 profile (`ACTIVE_SHOP_POLICY_PROFILE`). */
export const B2_DEV_SHOP_POLICY_PROFILE:ShopPolicyProfile=ACTIVE_SHOP_POLICY_PROFILE;

/** Explicit historical / rollback profiles kept strictly isolated from the active profile. */
export const HISTORICAL_SHOP_POLICY_PROFILES:Readonly<Record<Exclude<ShopPolicyProfileId,'utility-2.1-mc'|'utility-b2-dev'>,ShopPolicyProfile>>=Object.freeze({
 'utility-2.1-mc-a0':Object.freeze({
  id:'utility-2.1-mc-a0',
  policyVersion:'utility-2.1-mc',
  historical:true,
  extractorVersion:FEATURE_SCHEMA_VERSION,
  b2Flags:DEFAULT_B2_FEATURE_FLAGS,
  phaseA:resolvePhaseAConfig('A0'),
  calibrated:true,
  mcRegime:true,
  strictObservedCounters:false,
  shopCal2B:false,
  shop2B:false,
  selectiveSimEngine:'fast-mc',
  selectiveSimDefaults:FAST_MC_DEFAULTS,
 }),
 'utility-2.1-bt':Object.freeze({
  id:'utility-2.1-bt',
  policyVersion:'utility-2.1-bt',
  historical:true,
  extractorVersion:FEATURE_SCHEMA_VERSION,
  b2Flags:DEFAULT_B2_FEATURE_FLAGS,
  phaseA:resolvePhaseAConfig('A0'),
  calibrated:false,
  mcRegime:false,
  strictObservedCounters:false,
  shopCal2B:false,
  shop2B:false,
  selectiveSimEngine:'legacy',
  selectiveSimDefaults:LEGACY_SIM_DEFAULTS,
 }),
 'shadow-2.2':Object.freeze({
  id:'shadow-2.2',
  policyVersion:'shadow-utility-2.2',
  historical:true,
  extractorVersion:FEATURE_SCHEMA_VERSION,
  b2Flags:DEFAULT_B2_FEATURE_FLAGS,
  phaseA:resolvePhaseAConfig('A0'),
  calibrated:false,
  mcRegime:false,
  strictObservedCounters:false,
  shopCal2B:false,
  shop2B:false,
  selectiveSimEngine:'legacy',
  selectiveSimDefaults:LEGACY_SIM_DEFAULTS,
 }),
 'shadow-2.0':Object.freeze({
  id:'shadow-2.0',
  policyVersion:'shadow-utility-2.0',
  historical:true,
  extractorVersion:FEATURE_SCHEMA_VERSION,
  b2Flags:DEFAULT_B2_FEATURE_FLAGS,
  phaseA:resolvePhaseAConfig('A0'),
  calibrated:false,
  mcRegime:false,
  strictObservedCounters:false,
  shopCal2B:false,
  shop2B:false,
  selectiveSimEngine:'none',
  selectiveSimDefaults:NO_SIM_DEFAULTS,
 }),
 'legacy-1.9':Object.freeze({
  id:'legacy-1.9',
  policyVersion:'run-diagnosis-1.9',
  historical:true,
  extractorVersion:FEATURE_SCHEMA_VERSION,
  b2Flags:DEFAULT_B2_FEATURE_FLAGS,
  phaseA:resolvePhaseAConfig('A0'),
  calibrated:false,
  mcRegime:false,
  strictObservedCounters:false,
  shopCal2B:false,
  shop2B:false,
  selectiveSimEngine:'none',
  selectiveSimDefaults:NO_SIM_DEFAULTS,
 }),
});

export interface ResolveShopPolicyProfileOptions {
 readonly policy?:string|undefined;
 readonly phaseA?:PhaseAOptions|PhaseAArm|null|undefined;
 readonly b2Flags?:Partial<B2FeatureFlags>|undefined;
 readonly consumer?:ShopPolicyConsumer|undefined;
 readonly timeBudgetMs?:number|undefined;
 readonly maxCandidates?:number|undefined;
 readonly hasManualObjective?:boolean|undefined;
}

/** Resolve the effective shop policy profile for either browser or sweep.
 * Defaults to `ACTIVE_SHOP_POLICY_PROFILE` (`utility-b2-dev` + `A2-2b`) when no historical
 * rollback profile or explicit `phaseA` override is requested. */
export function resolveShopPolicyProfile(options:ResolveShopPolicyProfileOptions={}):ShopPolicyProfile {
 const rawPolicy=(options.policy??ACTIVE_SHOP_POLICY_PROFILE.id).trim();
 let base:ShopPolicyProfile;
 if(rawPolicy==='utility-b2-dev'){
  base=ACTIVE_SHOP_POLICY_PROFILE;
 } else if(rawPolicy==='utility-2.1-mc'){
  base=V2_1_MC_SHOP_POLICY_PROFILE;
 } else if(Object.hasOwn(HISTORICAL_SHOP_POLICY_PROFILES,rawPolicy)){
  base=HISTORICAL_SHOP_POLICY_PROFILES[rawPolicy as keyof typeof HISTORICAL_SHOP_POLICY_PROFILES];
 } else {
  base=ACTIVE_SHOP_POLICY_PROFILE;
 }
 const b2Flags:Readonly<B2FeatureFlags>=options.b2Flags
  ?Object.freeze({...base.b2Flags,...options.b2Flags})
  :base.b2Flags;

 const hasExplicitPhaseA=options.phaseA!==undefined&&options.phaseA!==null;
 const resolvedPhaseA=hasExplicitPhaseA?resolvePhaseAConfig(options.phaseA):base.phaseA;
 const strictObservedCounters=hasExplicitPhaseA?resolvedPhaseA.recoverCounters:base.strictObservedCounters;
 const shopCal2B=hasExplicitPhaseA?Boolean(resolvedPhaseA.shopCal2B):base.shopCal2B;
 const shop2B=hasExplicitPhaseA?Boolean(resolvedPhaseA.shop2B):base.shop2B;

 const effectiveId:ShopPolicyProfileId=
  rawPolicy==='utility-2.1-mc'&&resolvedPhaseA.arm==='A0'&&!strictObservedCounters&&!shop2B&&!shopCal2B
   ?'utility-2.1-mc-a0'
   :base.id;
 const historical=base.historical||effectiveId==='utility-2.1-mc-a0'||(rawPolicy==='utility-2.1-mc'&&resolvedPhaseA.arm!=='A2-2b');

 const consumer=options.consumer;
 const budgetMs=options.timeBudgetMs!==undefined&&Number.isFinite(options.timeBudgetMs)
  ?Math.min(base.selectiveSimDefaults.budgetMs,Math.max(0,options.timeBudgetMs))
  :base.selectiveSimDefaults.budgetMs;
 const maxCandidates=options.maxCandidates!==undefined&&Number.isSafeInteger(options.maxCandidates)&&options.maxCandidates>=0
  ?Math.min(base.selectiveSimDefaults.maxCandidates,options.maxCandidates)
  :base.selectiveSimDefaults.maxCandidates;

 const consumerDifferences:ShopPolicyConsumerDifferences|undefined=consumer
  ?Object.freeze({
   consumer,
   budgetMs,
   maxCandidates,
   hasManualObjective:Boolean(options.hasManualObjective),
   unknownDeckFallback:base.calibrated?'calibrated_proxy_no_sim':'analytic_proxy_no_sim',
  })
  :undefined;

 return Object.freeze({
  ...base,
  id:effectiveId,
  historical,
  b2Flags,
  phaseA:resolvedPhaseA,
  strictObservedCounters,
  shopCal2B,
  shop2B,
  ...(consumerDifferences?{consumerDifferences}:{}),
 });
}

export interface ProfileRuntimeOptions {
 readonly timeBudgetMs?:number|undefined;
 readonly maxCandidates?:number|undefined;
 readonly objective?:ShopPlan|undefined;
 readonly estimate?:SelectiveEstimateFn|undefined;
 readonly fastMcCache?:Map<string,unknown>|undefined;
 readonly now?:(()=>number)|undefined;
 readonly computeContributions?:'all'|'chosen'|'none'|undefined;
}

/** Resolve the active utility model artifact for a shop policy profile.
 * Keeps `utility-2.1-mc` and all historical profiles strictly on frozen `UTILITY_MODEL_V2_1_BT` (or their historical artifact),
 * connecting `UTILITY_MODEL_B2_BT` exclusively to `utility-b2-dev` when `btRecalibrated` is enabled. */
export function resolveModelForShopPolicyProfile(profile:ShopPolicyProfile):UtilityModelArtifact {
 if(profile.id==='shadow-2.2')return UTILITY_MODEL_V2_2;
 if(profile.id==='shadow-2.0')return UTILITY_MODEL_V2_0_SEED;
 if(profile.id==='utility-b2-dev'&&profile.b2Flags.btRecalibrated)return UTILITY_MODEL_B2_BT;
 return UTILITY_MODEL_V2_1_BT;
}

/** Build the exact `assessShopWithSelectiveSim` options from a resolved profile while honoring
 * intentional consumer bounds (browser time budget, candidate cap, manual objectives). */
export function buildSelectiveSimOptionsForProfile(
 profile:ShopPolicyProfile,
 runtime:ProfileRuntimeOptions={},
):NonNullable<Parameters<typeof assessShopWithSelectiveSim>[1]> {
 const is22=profile.id==='shadow-2.2';
 const isB2Recalibrated=profile.id==='utility-b2-dev'&&profile.b2Flags.btRecalibrated;
 const is21=profile.id==='utility-2.1-mc'||(profile.id==='utility-b2-dev'&&!isB2Recalibrated)||profile.id==='utility-2.1-mc-a0'||profile.id==='utility-2.1-bt';
 const budgetMs=runtime.timeBudgetMs!==undefined&&Number.isFinite(runtime.timeBudgetMs)
  ?Math.min(profile.selectiveSimDefaults.budgetMs,Math.max(0,runtime.timeBudgetMs))
  :(profile.consumerDifferences?.budgetMs??profile.selectiveSimDefaults.budgetMs);
 const maxCandidates=runtime.maxCandidates!==undefined&&Number.isSafeInteger(runtime.maxCandidates)&&runtime.maxCandidates>=0
  ?Math.min(profile.selectiveSimDefaults.maxCandidates,runtime.maxCandidates)
  :(profile.consumerDifferences?.maxCandidates??profile.selectiveSimDefaults.maxCandidates);

 const selectiveSim=profile.selectiveSimEngine==='fast-mc'
  ?{
   engine:'fast-mc' as const,
   samples:profile.selectiveSimDefaults.samples,
   maxCandidates,
   uncertaintyThreshold:profile.selectiveSimDefaults.uncertaintyThreshold,
   budgetMs,
   ...(profile.strictObservedCounters?{strictObservedCounters:true}:{}),
   ...(profile.shop2B?{shop2B:true}:{}),
   ...(profile.b2Flags.nextBlindScenario?{nextBlindScenario:true}:{}),
   ...(runtime.fastMcCache?{fastMcCache:runtime.fastMcCache}:{}),
   ...(runtime.now?{now:runtime.now}:{}),
  }
  :profile.selectiveSimEngine==='legacy'
   ?{
    ...(runtime.estimate?{estimate:runtime.estimate}:{}),
    budgetMs,
    ...(runtime.now?{now:runtime.now}:{}),
   }
   :false as const;

 return {
  ...(is22?{model:UTILITY_MODEL_V2_2,valueModel:VALUE_MODEL_V2_2}:{}),
  ...(isB2Recalibrated?{model:UTILITY_MODEL_B2_BT,pass1Model:UTILITY_MODEL_V2_1_BT}:{}),
  ...(is21?{model:UTILITY_MODEL_V2_1_BT}:{}),
  ...(profile.calibrated?{calibrated:true}:{}),
  ...(profile.mcRegime?{mcRegime:true}:{}),
  ...(profile.strictObservedCounters?{strictObservedCounters:true}:{}),
  ...(profile.shopCal2B?{shopCal2B:true}:{}),
  ...(profile.shop2B?{shop2B:true}:{}),
  ...(profile.b2Flags.nextBlindScenario?{nextBlindScenario:true}:{}),
  ...(profile.b2Flags.continuousDeficit?{continuousDeficit:true}:{}),
  ...(profile.b2Flags.swapOpportunityCost?{swapOpportunityCost:true}:{}),
  ...(profile.b2Flags.cashOnce?{cashOnce:true}:{}),
  ...(profile.b2Flags.revealContinuation?{revealContinuation:true}:{}),
  ...(runtime.objective?{objective:runtime.objective}:{}),
  ...(runtime.computeContributions?{computeContributions:runtime.computeContributions}:{}),
  selectiveSim,
 };
}

/** Shared compact JSON-serializable telemetry summary for selective simulation across browser & sweep. */
export function compactSelectiveSimTelemetry(
 sim:SelectiveSimResult,
 engine:'fast-mc'|'legacy',
):CompactSelectiveSimTelemetry {
 return {
  engine,
  triggered:sim.triggered,
  simulatedCount:sim.simulatedActionIds.length,
  baseWinRate:sim.baseWinRate,
  elapsedMs:sim.elapsedMs,
  budgetExhausted:sim.budgetExhausted,
  scenario:sim.scenario??null,
  ...(sim.nextScenario!==undefined?{nextScenario:sim.nextScenario}:{}),
  ...(sim.visibleBossScenario!==undefined?{visibleBossScenario:sim.visibleBossScenario}:{}),
  ...(sim.distance!==undefined?{distance:sim.distance}:{}),
  ...(sim.scenarioReason!==undefined?{scenarioReason:sim.scenarioReason}:{}),
  samples:sim.samples??0,
  baseWinCount:sim.baseWinCount??null,
  baseRelativeDeficit:sim.baseRelativeDeficit??null,
  baseQuantiles:sim.baseQuantiles??null,
  baseHandsPerRound:sim.baseHandsPerRound??null,
  provenance:sim.provenance??'unavailable',
  skippedCandidates:sim.skippedCandidates??[],
  ...(sim.reusedSimulatedActionIds!==undefined?{reusedSimulatedCount:sim.reusedSimulatedActionIds.length}:{}),
  ...(sim.newlySimulatedActionIds!==undefined?{newlySimulatedCount:sim.newlySimulatedActionIds.length}:{}),
 };
}
