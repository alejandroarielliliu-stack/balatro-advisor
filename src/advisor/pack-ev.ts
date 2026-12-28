import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {deckDefinition} from '../catalog/decks.js';
import {interestCap} from '../catalog/economy-vouchers.js';
import {HAND_NAMES} from '../catalog/initial.js';
import {stakeDefinition} from '../catalog/stakes.js';
import {applyPackAction} from '../rules/pack-shop.js';
import type {Fact,GameStateV02} from '../state/model.js';
import type {PackOffer} from '../state/pack-contract.js';
import type {ShopPlan} from './shop-context.js';
import {inferPrimaryHand} from './skip-tag-strategy.js';

/** Exact Balatro 1.0.1o-FULL booster pool constants (static inspection, no hidden RNG). */
export const PACK_POOL_CONSTANTS = Object.freeze({
  tarotPoolSize: 22,
  highImpactTarots: 8, // Death, Hanged Man, Chariot, Justice, Devil, Magician, Strength, Empress
  basePlanetPoolSize: 9,
  spectralPackPoolSize: 16, // ordinary Spectrals in packs (excluding Soul/Black Hole 0.3% rolls)
  baseHighImpactSpectrals: 7, // Immolate, Trance, Deja Vu, Medium, Talisman, Aura, Cryptid
  immolateCash: 20,
  hermitCap: 20,
  temperanceCap: 50,
  goldStakeRentalRate: 0.30,
  cleanUsefulJokerRate: 0.52,
  plasmaUsefulJokerRate: 0.20, // floor_average scoring: flat +Mult jokers are dominated by high-Chip & econ jokers
  soulRatePerCard: 0.003,
});

export type PackFamily = 'buffoon' | 'arcana' | 'celestial' | 'spectral' | 'standard';
export type PackSize = 'normal' | 'jumbo' | 'mega';
export type PackEvTier = 'strong' | 'moderate' | 'pass';

export interface PackEvContext {
  simulated: boolean;
  baseWinRate?: number | undefined;
  baseStable?: boolean | undefined;
  laterUnstable?: boolean | undefined;
  /** PR B2.3: continuous survival mix `s in [0, 1]` for smooth pack stability interpolation. */
  survivalMix?: number | undefined;
  objective?: ShopPlan | undefined;
  /** Optional consultation-scoped legality cache shared between pass-1 and pass-2 on the same immutable state. */
  packLegalCache?: Map<string, boolean> | undefined;
}

export interface PackEvAssessment {
  offerId: string;
  catalogId: string;
  name: string;
  family: PackFamily;
  size: PackSize;
  price: number;
  moneyAfter: number;
  interestCostNow: number;
  expectedDirectCash: number;
  hitProbability: number;
  netUtilityScore: number;
  recommended: boolean;
  /** Optional continuous recommendation signal in [0, 1] when `survivalMix` interpolates contexts. */
  recommendedSignal?: number | undefined;
  tier: PackEvTier;
  reason: string;
}

const SECRET_HANDS = new Set(['five_kind', 'flush_house', 'flush_five']);
const FULL_SLOT_CORE_XMULT = new Set([
  'blueprint', 'brainstorm', 'cavendish', 'hologram', 'constellation', 'card_sharp',
  'blackboard', 'ramen', 'drivers_license', 'steel_joker', 'glass', 'lucky_cat',
  'campfire', 'vampire', 'triboulet', 'yorick', 'canio', 'caino', 'perkeo',
  'photograph', 'duo', 'trio', 'family', 'order', 'tribe', 'acrobat', 'throwback',
]);
const FULL_SLOT_WEAK_OR_DECAYING = new Set([
  'ice_cream', 'popcorn', 'gros_michel', 'seltzer', 'turtle_bean', 'joker',
  'jolly', 'zany', 'mad', 'crazy', 'droll', 'sly', 'wily', 'clever', 'devious', 'crafty',
  'greedy_joker', 'lusty_joker', 'wrathful_joker', 'gluttenous_joker', 'gluttonous_joker',
  'business', 'golden', 'egg', 'riff_raff', 'diet_cola', 'credit_card', 'vagabond',
  'seance', 'sixth_sense', 'juggler', 'drunkard', 'chaos', 'pareidolia', 'splash',
  'four_fingers', 'shortcut', 'burglar', 'luchador', 'mr_bones', 'invisible', 'matador',
  'mail', 'to_the_moon', 'delayed_grat', 'faceless', 'hallucination', 'cartomancer',
  'midas_mask', 'reserved_parking', 'trading', 'hanging_chad', 'raised_fist', 'half',
  'abstract', 'mystic_summit', 'even_steven', 'odd_todd', 'scholar', 'walkie_talkie',
  'smiley', 'scary_face', 'misprint', 'banner', 'blue_joker', 'baron',
]);
const value = <T>(fact: Fact<T> | undefined): T | undefined => fact?.status === 'known' ? fact.value : undefined;

/** Exact hypergeometric probability P(X >= 1) of seeing at least one target in `draws` cards without replacement. */
export function hypergeomAtLeastOne(poolSize: number, hits: number, draws: number): number {
  if (poolSize <= 0 || hits <= 0 || draws <= 0) return 0;
  if (hits >= poolSize || draws > poolSize - hits) return 1;
  let miss = 1;
  for (let i = 0; i < draws; i++) {
    miss *= (poolSize - hits - i) / (poolSize - i);
  }
  return Math.max(0, Math.min(1, 1 - miss));
}

/** Exact closed-form expected direct cash from The Hermit + Temperance inside an Arcana Pack (pool = 22 Tarots). */
export function arcanaDirectCashEv(offered: number, choose: number, moneyAfter: number, totalSellValue: number): number {
  const n = PACK_POOL_CONSTANTS.tarotPoolSize;
  const hermit = Math.min(PACK_POOL_CONSTANTS.hermitCap, Math.max(0, moneyAfter));
  const temperance = Math.min(PACK_POOL_CONSTANTS.temperanceCap, Math.max(0, totalSellValue));
  const p1 = Math.min(1, Math.max(0, offered) / n);
  if (choose >= 2) return p1 * (hermit + temperance);
  const pBoth = offered >= 2 ? (offered * (offered - 1)) / (n * (n - 1)) : 0;
  return p1 * (hermit + temperance) - pBoth * Math.min(hermit, temperance);
}

function roundStateInfo(state: GameStateV02) {
  const origin = state.phase === 'shop' ? value(state.phaseData.origin) : undefined;
  const next = value(state.observed.nextBlind);
  const last = value(state.observed.lastCleared);
  const ante = origin?.ante ?? next?.ante ?? last?.ante ?? null;
  const firstShop = (origin?.ante === 1 && origin.kind === 'small')
    || (next?.ante === 1 && next.kind === 'big' && (!origin || origin.kind === 'small'));
  const finalBossShop = next?.ante === 8 && next.kind === 'boss';
  return {ante, firstShop, finalBossShop};
}

function interestImpact(state: GameStateV02, money: number, price: number, finalBossShop = false) {
  const deck = deckDefinition(value(state.observed.deckId) ?? '');
  const vouchers = value(state.observed.outOfScope)?.vouchers;
  if (!deck || !deck.income.interest || finalBossShop) {
    return {hasInterest: false, cap: 0, capDollars: 0, loss: 0, breaksMaxCap: false};
  }
  const cap = vouchers ? interestCap(vouchers) : 5;
  const capDollars = 5 * cap;
  const before = Math.min(cap, Math.max(0, Math.floor(money / 5)));
  const after = Math.min(cap, Math.max(0, Math.floor((money - price) / 5)));
  const loss = Math.max(0, before - after);
  const breaksMaxCap = money >= capDollars && (money - price) < capDollars;
  return {hasInterest: true, cap, capDollars, loss, breaksMaxCap};
}

function knownJokerSellSum(state: GameStateV02): number {
  const owned = value(state.observed.jokers);
  if (!owned) return 0;
  let sum = 0;
  for (const joker of owned) {
    const sell = value(joker.sellValue);
    if (sell !== undefined && sell > 0) sum += sell;
  }
  return sum;
}

function pct(prob: number): string {
  return `${Math.round(prob * 100)}%`;
}

/** Pure, side-effect-free closed-form EV evaluation for one paid shop booster pack (1.0.1o-FULL pools).
 * Never invents hidden pack contents; all estimates are probabilistic pool expectations over observed facts. */
export function evaluatePackOfferEv(state: GameStateV02, offer: PackOffer, context: PackEvContext): PackEvAssessment | null {
  const pack = BOOSTER_CATALOG.find(item => item.id === offer.catalogId);
  const money = value(state.observed.money);
  const price = value(offer.price);
  if (!pack || money === undefined || price === undefined || price <= 0) return null;
  const moneyAfter = money - price;
  const family = pack.family as PackFamily;
  const size = pack.size as PackSize;
  const basePass = (reason: string, hitProbability = 0, expectedDirectCash = 0, interestCostNow = 0, netUtilityScore = -price): PackEvAssessment => ({
    offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
    interestCostNow, expectedDirectCash, hitProbability, netUtilityScore, recommended: false, tier: 'pass', reason,
  });

  if (context.objective?.need === 'save') return basePass('El objetivo actual prioriza ahorrar saldo.');
  if (moneyAfter < 0) return basePass('No conviene endeudarse por un sobre de contenido oculto.');
  if (context.objective?.purchaseReserve !== undefined && moneyAfter < context.objective.purchaseReserve) {
    return basePass(`El saldo quedaría por debajo de la reserva de $${context.objective.purchaseReserve}.`);
  }
  const cachedLegal = context.packLegalCache?.get(offer.offerId);
  let isLegalPack: boolean;
  if (cachedLegal !== undefined) {
    isLegalPack = cachedLegal;
  } else {
    const legal = applyPackAction(state, {type: 'buy_pack', offerId: offer.offerId}, {
      expectedRevision: state.revision, updatedAt: state.updatedAt,
    });
    // Hallucination checks consumable room and triggers a 1-in-2 Tarot coin flip on open_pack,
    // which applyPackAction refuses without observed tray/outcome (H1). Opening the pack is still legal.
    const onlyHallucinationOutcome = !legal.ok
      && legal.errors.every(err =>
        (err.code === 'needs_outcome' && err.path.includes('hallucination'))
        || (err.code === 'unknown_data'
          && (err.path === '$.observed.jokerContext.consumables' || err.path === '$.observed.jokerContext.consumableSlots')));
    isLegalPack = legal.ok || onlyHallucinationOutcome;
    context.packLegalCache?.set(offer.offerId, isLegalPack);
  }
  if (!isLegalPack) return basePass('No es legal abrir este sobre con el estado actual.');

  const evalLegalPack = (ctx: PackEvContext): PackEvAssessment => evaluateLegalPackOfferEv(state, offer, pack, money, price, moneyAfter, family, size, basePass, ctx);

  if (context.survivalMix !== undefined && Number.isFinite(context.survivalMix)) {
    const s = Math.min(1, Math.max(0, context.survivalMix));
    const recSignal = (a: PackEvAssessment) => (
      a.recommendedSignal !== undefined
        ? a.recommendedSignal
        : (a.recommended ? (a.tier === 'strong' ? 1.0 : 0.65) : 0)
    );
    if (s <= 0) {
      const stable = evalLegalPack({ simulated: false, ...(context.objective ? { objective: context.objective } : {}) });
      return { ...stable, recommendedSignal: recSignal(stable) };
    }
    if (s >= 1) {
      const unstable = evalLegalPack({
        simulated: true,
        ...(context.baseWinRate !== undefined ? { baseWinRate: context.baseWinRate } : {}),
        baseStable: false,
        ...(context.objective ? { objective: context.objective } : {}),
      });
      return { ...unstable, recommendedSignal: recSignal(unstable) };
    }
    const stable = evalLegalPack({ simulated: false, ...(context.objective ? { objective: context.objective } : {}) });
    const unstable = evalLegalPack({
      simulated: true,
      ...(context.baseWinRate !== undefined ? { baseWinRate: context.baseWinRate } : {}),
      baseStable: false,
      ...(context.objective ? { objective: context.objective } : {}),
    });
    const netUtilityScore = s * unstable.netUtilityScore + (1 - s) * stable.netUtilityScore;
    const recommendedSignal = s * recSignal(unstable) + (1 - s) * recSignal(stable);
    const recommended = recommendedSignal >= 0.5;
    const tier: PackEvTier = recommendedSignal >= 0.825 ? 'strong' : (netUtilityScore > 0 ? 'moderate' : 'pass');
    return {
      ...(s >= 0.5 ? unstable : stable),
      netUtilityScore,
      recommended,
      recommendedSignal,
      tier,
    };
  }

  return evalLegalPack(context);
}

function evaluateLegalPackOfferEv(
  state: GameStateV02,
  offer: PackOffer,
  pack: (typeof BOOSTER_CATALOG)[number],
  money: number,
  price: number,
  moneyAfter: number,
  family: PackFamily,
  size: PackSize,
  basePass: (reason: string, hitProbability?: number, expectedDirectCash?: number, interestCostNow?: number, netUtilityScore?: number) => PackEvAssessment,
  context: PackEvContext,
): PackEvAssessment {

  const {ante, firstShop, finalBossShop} = roundStateInfo(state);
  const interest = interestImpact(state, money, price, finalBossShop);
  const isUnstable = context.simulated && context.baseStable === false;
  // In critical survival (`isUnstable`), future interest loss is far less valuable than immediate survival;
  // at Ante 8 Final Boss, `interest.loss` is already 0.
  const interestCostWeight = isUnstable ? 0.5 : 2.0;
  const effectiveCost = price + interestCostWeight * interest.loss;
  const moderateSignal = (net: number) => Math.max(0.35, Math.min(0.70, 0.35 + 0.12 * Math.max(0, net)));
  const signalForTier = (tier: PackEvTier, net: number) => (
    tier === 'strong' ? 1.0 : tier === 'moderate' ? moderateSignal(net) : 0
  );
  const owned = value(state.observed.jokers);
  const slots = value(state.observed.resources.jokerSlots);
  const vouchers = value(state.observed.outOfScope)?.vouchers ?? [];
  const deck = deckDefinition(value(state.observed.deckId) ?? '');
  const stake = stakeDefinition(value(state.observed.stakeId) ?? '');
  const jc = value(state.observed.jokerContext);
  const knownCons = value(jc?.consumables);
  const consSlots = value(jc?.consumableSlots) ?? 2;
  const hallucinationBonus = (owned?.some(j => j.catalogId === 'hallucination') && knownCons !== undefined && knownCons.length < consSlots) ? 1.8 : 0;
  const hasRedCard = owned?.some(j => j.catalogId === 'red_card') ?? false;
  // POL-06: Avoid triple-counting Red Card across packEvNetNorm, packRecommendedSignal, and scalesRedCard.
  // Keep a modest floor/bonus so cheap $4 packs remain positive without overwhelming better shop options.
  const redCardSkipFloor = hasRedCard && !finalBossShop && price <= 4 ? 4.4 : 0;
  const redCardBonus = hasRedCard && !finalBossShop && price <= 4 ? 0.5 : 0;
  const rerollCost = value(jc?.visibleRerollCost) ?? value(jc?.rerollCost) ?? 5;

  if (family === 'buffoon') {
    const rentalRate = stake?.rental ? PACK_POOL_CONSTANTS.goldStakeRentalRate : 0;
    const baseUsefulRate = deck?.scoring === 'floor_average'
      ? PACK_POOL_CONSTANTS.plasmaUsefulJokerRate
      : PACK_POOL_CONSTANTS.cleanUsefulJokerRate;
    const pNonRental = 1 - rentalRate ** pack.offered;
    if (!owned || slots === undefined || owned.length >= slots) {
      const sellableOwned = (owned ?? []).filter(j => {
        const stickers = value(j.stickers);
        return !stickers || !stickers.includes('eternal');
      });
      const coreXMultCount = (owned ?? []).filter(j => FULL_SLOT_CORE_XMULT.has(j.catalogId)).length;
      const hasWeakOrDecaying = sellableOwned.some(j => FULL_SLOT_WEAK_OR_DECAYING.has(j.catalogId));
      const unstableFull = context.simulated && context.baseStable === false;
      const canUpgradeBySell = sellableOwned.length > 0 && (unstableFull || hasWeakOrDecaying || coreXMultCount < 2);
      if (canUpgradeBySell) {
        const upgradeFactor = unstableFull ? 0.58 : (hasWeakOrDecaying && coreXMultCount === 0) ? 0.48 : hasWeakOrDecaying ? 0.36 : 0.24;
        const pUpgradeCard = baseUsefulRate * (1 - rentalRate) * upgradeFactor;
        const hitProbability = 1 - (1 - pUpgradeCard) ** pack.offered;
        const replaceUrgency = unstableFull ? 8.0 : (coreXMultCount === 0 && (ante === null || ante >= 3)) ? 6.5 : 4.5;
        const sizeMultiplier = pack.choose >= 2 ? 1.15 : 1.0;
        const instabilityBonus = unstableFull ? 2.8 : (context.laterUnstable ? 1.5 : 0);
        const upgradeUtility = hitProbability * replaceUrgency * sizeMultiplier + instabilityBonus + redCardBonus;
        const floorUtility = hasRedCard && redCardSkipFloor > 0 ? redCardSkipFloor : 0;
        const netUtilityScore = Math.max(upgradeUtility, floorUtility) + hallucinationBonus - effectiveCost;
        const blockedByCap = interest.breaksMaxCap && context.baseStable === true && !unstableFull;
        const blockedByEndgame = finalBossShop && context.baseStable === true;
        const surplusReplace = interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars)
          && (pack.offered >= 4 || price <= rerollCost);
        const redCardGrowth = floorUtility > 0 && interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars);
        const strong = !blockedByCap && !blockedByEndgame && netUtilityScore > 0
          && (unstableFull || surplusReplace || redCardGrowth);
        const tier: PackEvTier = strong ? 'strong' : (!blockedByCap && !blockedByEndgame && netUtilityScore > 0 ? 'moderate' : 'pass');
        const cleanNote = rentalRate > 0 ? `, ~${pct(pNonRental)} sin alquiler` : '';
        return {
          offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
          interestCostNow: interest.loss, expectedDirectCash: 0, hitProbability, netUtilityScore,
          recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier,
          reason: `EV de mejora en sobre Buffoon (vender+elegir con ${owned?.length ?? slots}/${slots} huecos, ${pack.offered} comodines, ~${pct(hitProbability)} de mejora útil${cleanNote}).`,
        };
      }
      if (hasRedCard && redCardSkipFloor > 0 && !(interest.breaksMaxCap && context.baseStable === true && !isUnstable)
        && (interest.loss === 0 || (interest.loss <= 1 && (!interest.hasInterest || isUnstable || moneyAfter >= Math.max(0, interest.capDollars - 5))))) {
        const netUtilityScore = redCardSkipFloor + hallucinationBonus - effectiveCost;
        const strongRed = netUtilityScore > 0 && interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars);
        const tier: PackEvTier = strongRed ? 'strong' : (netUtilityScore > 0 ? 'moderate' : 'pass');
        return {
          offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
          interestCostNow: interest.loss, expectedDirectCash: 0, hitProbability: 1, netUtilityScore,
          recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier,
          reason: 'Tarjeta roja garantiza +3 Mult permanente al omitir el sobre (y permite revisar si sale un Negativo).',
        };
      }
      return basePass('Sin huecos libres ni pieza claramente reemplazable para comodines del sobre.', 0, 0, interest.loss);
    }
    const openSlots = slots - owned.length;
    const pCardHit = baseUsefulRate * (1 - rentalRate);
    const hitProbability = 1 - (1 - pCardHit) ** pack.offered;
    const cheapMultiOffer = interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars)
      && openSlots >= 1 && pack.offered >= 4 && price <= rerollCost;
    const emptySlotUrgency = owned.length === 0 ? 11.5 : (owned.length === 1 && (ante === null || ante <= 2)) ? 8.0 : (openSlots >= 2 || cheapMultiOffer) ? 5.5 : 3.0;
    const sizeMultiplier = pack.choose >= 2 ? 1.25 : 1.0;
    const preBossThin = !context.simulated && ante === 2 && value(state.observed.nextBlind)?.kind === 'boss' && owned.length <= 2;
    const instabilityBonus = (context.simulated && context.baseStable === false) ? 4.0 : (context.laterUnstable || preBossThin) ? 2.5 : 0;
    const netUtilityScore = Math.max(
      hitProbability * emptySlotUrgency * sizeMultiplier + instabilityBonus + redCardBonus,
      redCardSkipFloor
    ) + hallucinationBonus - effectiveCost;
    const blockedByCap = interest.breaksMaxCap && context.baseStable === true;
    const blockedByEndgame = finalBossShop && context.baseStable === true;
    const earlyEmpty = owned.length === 0 && (ante === null || ante <= 2);
    const earlyThin = (owned.length <= 1 && ante !== null && ante <= 2
      && (interest.loss === 0 || (!context.simulated && moneyAfter >= 10) || (!interest.breaksMaxCap && moneyAfter >= 5)))
      || (preBossThin && interest.loss <= 1 && moneyAfter >= 15);
    const unstableNeed = context.simulated && context.baseStable === false;
    const redCardGrowth = redCardSkipFloor > 0 && interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars);
    const surplusGrowth = (interest.loss === 0 && openSlots >= 2 && (context.laterUnstable === true || !context.simulated))
      || cheapMultiOffer || redCardGrowth;
    const strong = !blockedByCap && !blockedByEndgame && netUtilityScore > 0
      && (earlyEmpty || unstableNeed || earlyThin || surplusGrowth);
    const tier: PackEvTier = strong ? 'strong' : (!blockedByCap && !blockedByEndgame && netUtilityScore > 0 ? 'moderate' : 'pass');
    const cleanNote = rentalRate > 0 ? `, ~${pct(pNonRental)} sin alquiler` : '';
    const reason = `EV de pool (contenido oculto): ${pack.offered} comodines (~${pct(hitProbability)} de acierto útil${cleanNote}) con ${owned.length}/${slots} huecos.`;
    return {
      offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
      interestCostNow: interest.loss, expectedDirectCash: 0, hitProbability, netUtilityScore,
      recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier, reason,
    };
  }

  if (family === 'arcana') {
    if (firstShop || money < 10) {
      return basePass('En tienda 1 o con menos de $10 conviene priorizar comodines y base de interés.', 0, 0, interest.loss);
    }
    const sellSum = knownJokerSellSum(state);
    const expectedDirectCash = arcanaDirectCashEv(pack.offered, pack.choose, moneyAfter, sellSum);
    const econHitProb = hypergeomAtLeastOne(PACK_POOL_CONSTANTS.tarotPoolSize, 2, pack.offered);
    const deckHitProb = hypergeomAtLeastOne(PACK_POOL_CONSTANTS.tarotPoolSize, PACK_POOL_CONSTANTS.highImpactTarots, pack.offered);
    const deckScale = finalBossShop && context.baseStable ? 0.4 : 1.0;
    const deckUtility = deckHitProb * (pack.choose >= 2 ? 4.8 : 2.6) * deckScale;
    const netUtilityScore = expectedDirectCash + deckUtility + hallucinationBonus + redCardBonus - effectiveCost;
    const selfFunding = expectedDirectCash >= effectiveCost;
    const preservesCap = interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars);
    const fallbackMid = (!context.simulated || isUnstable) && ante !== null && ante >= 2 && moneyAfter >= 8 && interest.loss <= 1 && netUtilityScore >= 1.0;
    const blocked = (interest.breaksMaxCap && context.baseStable === true && !selfFunding) || (finalBossShop && context.baseStable === true && !selfFunding);
    const strong = !blocked && netUtilityScore > 0 && (selfFunding || preservesCap || fallbackMid);
    const tier: PackEvTier = strong ? 'strong' : (!blocked && netUtilityScore > 0 ? 'moderate' : 'pass');
    const cashTxt = expectedDirectCash >= 1 ? ` (~$${expectedDirectCash.toFixed(1)} esperados por Ermitaño/Templanza)` : '';
    const reason = `EV de pool (contenido oculto): ${pack.offered} Tarots, ${pct(econHitProb)} de caja${cashTxt} y ${pct(deckHitProb)} de mejora de mazo.`;
    return {
      offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
      interestCostNow: interest.loss, expectedDirectCash, hitProbability: Math.max(econHitProb, deckHitProb),
      netUtilityScore, recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier, reason,
    };
  }

  if (family === 'celestial') {
    const hasTelescope = vouchers.includes('v_telescope');
    const hasConstellation = owned?.some(j => j.catalogId === 'constellation') ?? false;
    if (firstShop && !hasTelescope && !hasConstellation) {
      return basePass('En tienda 1 sin Telescopio ni Constelación conviene asegurar comodines o interés.', 0, 0, interest.loss);
    }
    let primaryHand = inferPrimaryHand(state);
    if (!primaryHand) {
      const bases = value(state.observed.handBases);
      const counts = value(state.observed.jokerContext)?.handCounts;
      const ranked = (Object.keys(HAND_NAMES) as Array<keyof typeof HAND_NAMES>).map(hand => {
        const entry = bases && 'values' in bases
          ? (bases.values as Record<string, Fact<{ level: number }> | undefined>)[hand]
          : undefined;
        return { hand, level: value(entry)?.level ?? 1, played: value(counts?.[hand]) ?? 0 };
      }).sort((a, b) => (b.level - a.level) || (b.played - a.played));
      const top = ranked[0], second = ranked[1];
      if (top && top.level >= 2 && (!second || top.level > second.level)) primaryHand = top.hand;
      else {
        const byPlayed = [...ranked].sort((a, b) => (b.played - a.played) || (b.level - a.level));
        const pTop = byPlayed[0], pSecond = byPlayed[1];
        if (pTop && pTop.played >= 4 && (!pSecond || pTop.played >= pSecond.played + 2)) primaryHand = pTop.hand;
      }
    }
    const visibleHands = value(value(state.observed.jokerContext)?.visibleHands) ?? [];
    const secretCount = visibleHands.filter(h => SECRET_HANDS.has(h)).length;
    const poolSize = PACK_POOL_CONSTANTS.basePlanetPoolSize + secretCount;
    const hasObservedPlays = Object.values(value(state.observed.jokerContext)?.handCounts ?? {}).some(f => f?.status === 'known' && f.value > 0);
    const guaranteedPrimary = hasTelescope && (primaryHand !== null || hasObservedPlays || value(state.observed.deckId) === 'nebula');
    const hitProbability = guaranteedPrimary || hasConstellation ? 1 : hypergeomAtLeastOne(poolSize, 1, pack.offered);
    const primaryUtility = guaranteedPrimary ? (pack.choose >= 2 ? 10.5 : 8.5)
      : hasConstellation ? (pack.choose >= 2 ? 10.0 : 7.5)
      : primaryHand !== null ? (pack.choose >= 2 ? 13.0 : 10.5)
      : 4.0;
    const backupUtility = !guaranteedPrimary && !hasConstellation && primaryHand !== null
      ? (1 - hitProbability) * (pack.choose >= 2 ? 3.0 : 1.5)
      : 0;
    const netUtilityScore = hitProbability * primaryUtility + backupUtility + hallucinationBonus + redCardBonus - effectiveCost;
    const blockedByCap = interest.breaksMaxCap && context.baseStable === true;
    const telescopeStrong = guaranteedPrimary && !blockedByCap
      && (interest.loss === 0 || (!context.simulated && moneyAfter >= 5) || (context.simulated && context.baseStable === false));
    const constellationStrong = hasConstellation && !blockedByCap && !finalBossShop
      && (interest.loss === 0 || (interest.hasInterest && moneyAfter >= interest.capDollars));
    const surplusScaling = primaryHand !== null && (
      (interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars)
        && (context.laterUnstable === true
          || isUnstable
          || finalBossShop
          || (!context.simulated && ante !== null && ante >= 3 && (!interest.hasInterest || moneyAfter >= interest.capDollars + 5))))
      || (isUnstable && interest.loss <= 1 && moneyAfter >= 0)
    );
    const strong = netUtilityScore > 0 && (telescopeStrong || constellationStrong || surplusScaling);
    const tier: PackEvTier = strong ? 'strong' : (!blockedByCap && netUtilityScore > 0 ? 'moderate' : 'pass');
    const handLabel = primaryHand ? HAND_NAMES[primaryHand] : 'tu mano principal';
    const reason = guaranteedPrimary
      ? `Telescopio garantiza ${handLabel} dentro del sobre (${pack.offered} planetas, regla exacta).`
      : hasConstellation
      ? `Constelación suma +${pack.choose >= 2 ? '0.2x' : '0.1x'} Mult garantizado al usar ${pack.choose >= 2 ? 'dos planetas' : 'un planeta'} del sobre.`
      : `EV de pool (contenido oculto): ${pct(hitProbability)} de ver ${handLabel} (${pack.offered}/${poolSize}) sin romper interés.`;
    return {
      offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
      interestCostNow: interest.loss, expectedDirectCash: 0, hitProbability, netUtilityScore,
      recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier, reason,
    };
  }

  if (family === 'spectral') {
    const handSize = value(state.observed.resources.handSize) ?? 8;
    const fullSlots = slots !== undefined && owned !== undefined && owned.length >= slots;
    const spectralHighCash = interest.hasInterest ? Math.min(30, interest.capDollars + 5) : 30;
    const lateFullBlocked = (ante !== null && ante >= 8 && fullSlots)
      || (ante !== null && ante >= 6 && fullSlots && (moneyAfter >= spectralHighCash || !interest.hasInterest || moneyAfter >= interest.capDollars + 15))
      || (finalBossShop && fullSlots);
    const extraHits = (moneyAfter <= 10 ? 1 : 0)
      + (owned?.length === 1 ? 1 : 0)
      + ((owned?.length ?? 0) >= 1 && handSize >= 8 && (ante === null || ante <= 6) ? 1 : 0);
    const hits = Math.min(PACK_POOL_CONSTANTS.spectralPackPoolSize, PACK_POOL_CONSTANTS.baseHighImpactSpectrals + extraHits);
    const hitProbability = hypergeomAtLeastOne(PACK_POOL_CONSTANTS.spectralPackPoolSize, hits, pack.offered);
    const expectedDirectCash = (pack.offered / PACK_POOL_CONSTANTS.spectralPackPoolSize) * PACK_POOL_CONSTANTS.immolateCash;
    if (lateFullBlocked) {
      return basePass(
        'En juego tardío con comodines llenos, el Spectral Pack conlleva riesgo de destrucción y pocas rondas para amortizar sellos.',
        hitProbability, expectedDirectCash, interest.loss,
      );
    }
    const utility = expectedDirectCash + hitProbability * (pack.choose >= 2 ? 7.5 : 4.8) + hallucinationBonus;
    const netUtilityScore = utility - effectiveCost;
    const blocked = (interest.breaksMaxCap && context.baseStable === true) || (finalBossShop && context.baseStable === true);
    const earlyOpportunity = ante !== null && ante <= 2 && (owned?.length ?? 0) <= 2 && moneyAfter >= 0;
    const surplusOpportunity = interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars);
    const strong = !blocked && netUtilityScore > 0 && (surplusOpportunity || earlyOpportunity);
    const tier: PackEvTier = strong ? 'strong' : (!blocked && netUtilityScore > 0 ? 'moderate' : 'pass');
    const reason = `EV de pool (contenido oculto): ${pack.offered} Espectrales (~${pct(hitProbability)} de sello/Inmolación/Aura/Críptido).`;
    return {
      offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
      interestCostNow: interest.loss, expectedDirectCash, hitProbability, netUtilityScore,
      recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier, reason,
    };
  }

  // Standard Pack: deck dilution makes EV negative unless Hologram (+0.25x Mult) or Red Card (+3 Mult on skip).
  const hasHologram = owned?.some(j => j.catalogId === 'hologram') ?? false;
  if (!hasHologram) {
    if (hasRedCard && redCardSkipFloor > 0 && !(interest.breaksMaxCap && context.baseStable === true && !isUnstable)
      && (interest.loss === 0 || (interest.loss <= 1 && (!interest.hasInterest || isUnstable || moneyAfter >= Math.max(0, interest.capDollars - 5))))) {
      const netUtilityScore = redCardSkipFloor + hallucinationBonus - effectiveCost;
      const strongRed = netUtilityScore > 0 && interest.loss === 0 && (!interest.hasInterest || moneyAfter >= interest.capDollars);
      const tier: PackEvTier = strongRed ? 'strong' : (netUtilityScore > 0 ? 'moderate' : 'pass');
      return {
        offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
        interestCostNow: interest.loss, expectedDirectCash: 0, hitProbability: 1, netUtilityScore,
        recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier,
        reason: 'Tarjeta roja garantiza +3 Mult permanente al omitir el sobre (y te deja ver sellos/ediciones antes de omitir).',
      };
    }
    return basePass('Añadir naipes aleatorios diluye el mazo; EV negativo sin Holograma.', 0, 0, interest.loss);
  }
  const hitProbability = 1;
  const netUtilityScore = (pack.choose >= 2 ? 10.0 : 7.0) + hallucinationBonus - effectiveCost;
  const blocked = (interest.breaksMaxCap && context.baseStable === true) || (finalBossShop && context.baseStable === true);
  const holoCapFloor = interest.hasInterest ? Math.min(25, interest.capDollars) : 0;
  const strong = !blocked && netUtilityScore > 0
    && (interest.loss === 0
      || (!context.simulated && interest.loss <= 1 && moneyAfter >= holoCapFloor)
      || isUnstable
      || context.laterUnstable === true);
  const tier: PackEvTier = strong ? 'strong' : (!blocked && netUtilityScore > 0 ? 'moderate' : 'pass');
  const reason = `Holograma garantiza +${pack.choose >= 2 ? '0.5x' : '0.25x'} Mult permanente al añadir cartas del sobre.`;
  return {
    offerId: offer.offerId, catalogId: offer.catalogId, name: pack.name, family, size, price, moneyAfter,
    interestCostNow: interest.loss, expectedDirectCash: 0, hitProbability, netUtilityScore,
    recommended: tier === 'strong', recommendedSignal: signalForTier(tier, netUtilityScore), tier, reason,
  };
}

/** Rank all affordable legal paid packs in the current shop by closed-form pool EV. */
export function evaluateShopPackEvs(state: GameStateV02, context: PackEvContext): PackEvAssessment[] {
  const shop = value(state.observed.shop);
  if (!shop?.packOffers?.length) return [];
  const list: PackEvAssessment[] = [];
  for (const offer of shop.packOffers) {
    const assessed = evaluatePackOfferEv(state, offer, context);
    if (assessed) list.push(assessed);
  }
  list.sort((a, b) =>
    (Number(b.tier === 'strong') - Number(a.tier === 'strong'))
    || (b.netUtilityScore - a.netUtilityScore)
    || (a.interestCostNow - b.interestCostNow)
    || (a.price - b.price)
  );
  return list;
}

/** Best strongly-recommended paid booster pack, or null if none clears its pool EV & interest gates. */
export function bestPackEvRecommendation(state: GameStateV02, context: PackEvContext): PackEvAssessment | null {
  const ranked = evaluateShopPackEvs(state, context);
  const top = ranked[0];
  return top && top.recommended ? top : null;
}
