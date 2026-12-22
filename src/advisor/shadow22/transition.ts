import { applyShopAction, shopPurchaseInstanceId } from '../../rules/shop.js';
import { applyVoucherPurchase } from '../../rules/voucher-shop.js';
import { applyPackAction } from '../../rules/pack-shop.js';
import { applyShopPlayingCard } from '../../rules/shop-playing-card.js';
import type { GameStateV02, Issue } from '../../state/model.js';
import { revalidateSwapPostSell, validateSwapPreSell } from './actions.js';
import type { ExecutorCapabilities, StructuredShopStep, SwapValidationResult } from './contract.js';

export interface ShopTransitionPreview {
  readonly ok: boolean;
  readonly state: GameStateV02 | null;
  readonly errors: readonly Issue[];
  readonly legalBasis: 'h2_verified' | 'rejected';
}

export interface SwapSequencePreview {
  readonly ok: boolean;
  readonly preSell: SwapValidationResult;
  readonly afterSellState: GameStateV02 | null;
  readonly postSell: SwapValidationResult | null;
  readonly finalState: GameStateV02 | null;
  readonly errors: readonly Issue[];
}

/** Pure deterministic single-step shop transition via rules/* (never mutates `state`). */
export function previewStructuredShopStep(
  state: GameStateV02,
  step: StructuredShopStep,
): ShopTransitionPreview {
  const mutation = { expectedRevision: state.revision, updatedAt: state.updatedAt };
  if (step.kind === 'hold') {
    return { ok: true, state: structuredClone(state), errors: [], legalBasis: 'h2_verified' };
  }
  if (step.kind === 'sell_joker') {
    const res = applyShopAction(state, { type: 'sell', instanceId: step.sellInstanceId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'buy_joker') {
    const owned = state.observed.jokers.status === 'known' ? state.observed.jokers.value : [];
    const instanceId = shopPurchaseInstanceId(step.offerId, owned);
    const res = applyShopAction(state, { type: 'buy', offerId: step.offerId, instanceId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'buy_voucher') {
    const res = applyVoucherPurchase(state, { type: 'buy_voucher', offerId: step.offerId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'open_pack') {
    const res = applyPackAction(state, { type: 'buy_pack', offerId: step.offerId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  if (step.kind === 'buy_playing_card') {
    const res = applyShopPlayingCard(state, { type: 'buy_playing_card', offerId: step.offerId }, mutation);
    return res.ok && res.value.state.schemaVersion === '0.2'
      ? { ok: true, state: res.value.state, errors: [], legalBasis: 'h2_verified' }
      : { ok: false, state: null, errors: res.ok ? [] : res.errors, legalBasis: 'rejected' };
  }
  return {
    ok: false,
    state: null,
    errors: [{ path: '$step', code: 'unsupported_step', message: `Paso no determinista o sin transición H2 directa: ${step.kind}.` }],
    legalBasis: 'rejected',
  };
}

/** Execute a full pure pre-sell -> sell -> post-sell revalidation -> buy preview for a joker swap. */
export function previewSwapSequence(
  state: GameStateV02,
  sellInstanceId: string,
  offerId: string,
  expectedCatalogId?: string,
  caps: ExecutorCapabilities = {},
): SwapSequencePreview {
  const preSell = validateSwapPreSell(state, sellInstanceId, offerId, caps);
  if (!preSell.ok) {
    return { ok: false, preSell, afterSellState: null, postSell: null, finalState: null, errors: [] };
  }
  const sellRes = previewStructuredShopStep(state, { kind: 'sell_joker', sellInstanceId });
  if (!sellRes.ok || !sellRes.state) {
    return { ok: false, preSell, afterSellState: null, postSell: null, finalState: null, errors: sellRes.errors };
  }
  const postSell = revalidateSwapPostSell(sellRes.state, offerId, expectedCatalogId, caps);
  if (!postSell.ok) {
    return { ok: false, preSell, afterSellState: sellRes.state, postSell, finalState: null, errors: [] };
  }
  const buyRes = previewStructuredShopStep(sellRes.state, { kind: 'buy_joker', offerId });
  return {
    ok: buyRes.ok,
    preSell,
    afterSellState: sellRes.state,
    postSell,
    finalState: buyRes.state,
    errors: buyRes.errors,
  };
}
