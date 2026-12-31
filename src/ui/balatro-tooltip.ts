import {getLocale,t} from '../i18n/index.js';
import {boosterDisplayName,collectionEntryDescription,collectionEntryName,editionDisplayName,handDisplayName,tagDisplayDescription,tagDisplayName,voucherDisplayDescription,voucherDisplayName} from '../i18n/entities.js';
import {BOOSTER_CATALOG} from '../catalog/booster-catalog.js';
import {CONSUMABLE_KINDS} from '../catalog/generation-jokers.js';
import type {HandId} from '../catalog/initial.js';
import {tagDefinition} from '../catalog/tags.js';
import {VOUCHER_CATALOG} from '../catalog/voucher-catalog.js';
import {PLANET_HANDS} from '../rules/planet.js';
import type {GameState} from '../state/model.js';
import {observedHandBases} from '../state/observed-details.js';
import {handLevelColorKey,renderBalatroEntity,renderBalatroText} from './balatro-text.js';
import {COLLECTION_PLANETS,COLLECTION_SPECTRAL,COLLECTION_TAGS,COLLECTION_TAROT} from './collection-data.js';
import {consumableLabel} from './consumable-labels.js';
import {handNames} from './full-joker-data.js';
import {layoutPoint} from './orientation.js';

export type TooltipBadgeTone =
 | 'voucher'
 | 'pack'
 | 'tarot'
 | 'planet'
 | 'spectral'
 | 'playing_card'
 | 'tag'
 | 'rarity1'
 | 'rarity2'
 | 'rarity3'
 | 'rarity4'
 | 'edition'
 | 'eternal'
 | 'perishable'
 | 'rental';

export interface BalatroTooltipBadge {
 readonly label: string;
 readonly tone: TooltipBadgeTone;
 readonly rarity?: number;
}

export interface BalatroTooltipSpec {
 readonly id?: string;
 readonly title: string;
 readonly body: DocumentFragment | HTMLElement;
 readonly meta?: DocumentFragment | HTMLElement | string;
 readonly badges?: readonly BalatroTooltipBadge[];
 readonly className?: string;
 readonly kind?: 'joker' | 'voucher' | 'pack' | 'consumable' | 'playing_card' | 'tag';
 readonly preferredSide?: 'auto' | 'above' | 'below' | 'left' | 'right';
}

const consumableMap = new Map(
 [...COLLECTION_TAROT, ...COLLECTION_PLANETS, ...COLLECTION_SPECTRAL].map(entry => [entry.id, entry]),
);
const tagCollectionMap = new Map(COLLECTION_TAGS.map(entry => [entry.id, entry]));

let activeCleanup: (() => void) | null = null;
let activeTrigger: HTMLElement | null = null;
let tooltipSequence = 0;

interface LogicalRect {
 left: number;
 top: number;
 right: number;
 bottom: number;
 width: number;
 height: number;
}

function logicalRect(element: Element): LogicalRect {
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

function tooltipLayer(stage: HTMLElement): HTMLElement {
 let layer = stage.querySelector<HTMLElement>(':scope > .balatro-tooltip-layer');
 if (!layer) {
  layer = document.createElement('div');
  layer.className = 'balatro-tooltip-layer';
  stage.append(layer);
 }
 return layer;
}

function positionTooltip(
 tooltip: HTMLElement,
 trigger: HTMLElement,
 host: HTMLElement,
 preferredSide: BalatroTooltipSpec['preferredSide'] = 'auto',
): void {
 const frame = document.getElementById('app-viewport');
 const hostLogical = logicalRect(host);
 const triggerLogical = logicalRect(trigger);
 const scaleX = host.offsetWidth > 0 ? hostLogical.width / host.offsetWidth : 1;
 const scaleY = host.offsetHeight > 0 ? hostLogical.height / host.offsetHeight : 1;
 const safeScaleX = scaleX > 0.05 ? scaleX : 1;
 const safeScaleY = scaleY > 0.05 ? scaleY : 1;

 // Trigger coordinates in host-local logical pixels
 const tLeft = (triggerLogical.left - hostLogical.left) / safeScaleX;
 const tRight = (triggerLogical.right - hostLogical.left) / safeScaleX;
 const tTop = (triggerLogical.top - hostLogical.top) / safeScaleY;
 const tBottom = (triggerLogical.bottom - hostLogical.top) / safeScaleY;
 const tCenterX = (tLeft + tRight) / 2;
 const tCenterY = (tTop + tBottom) / 2;

 // Visible viewport bounds mapped into host-local coordinates so tooltips NEVER clip off-screen
 const viewWidth = frame?.clientWidth ?? window.innerWidth;
 const viewHeight = frame?.clientHeight ?? window.innerHeight;
 const minX = Math.max(0, (0 - hostLogical.left) / safeScaleX) + 8;
 const maxX = Math.min(host.offsetWidth || viewWidth, (viewWidth - hostLogical.left) / safeScaleX) - 8;
 const minY = Math.max(0, (0 - hostLogical.top) / safeScaleY) + 8;
 const maxY = Math.min(host.offsetHeight || viewHeight, (viewHeight - hostLogical.top) / safeScaleY) - 8;

 const tipW = tooltip.offsetWidth;
 const tipH = tooltip.offsetHeight;
 const gap = 10;

 const fitsAbove = tTop - gap - tipH >= minY;
 const fitsBelow = tBottom + gap + tipH <= maxY;
 const fitsLeft = tLeft - gap - tipW >= minX;
 const fitsRight = tRight + gap + tipW <= maxX;

 const inTopTray = Boolean(trigger.closest('.blind-joker-tray, .blind-consumable-tray'));
 let side = preferredSide;
 if (!side || side === 'auto') {
  if (inTopTray) {
   side = fitsBelow ? 'below' : fitsLeft ? 'left' : fitsRight ? 'right' : 'above';
  } else {
   side = fitsAbove ? 'above' : fitsLeft ? 'left' : fitsRight ? 'right' : fitsBelow ? 'below' : 'above';
  }
 } else {
  if (side === 'above' && !fitsAbove) side = fitsLeft ? 'left' : fitsRight ? 'right' : fitsBelow ? 'below' : 'above';
  if (side === 'below' && !fitsBelow) side = fitsAbove ? 'above' : fitsLeft ? 'left' : fitsRight ? 'right' : 'below';
  if (side === 'left' && !fitsLeft) side = fitsAbove ? 'above' : fitsRight ? 'right' : fitsBelow ? 'below' : 'left';
  if (side === 'right' && !fitsRight) side = fitsAbove ? 'above' : fitsLeft ? 'left' : fitsBelow ? 'below' : 'right';
 }

 let x = tCenterX - tipW / 2;
 let y = tTop - tipH - gap;
 if (side === 'below') {
  x = tCenterX - tipW / 2;
  y = tBottom + gap;
 } else if (side === 'left') {
  x = tLeft - tipW - gap;
  y = tCenterY - tipH / 2;
 } else if (side === 'right') {
  x = tRight + gap;
  y = tCenterY - tipH / 2;
 }

 const clampedX = Math.max(minX, Math.min(maxX - tipW, x));
 const clampedY = Math.max(minY, Math.min(maxY - tipH, y));
 tooltip.style.left = `${Math.round(clampedX)}px`;
 tooltip.style.top = `${Math.round(clampedY)}px`;
 tooltip.dataset.placement = side;
}

/** Hide any currently displayed floating Balatro tooltip without writing state. */
export function hideBalatroTooltip(): void {
 activeCleanup?.();
}

export function activeBalatroTooltipTrigger(): HTMLElement | null {
 return activeTrigger;
}

/** Show a viewport-clamped Balatro tooltip card above/near `trigger`. Read-only. */
export function showBalatroTooltip(trigger: HTMLElement, spec: BalatroTooltipSpec): () => void {
 activeCleanup?.();
 if (!trigger.isConnected) return () => {};

 const stage = trigger.closest<HTMLElement>('.blind-stage') ?? document.getElementById('app-shell') ?? document.body;
 const layer = stage.classList.contains('blind-stage') ? tooltipLayer(stage) : stage;

 const tip = document.createElement('div');
 const id = spec.id ?? `balatro-tooltip-${++tooltipSequence}`;
 tip.id = id;
 tip.className = ['balatro-tooltip', spec.className ?? ''].filter(Boolean).join(' ');
 tip.setAttribute('role', 'tooltip');
 if (spec.kind) tip.dataset.tooltipKind = spec.kind;

 const heading = document.createElement('h2');
 heading.textContent = spec.title;
 tip.append(heading);

 const body = document.createElement('p');
 body.className = spec.kind === 'joker' ? 'shop-joker-description balatro-tooltip-body' : 'balatro-tooltip-body';
 body.dataset.balatroSurface = 'light';
 body.append(spec.body);

 if (spec.meta) {
  const meta = document.createElement('span');
  meta.className = 'balatro-tooltip-meta';
  if (typeof spec.meta === 'string') meta.textContent = spec.meta;
  else meta.append(spec.meta);
  body.append(meta);
 }
 tip.append(body);

 if (spec.badges?.length) {
  const row = document.createElement('div');
  row.className = 'balatro-tooltip-badges';
  for (const badge of spec.badges) {
   const pill = document.createElement('span');
   pill.className = badge.rarity !== undefined ? 'balatro-tooltip-badge shop-joker-rarity' : 'balatro-tooltip-badge';
   pill.dataset.badgeTone = badge.tone;
   if (badge.rarity !== undefined) pill.dataset.rarity = String(badge.rarity);
   pill.textContent = badge.label;
   row.append(pill);
  }
  tip.append(row);
 }

 layer.append(tip);
 const prevDescribedBy = trigger.getAttribute('aria-describedby');
 trigger.setAttribute('aria-describedby', id);

 const reposition = () => {
  if (!tip.isConnected || !trigger.isConnected) return;
  positionTooltip(tip, trigger, stage, spec.preferredSide);
 };
 reposition();

 // WCAG 1.4.13: Escape dismisses tooltip without moving focus.
 const onKeyDown = (event: KeyboardEvent) => {
  if (event.key === 'Escape') cleanup();
 };
 const onHash = () => cleanup();
 const onResize = () => reposition();

 document.addEventListener('keydown', onKeyDown, true);
 window.addEventListener('hashchange', onHash);
 window.addEventListener('resize', onResize);

 let cleaned = false;
 const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  tip.remove();
  if (trigger.getAttribute('aria-describedby') === id) {
   if (prevDescribedBy) trigger.setAttribute('aria-describedby', prevDescribedBy);
   else trigger.removeAttribute('aria-describedby');
  }
  document.removeEventListener('keydown', onKeyDown, true);
  window.removeEventListener('hashchange', onHash);
  window.removeEventListener('resize', onResize);
  if (activeCleanup === cleanup) {
   activeCleanup = null;
   activeTrigger = null;
  }
 };

 activeCleanup = cleanup;
 activeTrigger = trigger;
 return cleanup;
}

/** Build authentic Balatro tooltip spec for a Voucher (name + Balatro formatted effect + badge). */
export function buildVoucherTooltipSpec(catalogId: string): BalatroTooltipSpec | null {
 const voucher = VOUCHER_CATALOG.find(item => item.id === catalogId);
 if (!voucher) return null;
 return {
  id: 'balatro-tooltip-voucher',
  title: voucherDisplayName(voucher.id),
  body: renderBalatroEntity(voucher.id, voucherDisplayDescription(voucher.id), {surface: 'light'}),
  badges: [{label: t('shop.empty.voucher'), tone: 'voucher'}],
  kind: 'voucher',
  preferredSide: 'above',
 };
}

/** Build authentic Balatro tooltip spec for a Booster Pack (name, content, offered & selectable counts). */
export function buildPackTooltipSpec(family: string, size: string): BalatroTooltipSpec | null {
 const pack = BOOSTER_CATALOG.find(item => item.family === family && item.size === size);
 if (!pack) return null;
 const en = getLocale() === 'en';
 const contentLabel = t(`tooltip.packFamily.${pack.family}` as Parameters<typeof t>[0]);
 const meta = renderBalatroText(
  en
   ? '{C:inactive}Contents: {C:attention}#1#{C:inactive} · Cards: {C:attention}#2#{C:inactive} · Choose: {C:attention}#3#{}'
   : '{C:inactive}Contenido: {C:attention}#1#{C:inactive} · Cartas: {C:attention}#2#{C:inactive} · Eliges: {C:attention}#3#{}',
  [contentLabel, pack.offered, pack.choose],
  {inline: true, surface: 'light'},
 );
 return {
  id: 'balatro-tooltip-pack',
  title: boosterDisplayName(pack.family, pack.size),
  body: renderBalatroEntity(
   pack.id,
   en ? `Choose ${pack.choose} of up to ${pack.offered} cards.` : `Elige ${pack.choose} de hasta ${pack.offered} cartas.`,
   {liveVars: {1: pack.choose, 2: pack.offered}, surface: 'light'},
  ),
  meta,
  badges: [{label: t('shop.empty.pack'), tone: 'pack'}],
  kind: 'pack',
  preferredSide: 'above',
 };
}

/** Build authentic Balatro tooltip spec for a Tarot, Planet, or Spectral card. */
export function buildConsumableTooltipSpec(
 catalogId: string,
 state?: GameState | null,
 edition?: string,
): BalatroTooltipSpec | null {
 const entry = consumableMap.get(catalogId);
 const kind = CONSUMABLE_KINDS[catalogId];
 if (!entry && !kind) return null;

 const liveVars: Record<number, string | number> = {};
 let varColors: readonly string[] | undefined;

 if (kind === 'planet' && state && catalogId in PLANET_HANDS) {
  const handId = PLANET_HANDS[catalogId as keyof typeof PLANET_HANDS];
  const observed = handId ? observedHandBases(state)[handId] : undefined;
  if (observed?.status === 'known') {
   liveVars[1] = observed.value.level;
   varColors = [handLevelColorKey(observed.value.level)];
  }
 } else if (catalogId === 'c_temperance' && state?.observed.jokers.status === 'known') {
  const jokers = state.observed.jokers.value;
  if (jokers.every(j => j.sellValue.status === 'known')) {
   const sum = jokers.reduce((acc, j) => acc + (j.sellValue.status === 'known' ? j.sellValue.value : 0), 0);
   liveVars[2] = Math.min(50, sum);
  }
 }

 const badges: BalatroTooltipBadge[] = [];
 if (kind) badges.push({label: t(`tooltip.type.${kind}` as Parameters<typeof t>[0]), tone: kind});
 if (edition === 'negative') badges.push({label: editionDisplayName('negative'), tone: 'edition'});

 return {
  id: 'balatro-tooltip-consumable',
  title: entry ? collectionEntryName(entry) : consumableLabel(catalogId),
  body: renderBalatroEntity(catalogId, entry ? collectionEntryDescription(entry) : '', {
   surface: 'light',
   ...(Object.keys(liveVars).length ? {liveVars} : {}),
   ...(varColors ? {varColors} : {}),
  }),
  badges,
  kind: 'consumable',
  preferredSide: 'auto',
 };
}

/** Build authentic Balatro tooltip spec for a Skip Tag (name, colored effect, dynamic Orbital hand, badge). */
export function buildTagTooltipSpec(tagId: string, orbitalHand?: HandId): BalatroTooltipSpec | null {
 const def = tagDefinition(tagId);
 const entry = tagCollectionMap.get(tagId);
 if (!def && !entry) return null;
 const liveVars: Record<number, string | number> = {};
 if (tagId === 'tag_orbital' && orbitalHand && handNames[orbitalHand]) {
  liveVars[1] = handDisplayName(orbitalHand);
 }
 return {
  id: 'balatro-tooltip-tag',
  title: tagDisplayName(tagId),
  body: renderBalatroEntity(tagId, tagDisplayDescription(tagId, entry?.description ?? ''), {
   surface: 'light',
   ...(Object.keys(liveVars).length ? {liveVars} : {}),
  }),
  badges: [{label: getLocale() === 'en' ? 'Tag' : 'Etiqueta', tone: 'tag'}],
  kind: 'tag',
  preferredSide: 'above',
 };
}

export interface TooltipAttachOptions {
 /** Touch inspection mode on coarse-pointer devices: 'longpress' (default for action triggers) or 'tap'. */
 touchInspect?: 'none' | 'longpress' | 'tap';
}

/** Attach hover + keyboard focus tooltips (PC) and optional touch inspection (mobile) without breaking click/drag. */
export function attachHoverFocusTooltip(
 trigger: HTMLElement,
 buildSpec: () => BalatroTooltipSpec | null,
 options: TooltipAttachOptions = {},
): () => void {
 const touchMode = options.touchInspect ?? 'none';
 let stop: (() => void) | null = null;
 let pressTimer: ReturnType<typeof setTimeout> | null = null;
 let pressStart: {x: number; y: number} | null = null;
 let suppressClick = false;
 let dismissTouch: (() => void) | null = null;

 const clearTimer = () => {
  if (pressTimer !== null) {
   clearTimeout(pressTimer);
   pressTimer = null;
  }
  pressStart = null;
 };
 const clearDismissTouch = () => {
  dismissTouch?.();
  dismissTouch = null;
 };
 const hide = () => {
  clearTimer();
  clearDismissTouch();
  stop?.();
  stop = null;
 };
 const show = (fromTouch = false) => {
  if (document.getElementById('blind-screen')?.dataset.mobileDragging === 'true') return;
  const spec = buildSpec();
  if (!spec) return;
  clearDismissTouch();
  stop = showBalatroTooltip(trigger, spec);
  if (fromTouch) {
   const onOutside = (e: PointerEvent) => {
    if (e.target instanceof Node && trigger.contains(e.target)) return;
    hide();
   };
   document.addEventListener('pointerdown', onOutside, true);
   dismissTouch = () => document.removeEventListener('pointerdown', onOutside, true);
  }
 };
 const onEnter = (event: PointerEvent) => {
  if (event.pointerType === 'touch') return;
  show(false);
 };
 const onLeave = (event: PointerEvent) => {
  if (event.pointerType === 'touch') return;
  hide();
 };
 const onFocus = () => {
  if (matchMedia('(pointer: coarse)').matches && matchMedia('(hover: none)').matches) return;
  show(false);
 };
 const onBlur = () => hide();

 const onPointerDown = (event: PointerEvent) => {
  if (event.pointerType !== 'touch') {
   hide();
   return;
  }
  if (touchMode === 'longpress') {
   clearTimer();
   pressStart = {x: event.clientX, y: event.clientY};
   pressTimer = setTimeout(() => {
    pressTimer = null;
    suppressClick = true;
    show(true);
   }, 320);
  }
 };
 const onPointerMove = (event: PointerEvent) => {
  if (!pressStart || event.pointerType !== 'touch') return;
  if (Math.hypot(event.clientX - pressStart.x, event.clientY - pressStart.y) > 10) {
   clearTimer();
  }
 };
 const onPointerEnd = () => {
  clearTimer();
 };
 const onClickCapture = (event: MouseEvent) => {
  if (suppressClick) {
   suppressClick = false;
   event.preventDefault();
   event.stopImmediatePropagation();
   return;
  }
  if (touchMode === 'tap' && matchMedia('(pointer: coarse)').matches && matchMedia('(hover: none)').matches) {
   if (activeTrigger === trigger) hide();
   else show(true);
  }
 };

 trigger.addEventListener('pointerenter', onEnter);
 trigger.addEventListener('pointerleave', onLeave);
 trigger.addEventListener('focus', onFocus);
 trigger.addEventListener('blur', onBlur);
 trigger.addEventListener('pointerdown', onPointerDown);
 trigger.addEventListener('pointermove', onPointerMove);
 trigger.addEventListener('pointerup', onPointerEnd);
 trigger.addEventListener('pointercancel', onPointerEnd);
 trigger.addEventListener('click', onClickCapture, true);

 return () => {
  hide();
  trigger.removeEventListener('pointerenter', onEnter);
  trigger.removeEventListener('pointerleave', onLeave);
  trigger.removeEventListener('focus', onFocus);
  trigger.removeEventListener('blur', onBlur);
  trigger.removeEventListener('pointerdown', onPointerDown);
  trigger.removeEventListener('pointermove', onPointerMove);
  trigger.removeEventListener('pointerup', onPointerEnd);
  trigger.removeEventListener('pointercancel', onPointerEnd);
  trigger.removeEventListener('click', onClickCapture, true);
 };
}
