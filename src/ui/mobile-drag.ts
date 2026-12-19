import type {GameState} from '../state/model.js';
import {hideBalatroTooltip} from './balatro-tooltip.js';
import {
 computeReorderTargetIndex,
 evaluateOwnedConsumableDragZones,
 evaluateOwnedJokerDragZones,
 evaluateShopDragZones,
} from './mobile-drag-rules.js';
import type {DragZoneSpec,ShopDragOfferKind} from './mobile-drag-rules.js';
import {layoutPoint} from './orientation.js';

type Binding = Pick<GameState, 'runId' | 'revision'>;

export interface MobileDragControllerOptions {
 host: HTMLElement;
 stage: HTMLElement;
 jokerTray: HTMLElement;
 consumableTray: HTMLElement;
 snapshot(): {state: GameState | null; writable: boolean; dirty: boolean};
 closeShopInline(): void;
 reportError(message: string): void;
 buyShopOffer(kind: ShopDragOfferKind, offerId: string, useNow: boolean, binding: Binding): string | null;
 sellOwnedJoker(instanceId: string, binding: Binding): string | null;
 reorderOwnedJoker(instanceId: string, targetIndex: number, binding: Binding): string | null;
 sellOwnedConsumable(instanceId: string, binding: Binding): string | null;
 useOwnedConsumable(instanceId: string, mode: 'direct_consumable' | 'money_tarot' | 'target_tarot', trigger: HTMLElement, binding: Binding): string | null;
 reorderOwnedConsumable(instanceId: string, targetIndex: number, binding: Binding): string | null;
}

type DragSource =
 | {type: 'shop'; offerId: string; offerKind: ShopDragOfferKind; element: HTMLElement}
 | {type: 'owned_joker'; instanceId: string; sourceIndex: number; element: HTMLElement}
 | {type: 'owned_consumable'; instanceId: string; sourceIndex: number; element: HTMLElement};

interface StageRect {
 left: number;
 top: number;
 right: number;
 bottom: number;
 width: number;
 height: number;
}

interface ActiveDrag {
 pointerId: number;
 source: DragSource;
 binding: Binding;
 startLogicalX: number;
 startLogicalY: number;
 lastStageX: number;
 grabOffsetX: number;
 grabOffsetY: number;
 dragging: boolean;
 zones: Map<'buy' | 'buy_and_use' | 'sell' | 'use', DragZoneSpec>;
 hoveredZone: 'buy' | 'buy_and_use' | 'sell' | 'use' | null;
 canReorder: boolean;
 reorderTargetIndex: number | null;
}

const DRAG_THRESHOLD_PX = 10;

/** Touch-only browser detection helper. */
export function isMobileDragEnabled(): boolean {
 if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
 return window.matchMedia('(pointer: coarse)').matches && window.matchMedia('(hover: none)').matches;
}

/** Unified Balatro drag-and-drop is enabled on both PC (mouse) and mobile browsers (touch), coexisting with click buttons. */
export function isTableDragEnabled(): boolean {
 return typeof window !== 'undefined';
}

function logicalBounds(element: Element): StageRect {
 const rect = element.getBoundingClientRect();
 const corners = [
  layoutPoint(rect.left, rect.top),
  layoutPoint(rect.right, rect.top),
  layoutPoint(rect.left, rect.bottom),
  layoutPoint(rect.right, rect.bottom),
 ];
 const xs = corners.map(p => p.x);
 const ys = corners.map(p => p.y);
 const left = Math.min(...xs);
 const right = Math.max(...xs);
 const top = Math.min(...ys);
 const bottom = Math.max(...ys);
 return {left, top, right, bottom, width: right - left, height: bottom - top};
}

function stageMetrics(stage: HTMLElement) {
 const bounds = logicalBounds(stage);
 const scaleX = stage.offsetWidth > 0 ? bounds.width / stage.offsetWidth : 1;
 const scaleY = stage.offsetHeight > 0 ? bounds.height / stage.offsetHeight : 1;
 return {
  left: bounds.left,
  top: bounds.top,
  scaleX: scaleX > 0.05 ? scaleX : 1,
  scaleY: scaleY > 0.05 ? scaleY : 1,
 };
}

function clientToStage(stage: HTMLElement, clientX: number, clientY: number): {x: number; y: number; logicalX: number; logicalY: number} {
 const lp = layoutPoint(clientX, clientY);
 const m = stageMetrics(stage);
 return {
  x: (lp.x - m.left) / m.scaleX,
  y: (lp.y - m.top) / m.scaleY,
  logicalX: lp.x,
  logicalY: lp.y,
 };
}

function elementInStage(stage: HTMLElement, element: Element): StageRect {
 const b = logicalBounds(element);
 const m = stageMetrics(stage);
 const left = (b.left - m.left) / m.scaleX;
 const right = (b.right - m.left) / m.scaleX;
 const top = (b.top - m.top) / m.scaleY;
 const bottom = (b.bottom - m.top) / m.scaleY;
 return {left, top, right, bottom, width: right - left, height: bottom - top};
}

function createZoneElement(zoneKey: 'buy' | 'buy_and_use' | 'sell' | 'use'): HTMLElement {
 const zone = document.createElement('div');
 zone.className = 'mobile-drag-zone';
 zone.dataset.zone = zoneKey;
 zone.hidden = true;
 zone.setAttribute('aria-hidden', 'true');
 const label = document.createElement('span');
 label.className = 'mobile-drag-zone-label';
 const amount = document.createElement('strong');
 amount.className = 'mobile-drag-zone-amount';
 const hint = document.createElement('small');
 hint.className = 'mobile-drag-zone-hint';
 zone.append(label, amount, hint);
 return zone;
}

function paintZoneElement(node: HTMLElement, spec: DragZoneSpec | undefined): void {
 if (!spec) {
  node.hidden = true;
  delete node.dataset.hover;
  delete node.dataset.disabled;
  delete node.dataset.sellSide;
  return;
 }
 node.hidden = false;
 node.dataset.disabled = String(!spec.enabled);
 if (spec.sellSide) node.dataset.sellSide = spec.sellSide;
 else delete node.dataset.sellSide;
 const label = node.querySelector<HTMLElement>('.mobile-drag-zone-label')!;
 const amount = node.querySelector<HTMLElement>('.mobile-drag-zone-amount')!;
 const hint = node.querySelector<HTMLElement>('.mobile-drag-zone-hint')!;
 label.textContent = spec.label;
 amount.textContent = spec.amountText;
 amount.hidden = !spec.amountText;
 hint.textContent = spec.hint ?? '';
 hint.hidden = !spec.hint;
}

function buildGhostClone(source: HTMLElement, rect: StageRect): HTMLElement {
 // Use a <div> wrapper (not <button>) so global button chrome in mesa.css never paints behind dragged cards.
 const wrapper = document.createElement('div');
 wrapper.className = source.className;
 wrapper.classList.remove('is-mobile-drag-source');
 for (const attr of Array.from(source.attributes)) {
  if (attr.name.startsWith('data-')) wrapper.setAttribute(attr.name, attr.value);
 }
 for (const child of Array.from(source.childNodes)) {
  wrapper.append(child.cloneNode(true));
 }
 wrapper.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
 wrapper.style.width = `${rect.width}px`;
 wrapper.style.height = `${rect.height}px`;
 wrapper.style.margin = '0';
 wrapper.style.pointerEvents = 'none';
 return wrapper;
}

/** Mount Balatro Mobile drag-and-drop strictly for mobile browsers; desktop PC stays untouched. */
export function mountMobileDrag(options: MobileDragControllerOptions) {
 const {host, stage, jokerTray, consumableTray} = options;

 const layer = document.createElement('div');
 layer.className = 'mobile-drag-layer';
 layer.id = 'mobile-drag-layer';
 layer.hidden = true;

 const zoneNodes: Record<'buy' | 'buy_and_use' | 'sell' | 'use', HTMLElement> = {
  buy: createZoneElement('buy'),
  buy_and_use: createZoneElement('buy_and_use'),
  sell: createZoneElement('sell'),
  use: createZoneElement('use'),
 };
 const reorderMarker = document.createElement('div');
 reorderMarker.className = 'mobile-reorder-marker';
 reorderMarker.hidden = true;
 const ghost = document.createElement('div');
 ghost.className = 'mobile-drag-ghost';
 ghost.hidden = true;

 layer.append(zoneNodes.buy, zoneNodes.buy_and_use, zoneNodes.sell, zoneNodes.use, reorderMarker, ghost);
 stage.append(layer);

 const coarseQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(pointer: coarse)')
  : null;
 const noHoverQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(hover: none)')
  : null;

 const syncMobileFlag = () => {
  const enabled = isTableDragEnabled();
  host.dataset.mobileDrag = String(enabled);
  host.dataset.tableDrag = String(enabled);
  if (!enabled && active) cancelDrag();
 };

 let active: ActiveDrag | null = null;
 let committing = false;
 let suppressClickUntil = 0;
 let suppressClickTarget: HTMLElement | null = null;
 let lastDragEndAt = -Infinity;

 function clearVisuals(): void {
  delete host.dataset.mobileDragging;
  layer.hidden = true;
  ghost.hidden = true;
  ghost.replaceChildren();
  reorderMarker.hidden = true;
  for (const key of ['buy', 'buy_and_use', 'sell', 'use'] as const) {
   paintZoneElement(zoneNodes[key], undefined);
  }
  stage.querySelectorAll('.is-mobile-drag-source').forEach(node => node.classList.remove('is-mobile-drag-source'));
 }

 function cancelDrag(): void {
  const current = active;
  active = null;
  if (current?.dragging) {
   suppressClickTarget = current.source.element;
   suppressClickUntil = performance.now() + 400;
   lastDragEndAt = performance.now();
  }
  clearVisuals();
 }

 function resolveSource(target: EventTarget | null): DragSource | null {
  if (!(target instanceof Element)) return null;
  // Never start table drag while a blocking modal dialog is open, or when clicking inline action buttons/price editors.
  if (document.querySelector('dialog[open]:not(#shop-joker-inline):not(#owned-joker-inline):not(#owned-consumable-inline):not(#shop-consumable-inline)')) return null;
  if (target.closest('input, select, textarea, .game-shop-price-tag, .game-shop-price-input, .owned-price-tag, .owned-price-input, .game-shop-extra-actions, .owned-inline-actions, #shop-joker-inline, #owned-joker-inline, #owned-consumable-inline, #shop-consumable-inline')) {
   return null;
  }

  const shopBtn = target.closest<HTMLElement>('.game-shop-offer[data-game-shop-empty="false"]');
  if (shopBtn && shopBtn.dataset.gameShopOffer && shopBtn.dataset.gameShopKind) {
   const kind = shopBtn.dataset.gameShopKind as ShopDragOfferKind;
   if (['joker', 'consumable', 'playing_card', 'voucher', 'pack'].includes(kind)) {
    return {type: 'shop', offerId: shopBtn.dataset.gameShopOffer, offerKind: kind, element: shopBtn};
   }
  }

  const jokerBtn = target.closest<HTMLElement>('#blind-jokers button.blind-owned-card[data-owned-joker]');
  if (jokerBtn && jokerBtn.dataset.ownedJoker) {
   const buttons = Array.from(jokerTray.querySelectorAll<HTMLElement>('button.blind-owned-card[data-owned-joker]'));
   const sourceIndex = buttons.indexOf(jokerBtn);
   if (sourceIndex >= 0) {
    return {type: 'owned_joker', instanceId: jokerBtn.dataset.ownedJoker, sourceIndex, element: jokerBtn};
   }
  }

  const consBtn = target.closest<HTMLElement>('#blind-consumables button.blind-owned-consumable[data-owned-consumable]');
  if (consBtn && consBtn.dataset.ownedConsumable) {
   const buttons = Array.from(consumableTray.querySelectorAll<HTMLElement>('button.blind-owned-consumable[data-owned-consumable]'));
   const sourceIndex = buttons.indexOf(consBtn);
   if (sourceIndex >= 0) {
    return {type: 'owned_consumable', instanceId: consBtn.dataset.ownedConsumable, sourceIndex, element: consBtn};
   }
  }

  return null;
 }

 function updateGhost(stageX: number, stageY: number, drag: ActiveDrag): void {
  const vx = stageX - drag.lastStageX;
  drag.lastStageX = stageX;
  const tilt = Math.max(-12, Math.min(12, vx * 0.45));
  const x = stageX - drag.grabOffsetX;
  const y = stageY - drag.grabOffsetY;
  ghost.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) rotate(${tilt.toFixed(1)}deg) scale(1.08)`;
 }

 function updateHitTargets(stageX: number, stageY: number, drag: ActiveDrag): void {
  let matchedZone: 'buy' | 'buy_and_use' | 'sell' | 'use' | null = null;
  const pad = 8;

  for (const key of ['buy_and_use', 'use', 'sell', 'buy'] as const) {
   if (!drag.zones.has(key)) continue;
   const node = zoneNodes[key];
   if (node.hidden) continue;
   const rect = elementInStage(stage, node);
   if (stageX >= rect.left - pad && stageX <= rect.right + pad && stageY >= rect.top - pad && stageY <= rect.bottom + pad) {
    matchedZone = key;
    break;
   }
  }

  drag.hoveredZone = matchedZone;
  for (const key of ['buy', 'buy_and_use', 'sell', 'use'] as const) {
   if (!drag.zones.has(key)) continue;
   if (matchedZone === key) zoneNodes[key].dataset.hover = 'true';
   else delete zoneNodes[key].dataset.hover;
  }

  // Reorder preview inside owned Joker or Consumable tray when NOT over a drop zone
  drag.reorderTargetIndex = null;
  reorderMarker.hidden = true;
  if (!matchedZone && drag.canReorder && (drag.source.type === 'owned_joker' || drag.source.type === 'owned_consumable')) {
   const tray = drag.source.type === 'owned_joker' ? jokerTray : consumableTray;
   const selector = drag.source.type === 'owned_joker' ? 'button.blind-owned-card' : 'button.blind-owned-consumable';
   const trayRect = elementInStage(stage, tray);
   if (stageX >= trayRect.left - 24 && stageX <= trayRect.right + 24 && stageY >= trayRect.top - 24 && stageY <= trayRect.bottom + 54) {
    const cards = Array.from(tray.querySelectorAll<HTMLElement>(selector));
    const rects = cards.map(card => elementInStage(stage, card));
    const midpoints = rects.map(r => (r.left + r.right) / 2);
    const targetIdx = computeReorderTargetIndex(drag.source.sourceIndex, stageX, midpoints);
    if (targetIdx !== drag.source.sourceIndex && rects.length > 0) {
     drag.reorderTargetIndex = targetIdx;
     let markerX: number;
     if (targetIdx === 0) {
      markerX = rects[0]!.left - 5;
     } else if (targetIdx >= rects.length - 1) {
      markerX = rects[rects.length - 1]!.right + 2;
     } else {
      const insertAfter = targetIdx > drag.source.sourceIndex ? rects[targetIdx]! : rects[targetIdx - 1]!;
      const insertBefore = targetIdx > drag.source.sourceIndex ? rects[targetIdx + 1] : rects[targetIdx];
      markerX = insertBefore ? (insertAfter.right + insertBefore.left) / 2 - 3 : insertAfter.right + 2;
     }
     reorderMarker.style.left = `${Math.round(markerX)}px`;
     reorderMarker.style.top = `${Math.round(trayRect.top + 8)}px`;
     reorderMarker.style.height = `${Math.round(trayRect.height - 16)}px`;
     reorderMarker.hidden = false;
    }
   }
  }
 }

 function beginDragging(drag: ActiveDrag, stageX: number, stageY: number): void {
  const snap = options.snapshot();
  const state = snap.state;
  if (!state || snap.dirty) {
   cancelDrag();
   return;
  }
  const canWrite = snap.writable && !snap.dirty;
  drag.zones.clear();

  if (drag.source.type === 'shop') {
   const evaluated = evaluateShopDragZones(state, canWrite, drag.source.offerId, drag.source.offerKind);
   if (!evaluated) {
    cancelDrag();
    return;
   }
   drag.zones.set('buy', evaluated.buy);
   if (evaluated.buyAndUse) drag.zones.set('buy_and_use', evaluated.buyAndUse);
   drag.canReorder = false;
  } else if (drag.source.type === 'owned_joker') {
   const evaluated = evaluateOwnedJokerDragZones(state, canWrite, drag.source.instanceId);
   if (!evaluated) {
    cancelDrag();
    return;
   }
   drag.zones.set('sell', evaluated.sell);
   drag.canReorder = evaluated.canReorder;
  } else {
   const evaluated = evaluateOwnedConsumableDragZones(state, canWrite, drag.source.instanceId);
   if (!evaluated) {
    cancelDrag();
    return;
   }
   drag.zones.set('sell', evaluated.sell);
   if (evaluated.use) drag.zones.set('use', evaluated.use);
   drag.canReorder = evaluated.canReorder;
  }

  drag.dragging = true;
  hideBalatroTooltip();
  options.closeShopInline();
  for (const dialogId of ['shop-joker-inline', 'owned-joker-inline', 'owned-consumable-inline', 'shop-consumable-inline']) {
   const inlineDialog = document.getElementById(dialogId);
   if (inlineDialog instanceof HTMLDialogElement && inlineDialog.open) inlineDialog.close();
  }

  const sourceRect = elementInStage(stage, drag.source.element);
  drag.grabOffsetX = Math.max(12, Math.min(sourceRect.width - 12, stageX - sourceRect.left));
  drag.grabOffsetY = Math.max(12, Math.min(sourceRect.height - 12, stageY - sourceRect.top));

  drag.source.element.classList.add('is-mobile-drag-source');
  host.dataset.mobileDragging = 'true';
  layer.hidden = false;

  for (const key of ['buy', 'buy_and_use', 'sell', 'use'] as const) {
   paintZoneElement(zoneNodes[key], drag.zones.get(key));
  }

  ghost.replaceChildren(buildGhostClone(drag.source.element, sourceRect));
  ghost.hidden = false;
  drag.lastStageX = stageX;
  updateGhost(stageX, stageY, drag);
  updateHitTargets(stageX, stageY, drag);
 }

 const onPointerDown = (event: PointerEvent) => {
  if (!isTableDragEnabled() || committing || active) return;
  if (!event.isPrimary) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const source = resolveSource(event.target);
  if (!source) return;
  const state = options.snapshot().state;
  if (!state) return;

  const pt = clientToStage(stage, event.clientX, event.clientY);
  active = {
   pointerId: event.pointerId,
   source,
   binding: {runId: state.runId, revision: state.revision},
   startLogicalX: pt.logicalX,
   startLogicalY: pt.logicalY,
   lastStageX: pt.x,
   grabOffsetX: 0,
   grabOffsetY: 0,
   dragging: false,
   zones: new Map(),
   hoveredZone: null,
   canReorder: false,
   reorderTargetIndex: null,
  };
 };

 const onPointerMove = (event: PointerEvent) => {
  if (!active || event.pointerId !== active.pointerId) return;
  if (!isTableDragEnabled()) {
   cancelDrag();
   return;
  }
  const pt = clientToStage(stage, event.clientX, event.clientY);
  if (!active.dragging) {
   const dist = Math.hypot(pt.logicalX - active.startLogicalX, pt.logicalY - active.startLogicalY);
   if (dist < DRAG_THRESHOLD_PX) return;
   try {
    active.source.element.setPointerCapture(event.pointerId);
   } catch {
    /* Synthetic events without active pointer capture still work via document listeners. */
   }
   beginDragging(active, pt.x, pt.y);
   if (!active) return;
  }
  event.preventDefault();
  updateGhost(pt.x, pt.y, active);
  updateHitTargets(pt.x, pt.y, active);
 };

 const onPointerUp = (event: PointerEvent) => {
  if (!active || event.pointerId !== active.pointerId) return;
  const current = active;
  active = null;
  if (current.source.element.hasPointerCapture?.(event.pointerId)) {
   try {
    current.source.element.releasePointerCapture(event.pointerId);
   } catch {
    /* Ignore if already released. */
   }
  }
  if (!current.dragging) return;

  // Final hit update at exact drop position before cleaning up overlays
  const pt = clientToStage(stage, event.clientX, event.clientY);
  updateHitTargets(pt.x, pt.y, current);

  const dropZone = current.hoveredZone;
  const dropSpec = dropZone ? current.zones.get(dropZone) : undefined;
  const reorderTo = current.reorderTargetIndex;

  suppressClickTarget = current.source.element;
  suppressClickUntil = performance.now() + 450;
  lastDragEndAt = performance.now();
  clearVisuals();

  if (committing) return;
  committing = true;
  try {
   if (dropSpec) {
    if (!dropSpec.enabled) {
     if (dropSpec.reason) options.reportError(dropSpec.reason);
     return;
    }
    let problem: string | null = null;
    if (current.source.type === 'shop') {
     problem = options.buyShopOffer(
      current.source.offerKind,
      current.source.offerId,
      dropSpec.action === 'buy_and_use',
      current.binding,
     );
    } else if (current.source.type === 'owned_joker' && dropSpec.action === 'sell') {
     problem = options.sellOwnedJoker(current.source.instanceId, current.binding);
    } else if (current.source.type === 'owned_consumable') {
     if (dropSpec.action === 'sell') {
      problem = options.sellOwnedConsumable(current.source.instanceId, current.binding);
     } else if (dropSpec.action === 'use' && dropSpec.useMode) {
      problem = options.useOwnedConsumable(
       current.source.instanceId,
       dropSpec.useMode,
       current.source.element,
       current.binding,
      );
     }
    }
    if (problem) options.reportError(problem);
    return;
   }

   if (reorderTo !== null && current.source.type === 'owned_joker' && reorderTo !== current.source.sourceIndex) {
    const problem = options.reorderOwnedJoker(current.source.instanceId, reorderTo, current.binding);
    if (problem) options.reportError(problem);
   } else if (reorderTo !== null && current.source.type === 'owned_consumable' && reorderTo !== current.source.sourceIndex) {
    const problem = options.reorderOwnedConsumable(current.source.instanceId, reorderTo, current.binding);
    if (problem) options.reportError(problem);
   }
  } finally {
   committing = false;
  }
 };

 const onPointerCancel = (event: PointerEvent) => {
  if (!active || event.pointerId !== active.pointerId) return;
  cancelDrag();
 };

 const onClickCapture = (event: MouseEvent) => {
  if (performance.now() > suppressClickUntil) {
   suppressClickTarget = null;
   return;
  }
  if (suppressClickTarget && event.target instanceof Node && suppressClickTarget.contains(event.target)) {
   event.preventDefault();
   event.stopImmediatePropagation();
   suppressClickUntil = 0;
   suppressClickTarget = null;
  }
 };

 const onKeyDown = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && active) {
   event.preventDefault();
   cancelDrag();
  }
 };

 const onHashChange = () => {
  if (active) cancelDrag();
 };

 const onDragStart = (event: DragEvent) => {
  if (resolveSource(event.target)) event.preventDefault();
 };

 stage.addEventListener('pointerdown', onPointerDown);
 stage.addEventListener('dragstart', onDragStart);
 document.addEventListener('pointermove', onPointerMove, {passive: false});
 document.addEventListener('pointerup', onPointerUp);
 document.addEventListener('pointercancel', onPointerCancel);
 stage.addEventListener('click', onClickCapture, true);
 document.addEventListener('keydown', onKeyDown, true);
 window.addEventListener('hashchange', onHashChange);
 coarseQuery?.addEventListener('change', syncMobileFlag);
 noHoverQuery?.addEventListener('change', syncMobileFlag);
 syncMobileFlag();

 return {
  sync: syncMobileFlag,
  cancel: cancelDrag,
  wasRecentDrag: () => performance.now() - lastDragEndAt < 450,
  destroy() {
   cancelDrag();
   stage.removeEventListener('pointerdown', onPointerDown);
   stage.removeEventListener('dragstart', onDragStart);
   document.removeEventListener('pointermove', onPointerMove);
   document.removeEventListener('pointerup', onPointerUp);
   document.removeEventListener('pointercancel', onPointerCancel);
   stage.removeEventListener('click', onClickCapture, true);
   document.removeEventListener('keydown', onKeyDown, true);
   window.removeEventListener('hashchange', onHashChange);
   coarseQuery?.removeEventListener('change', syncMobileFlag);
   noHoverQuery?.removeEventListener('change', syncMobileFlag);
   layer.remove();
  },
 };
}
