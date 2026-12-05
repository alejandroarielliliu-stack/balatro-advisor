import type { EngineOptions, EngineResult } from '../rules/core.js';
import { applyGameEvent } from '../rules/full-events.js';
import type { GameEvent } from '../rules/full-events.js';
import { applyPackAction } from '../rules/pack-shop.js';
import { observedRerollQuote } from '../rules/reroll-quote.js';
import { applyShopAction, shopPurchaseInstanceId } from '../rules/shop.js';
import type { ShopAction } from '../rules/shop.js';
import { applyTarotAction, tarotDefinition } from '../rules/tarot.js';
import { moneyTarotDefinition } from '../rules/tarot-money.js';
import { applyVoucherPurchase } from '../rules/voucher-shop.js';
import { applyShopPlayingCard } from '../rules/shop-playing-card.js';
import type { ShopPlayingCardAction } from '../state/shop-consumable-contract.js';
import type { VoucherPurchaseAction } from '../rules/voucher-shop.js';
import type { Fact, GameState, GameStateV02, Issue } from '../state/model.js';
import type { PackAction, PackContext } from '../state/pack-contract.js';
import { projectShopConsumable, projectShopConsumablePurchase } from './shop-reveals.js';

export type ShopSequenceAction =
  | Extract<ShopAction, { type: 'buy' | 'sell' }>
  | VoucherPurchaseAction
  | ShopPlayingCardAction
  | Extract<PackAction, { type: 'buy_pack' | 'choose_pack_item' | 'skip_open_pack' | 'sell_pack_joker' }>
  | Extract<GameEvent, { type: 'reroll' | 'use_consumable' | 'sell_consumable' }>
  | { type: 'buy_consumable'; offerId: string }
  | { type: 'buy_use_consumable'; offerId: string }
  | { type: 'use_tarot'; instanceId: string; targetCardIds: string[] };

export interface ShopSequencePlan {
  actions: ShopSequenceAction[];
  state: GameStateV02;
  /** Includes the starting balance, followed by one balance per operation. */
  balances: (number | null)[];
}

export interface ShopObservationSequence extends ShopSequencePlan {
  reason: 'pack_contents' | 'reroll_offers';
  moneyAfter: number | null;
}

export interface BlockedShopSequence {
  actions: ShopSequenceAction[];
  errors: Issue[];
  status: 'illegal' | 'unknown';
}

export interface ShopSequenceReport {
  plans: ShopSequencePlan[];
  observations: ShopObservationSequence[];
  blocked: BlockedShopSequence[];
  truncated: boolean;
}

export interface ShopSequenceOptions extends Pick<EngineOptions, 'requireObserved'> {
  /** Limit on attempted operations, including branches rejected by the rules. */
  maxAttempts?: number;
}

const DEFAULT_ATTEMPTS = 128;
const MAX_ATTEMPTS = 256;
const ILLEGAL = new Set([
  'no_slots', 'insufficient_money', 'eternal_joker', 'voucher_already_owned',
  'missing_prerequisite', 'pack_hand_not_ready',
]);

const value = <T>(fact: Fact<T> | undefined) => fact?.status === 'known' ? fact.value : undefined;
const balance = (state: GameStateV02) => value(state.observed.money) ?? null;

function* targetSets(ids: readonly string[], size: number, start = 0, selected: string[] = []): Generator<string[]> {
  if (selected.length === size) {
    yield selected;
    return;
  }
  for (let index = start; index <= ids.length - (size - selected.length); index++) {
    yield* targetSets(ids, size, index + 1, [...selected, ids[index]!]);
  }
}

function* packActions(context: PackContext, state: GameStateV02): Generator<ShopSequenceAction> {
  const contents = value(context.contents);
  if (!contents) return;
  yield { type: 'skip_open_pack' };
  const owned = value(state.observed.jokers) ?? [];
  for (const joker of owned) yield { type: 'sell_pack_joker', instanceId: joker.instanceId };
  for (const entry of contents) {
    if (context.selectedEntryIds.includes(entry.entryId)) continue;
    const definition = entry.kind === 'tarot' ? tarotDefinition(entry.catalogId) : undefined;
    const hand = value(context.heldCardIds);
    if (!definition || !hand?.length) {
      // The engine can explain why an observed but unsupported/targetless item is blocked.
      yield { type: 'choose_pack_item', entryId: entry.entryId };
      continue;
    }
    for (let count = 1; count <= Math.min(definition.maxTargets, hand.length); count++) {
      for (const targetCardIds of targetSets(hand, count)) {
        yield { type: 'choose_pack_item', entryId: entry.entryId, targetCardIds };
      }
    }
  }
}

function* listedActions(state: GameStateV02): Generator<ShopSequenceAction> {
  if (state.phase === 'open_pack') {
    if (state.phaseData.context) yield* packActions(state.phaseData.context, state);
    return;
  }
  if (state.phase !== 'shop') return;
  const shop = value(state.observed.shop);
  if (!shop) return;
  const owned = value(state.observed.jokers) ?? [];
  for (const offer of shop.cardOffers) {
    if (offer.kind === 'joker') {
      yield { type: 'buy', offerId: offer.offerId, instanceId: shopPurchaseInstanceId(offer.offerId, owned) };
    } else if (offer.card) {
      yield { type: 'buy_playing_card', offerId: offer.offerId };
    } else {
      yield { type: 'buy_use_consumable', offerId: offer.offerId };
      yield { type: 'buy_consumable', offerId: offer.offerId };
    }
  }
  for (const offer of shop.voucherOffers ?? []) yield { type: 'buy_voucher', offerId: offer.offerId };
  for (const joker of owned) yield { type: 'sell', instanceId: joker.instanceId };
  const consumables = value(value(state.observed.jokerContext)?.consumables) ?? [];
  for (const item of consumables) {
    yield { type: 'sell_consumable', instanceId: item.instanceId };
    yield moneyTarotDefinition(item.catalogId)
      ? { type: 'use_tarot', instanceId: item.instanceId, targetCardIds: [] }
      : { type: 'use_consumable', instanceId: item.instanceId };
  }
  for (const offer of shop.packOffers ?? []) yield { type: 'buy_pack', offerId: offer.offerId };
  if (observedRerollQuote(state) !== null || value(state.observed.jokerContext)?.visibleRerollCost) yield { type: 'reroll' };
}

function applyOperation(state: GameStateV02, action: ShopSequenceAction, options: EngineOptions): EngineResult<{ state: GameState }> {
  const mutation = { expectedRevision: state.revision, updatedAt: state.updatedAt };
  switch (action.type) {
    case 'buy':
    case 'sell':
      return applyShopAction(state, action, mutation, options);
    case 'buy_voucher':
      return applyVoucherPurchase(state, action, mutation, options);
    case 'buy_playing_card':
      return applyShopPlayingCard(state, action, mutation, options);
    case 'buy_pack':
    case 'choose_pack_item':
    case 'skip_open_pack':
    case 'sell_pack_joker':
      return applyPackAction(state, action, mutation, options);
    case 'buy_use_consumable':
      return projectShopConsumable(state, action.offerId, options);
    case 'buy_consumable':
      return projectShopConsumablePurchase(state, action.offerId, options);
    case 'use_tarot':
      return applyTarotAction(state, action, mutation, options);
    case 'reroll':
    case 'use_consumable':
    case 'sell_consumable':
      return applyGameEvent(state, action, mutation, options);
  }
}

function coverageIssues(state: GameStateV02): Issue[] {
  const problems: Issue[] = [];
  if (state.phase !== 'shop' && state.phase !== 'open_pack') {
    return [{ path: '$.phase', code: 'wrong_phase', message: 'La partida debe estar en tienda o en un sobre abierto.' }];
  }
  if (state.observed.jokers.status === 'unknown') {
    problems.push({ path: '$.observed.jokers', code: 'unknown_data', message: state.observed.jokers.reason });
  }
  const consumables = value(state.observed.jokerContext)?.consumables;
  if (consumables?.status === 'unknown') {
    problems.push({ path: '$.observed.jokerContext.consumables', code: 'unknown_data', message: 'Registra los consumibles actuales o confirma que la bandeja está vacía.' });
  }
  const shop = value(state.observed.shop);
  if (!shop) {
    problems.push({ path: '$.observed.shop', code: 'unknown_data', message: 'Falta registrar las ofertas de la tienda.' });
  } else if (shop.ignoredOtherOffers.length) {
    problems.push({ path: '$.observed.shop.ignoredOtherOffers', code: 'incomplete_offers', message: 'Hay ofertas visibles sin transcribir.' });
  }
  if (state.phase === 'open_pack' && state.phaseData.context?.contents.status !== 'known') {
    problems.push({ path: '$.phaseData.context.contents', code: 'unknown_data', message: 'Falta registrar el contenido del sobre abierto.' });
  }
  return problems;
}

/** Explore up to two ordered operations on detached states. Opening or refreshing
 * stock always ends the projected plan at the observation boundary. */
export function enumerateShopSequences(state: GameStateV02, options: ShopSequenceOptions = {}): ShopSequenceReport {
  const { maxAttempts, ...engineOptions } = options;
  let remaining = maxAttempts !== undefined && Number.isSafeInteger(maxAttempts) && maxAttempts > 0
    ? Math.min(maxAttempts, MAX_ATTEMPTS) : DEFAULT_ATTEMPTS;
  const baseline: ShopSequencePlan = { actions: [], state: structuredClone(state), balances: [balance(state)] };
  const report: ShopSequenceReport = { plans: [baseline], observations: [], blocked: [], truncated: false };
  const coverage = coverageIssues(state);
  if (coverage.length) report.blocked.push({ actions: [], status: 'unknown', errors: coverage });

  function attempt(prefix: ShopSequencePlan, action: ShopSequenceAction): void {
    if (!remaining) {
      report.truncated = true;
      return;
    }
    remaining--;
    const actions = [...prefix.actions, action];
    const result = applyOperation(prefix.state, action, engineOptions);
    if (!result.ok) {
      report.blocked.push({
        actions,
        status: result.errors.every(error => ILLEGAL.has(error.code)) ? 'illegal' : 'unknown',
        errors: result.errors,
      });
      return;
    }
    if (result.value.state.schemaVersion !== '0.2') {
      report.blocked.push({
        actions, status: 'unknown',
        errors: [{ path: '$.schemaVersion', code: 'unsupported_schema', message: 'La proyección necesita el formato 0.2.' }],
      });
      return;
    }
    const after = result.value.state;
    const plan = { actions, state: after, balances: [...prefix.balances, balance(after)] };
    if (action.type === 'buy_pack' || action.type === 'reroll') {
      report.observations.push({
        ...plan, reason: action.type === 'buy_pack' ? 'pack_contents' : 'reroll_offers', moneyAfter: balance(after),
      });
    } else {
      report.plans.push(plan);
    }
  }

  for (const action of listedActions(baseline.state)) {
    attempt(baseline, action);
    if (report.truncated) return report;
  }
  const singleSteps = report.plans.slice(1);
  // Spend the remaining budget on replacements first. Every prefix is legal
  // on its own, and the purchase uses its revised inventory, prices and balance.
  const replacement = (prefix: ShopSequencePlan, action: ShopSequenceAction) =>
    prefix.actions[0]?.type === 'sell' && action.type === 'buy' ||
    prefix.actions[0]?.type === 'sell_pack_joker' && action.type === 'choose_pack_item';
  for (const replacementsOnly of [true, false]) {
    for (const prefix of singleSteps) {
      if (replacementsOnly && !['sell', 'sell_pack_joker'].includes(prefix.actions[0]!.type)) continue;
      for (const action of listedActions(prefix.state)) {
        if (replacementsOnly !== replacement(prefix, action)) continue;
        attempt(prefix, action);
        if (report.truncated) return report;
      }
    }
  }
  return report;
}
