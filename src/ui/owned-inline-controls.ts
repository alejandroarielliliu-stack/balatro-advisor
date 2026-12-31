import {getLocale,t} from '../i18n/index.js';
import {editionDisplayName,stickerDisplayName} from '../i18n/entities.js';
import {ALL_JOKER_FACTS} from '../catalog/all-joker-facts.js';
import {rarityNames} from '../catalog/collection.js';
import type {JokerReference} from '../catalog/collection.js';
import {applyTarotAction,tarotDefinition} from '../rules/tarot.js';
import {moneyTarotDefinition} from '../rules/tarot-money.js';
import type {ConsumableOperation} from '../state/inventory-changes.js';
import type {Fact,GameState,JokerInstance} from '../state/model.js';
import {observationCounterSpecs} from '../state/observations.js';
import {formatObservedCounterMarkup,renderBalatroText,renderJokerBalatroText} from './balatro-text.js';
import {buildConsumableTooltipSpec,hideBalatroTooltip} from './balatro-tooltip.js';
import type {OwnedJokerPatch} from './blind-inventory-view.js';
import {loadJokerCatalog,resizeCollectionStage} from './collection.js';
import {COLLECTION_EDITIONS,collectionArt} from './collection-data.js';
import {consumableLabel} from './consumable-labels.js';
import {createDirectPriceTag} from './inline-price-tag.js';
import {jokerPickerCatalogId} from './joker-picker-gallery.js';
import {jokerStickerArt} from './joker-sticker-art.js';
import {layoutPoint} from './orientation.js';

type Binding = Pick<GameState, 'runId' | 'revision'>;
type OwnedConsumable = Extract<
 NonNullable<Extract<GameState['observed']['jokerContext'], {status: 'known'}>['value']['consumables']>,
 {status: 'known'}
>['value'][number];

export interface OwnedJokerInlineOptions {
 instanceId: string;
 trigger: HTMLElement;
 snapshot(): {state: GameState | null; writable: boolean; dirty: boolean};
 updateJoker(instanceId: string, patch: OwnedJokerPatch, binding: Binding): string | null;
 sellJoker(instanceId: string, binding: Binding): string | null;
 removeJoker(instanceId: string, binding: Binding): string | null;
 reportError(message: string): void;
}

export interface OwnedConsumableInlineOptions {
 instanceId: string;
 trigger: HTMLElement;
 snapshot(): {state: GameState | null; writable: boolean; dirty: boolean};
 changeConsumables(operations: ConsumableOperation[], binding: Binding): string | null;
 sellConsumable(instanceId: string, binding: Binding): string | null;
 useConsumable(instanceId: string, binding: Binding): string | null;
 useMoneyTarot(instanceId: string, binding: Binding): string | null;
 openTargetTarot(instanceId: string, trigger: HTMLElement): void;
 reportError(message: string): void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
 const node = document.createElement(tag);
 node.textContent = text;
 node.className = className;
 return node;
};
const value = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

const stickerLabels: Readonly<Record<string, string>> = {
 eternal: 'Eterno',
 perishable: 'Perecedero',
 rental: 'Alquiler',
};

let activeOwnedCleanup: (() => void) | null = null;
let cachedJokerCatalog: ReadonlyArray<JokerReference> | null = null;

export function preloadOwnedJokerCatalog(): void {
 if (cachedJokerCatalog) return;
 void loadJokerCatalog().then(data => {
  cachedJokerCatalog = data.jokers;
 }).catch(() => {/* Keep fallback if catalog fetch fails. */});
}

export function closeOwnedInlineControls(): void {
 activeOwnedCleanup?.();
}

function positionPopoverAtTrigger(popover: HTMLElement, trigger: HTMLElement, stage: HTMLElement): void {
 const hostRect = stage.getBoundingClientRect();
 const trigRect = trigger.getBoundingClientRect();
 const hostCorners = [
  layoutPoint(hostRect.left, hostRect.top),
  layoutPoint(hostRect.right, hostRect.top),
  layoutPoint(hostRect.left, hostRect.bottom),
  layoutPoint(hostRect.right, hostRect.bottom),
 ];
 const trigCorners = [
  layoutPoint(trigRect.left, trigRect.top),
  layoutPoint(trigRect.right, trigRect.top),
  layoutPoint(trigRect.left, trigRect.bottom),
  layoutPoint(trigRect.right, trigRect.bottom),
 ];
 const hLeft = Math.min(...hostCorners.map(p => p.x));
 const hRight = Math.max(...hostCorners.map(p => p.x));
 const hTop = Math.min(...hostCorners.map(p => p.y));
 const hBottom = Math.max(...hostCorners.map(p => p.y));
 const scaleX = stage.offsetWidth > 0 ? (hRight - hLeft) / stage.offsetWidth : 1;
 const scaleY = stage.offsetHeight > 0 ? (hBottom - hTop) / stage.offsetHeight : 1;
 const sx = scaleX > 0.05 ? scaleX : 1;
 const sy = scaleY > 0.05 ? scaleY : 1;

 const tLeft = (Math.min(...trigCorners.map(p => p.x)) - hLeft) / sx;
 const tRight = (Math.max(...trigCorners.map(p => p.x)) - hLeft) / sx;
 const tTop = (Math.min(...trigCorners.map(p => p.y)) - hTop) / sy;
 const tBottom = (Math.max(...trigCorners.map(p => p.y)) - hTop) / sy;

 popover.style.left = `${Math.round(tLeft)}px`;
 popover.style.top = `${Math.round(tTop)}px`;
 popover.style.width = `${Math.round(tRight - tLeft)}px`;
 popover.style.height = `${Math.round(tBottom - tTop)}px`;

 // Flip info card to left or right depending on available horizontal room inside stage
 const stageW = stage.offsetWidth || 960;
 const placeRight = tLeft < 220 || (stageW - tRight >= 240 && tLeft < stageW / 2);
 popover.dataset.infoSide = placeRight ? 'right' : 'left';
}

function openOwnedJokerModifierPicker(
 kind: 'edition' | 'stickers',
 currentEdition: OwnedJokerPatch['edition'],
 currentStickers: ReadonlyArray<'eternal' | 'perishable' | 'rental'>,
 canWrite: () => boolean,
 apply: (patch: {edition?: OwnedJokerPatch['edition']; stickers?: Array<'eternal' | 'perishable' | 'rental'>}) => string | null,
 onDone: () => void,
): HTMLDialogElement {
 document.getElementById('owned-joker-modifier-picker')?.remove();
 const picker = el('dialog', '', 'collection-dialog shop-modifier-dialog');
 picker.id = 'owned-joker-modifier-picker';
 picker.setAttribute('aria-label', kind === 'edition' ? 'Elegir edición del comodín' : 'Elegir pegatinas del comodín');
 const stage = el('div', '', 'collection-stage');
 const body = el('section', '', 'collection-panel shop-modifier-panel');
 body.tabIndex = -1;
 const title = el('h2', kind === 'edition' ? 'Edición' : 'Pegatinas', 'collection-title');
 const well = el('div', '', 'collection-well');
 const grid = el('div', '', 'collection-grid');
 well.append(grid);
 const problem = el('p', '', 'shop-modifier-error');
 problem.setAttribute('role', 'alert');

 const commitChoice = (patch: {edition?: OwnedJokerPatch['edition']; stickers?: Array<'eternal' | 'perishable' | 'rental'>}) => {
  if (!canWrite()) {
   problem.textContent = 'Esta partida está en modo lectura.';
   return;
  }
  const err = apply(patch);
  if (err) {
   problem.textContent = err;
   return;
  }
  picker.close();
 };

 const makeCard = (id: string, name: string, art: HTMLElement, selected: boolean) => {
  const card = el('button', '', 'collection-item collection-card');
  card.type = 'button';
  if (kind === 'edition') card.dataset.ownedEditionChoice = id;
  else card.dataset.ownedStickerChoice = id;
  card.setAttribute('aria-label', name);
  card.setAttribute('aria-pressed', String(selected));
  card.title = name;
  card.disabled = !canWrite();
  const portrait = el('span', '', 'collection-item-art');
  portrait.append(art);
  card.append(portrait, el('span', name, 'shop-modifier-label'));
  card.onclick = () => {
   if (kind === 'edition') {
    const nextEd = (currentEdition === id ? 'base' : id) as OwnedJokerPatch['edition'];
    commitChoice({edition: nextEd});
   } else {
    let next = [...currentStickers];
    if (id === 'none') {
     next = [];
    } else {
     const sticker = id as 'eternal' | 'perishable' | 'rental';
     if (next.includes(sticker)) next = next.filter(s => s !== sticker);
     else {
      if (sticker === 'eternal') next = next.filter(s => s !== 'perishable');
      if (sticker === 'perishable') next = next.filter(s => s !== 'eternal');
      next.push(sticker);
     }
    }
    commitChoice({stickers: next});
   }
  };
  return card;
 };

 if (kind === 'edition') {
  for (const entry of COLLECTION_EDITIONS) {
   const id = (entry.edition === 'holo' ? 'holographic' : entry.edition ?? 'base') as OwnedJokerPatch['edition'];
   grid.append(makeCard(id, entry.name, collectionArt(entry), currentEdition === id));
  }
 } else {
  for (const id of ['none', 'eternal', 'perishable', 'rental'] as const) {
   const art = collectionArt(COLLECTION_EDITIONS[0]!);
   const sticker = jokerStickerArt(id);
   const name = id === 'none' ? (getLocale() === 'en' ? 'No stickers' : 'Sin pegatinas') : stickerDisplayName(id);
   const card = makeCard(id, name, art, id === 'none' ? currentStickers.length === 0 : currentStickers.includes(id));
   if (sticker) card.querySelector('.collection-item-art')!.append(sticker);
   grid.append(card);
  }
 }

 const back = el('button', 'Volver', 'collection-back');
 back.type = 'button';
 back.onclick = () => picker.close();
 body.append(title, well, problem, back);
 stage.append(body);
 picker.append(stage);

 const resizePicker = () => resizeCollectionStage(stage);
 picker.addEventListener('click', event => {
  if (event.target === picker || event.target === stage) picker.close();
 });
 picker.addEventListener('close', () => {
  window.removeEventListener('resize', resizePicker);
  picker.remove();
  onDone();
 }, {once: true});

 (document.getElementById('app-shell') ?? document.body).append(picker);
 resizePicker();
 window.addEventListener('resize', resizePicker);
 picker.showModal();
 grid.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({preventScroll: true});
 return picker;
}

/**
 * T10: Compact inline Balatro interaction for an owned Joker (replaces #owned-joker-dialog).
 * Shows direct clickable sell-value tag above card, Vender button below, compact side property
 * buttons (Edition, Stickers, Counters), compact red X to remove, and Balatro description panel.
 */
export function openOwnedJokerInline(options: OwnedJokerInlineOptions): void {
 const existing = document.getElementById('owned-joker-inline') as HTMLDialogElement | null;
 const same = existing?.open && existing.dataset.instanceId === options.instanceId;
 closeOwnedInlineControls();
 hideBalatroTooltip();
 if (same) return;

 const stage = options.trigger.closest<HTMLElement>('.blind-stage');
 if (!stage) return;

 const dialog = el('dialog', '', 'owned-card-inline owned-joker-inline');
 dialog.id = 'owned-joker-inline';
 dialog.dataset.instanceId = options.instanceId;
 dialog.setAttribute('aria-label', 'Acciones del comodín');

 const initialHash = location.hash;
 let activeModifierPicker: HTMLDialogElement | undefined;
 let editingCounters = false;
 let cleaned = false;
 const initOwned = options.snapshot().state ? value(options.snapshot().state!.observed.jokers)?.find(j => j.instanceId === options.instanceId) : undefined;
 let catalogEntry: JokerReference | undefined = initOwned && cachedJokerCatalog
  ? cachedJokerCatalog.find(item => jokerPickerCatalogId(item) === initOwned.catalogId)
  : undefined;

 const buildPatch = (joker: JokerInstance, overrides: Partial<OwnedJokerPatch>): OwnedJokerPatch => {
  const specs = observationCounterSpecs(joker);
  const currentCounters: Record<string, number | null> = {};
  for (const key of Object.keys(specs)) {
   currentCounters[key] = value(joker.counters[key]) ?? null;
  }
  return {
   edition: (value(joker.edition) ?? 'base') as OwnedJokerPatch['edition'],
   stickers: [...(value(joker.stickers) ?? [])] as Array<'eternal' | 'perishable' | 'rental'>,
   sellValue: value(joker.sellValue) ?? null,
   counters: currentCounters,
   ...overrides,
  };
 };

 const cleanup = (restoreFocus: boolean) => {
  if (cleaned) return;
  cleaned = true;
  if (activeOwnedCleanup === cleanupNoFocus) activeOwnedCleanup = null;
  activeModifierPicker?.close();
  window.removeEventListener('resize', reposition);
  window.removeEventListener('hashchange', onRoute);
  document.removeEventListener('pointerdown', onOutside, true);
  document.removeEventListener('keydown', onEscape, true);
  options.trigger.classList.remove('is-owned-selected');
  if (dialog.open) dialog.close();
  dialog.remove();
  if (restoreFocus && location.hash === initialHash) {
   const target = options.trigger.isConnected
    ? options.trigger
    : stage.querySelector<HTMLElement>(`[data-owned-joker="${CSS.escape(options.instanceId)}"]`);
   if (target?.getClientRects().length) target.focus({preventScroll: true});
  }
 };
 const cleanupNoFocus = () => cleanup(false);

 const reposition = () => {
  const liveTrigger = options.trigger.isConnected
   ? options.trigger
   : stage.querySelector<HTMLElement>(`[data-owned-joker="${CSS.escape(options.instanceId)}"]`);
  if (!liveTrigger) {
   cleanup(false);
   return;
  }
  positionPopoverAtTrigger(dialog, liveTrigger, stage);
 };

 const render = () => {
  const {state, writable, dirty} = options.snapshot();
  const owned = state ? value(state.observed.jokers) : undefined;
  const joker = owned?.find(item => item.instanceId === options.instanceId);
  if (!state || !joker) {
   cleanup(false);
   return;
  }
  const canEdit = writable && !dirty && state.phase !== 'finished';
  const binding = {runId: state.runId, revision: state.revision};
  const name = ALL_JOKER_FACTS[joker.catalogId]?.name ?? joker.catalogId;
  const currentEdition = (value(joker.edition) ?? 'base') as OwnedJokerPatch['edition'];
  const currentStickers = (value(joker.stickers) ?? []) as Array<'eternal' | 'perishable' | 'rental'>;
  const currentSell = value(joker.sellValue) ?? null;
  const eternal = currentStickers.includes('eternal');
  const specs = observationCounterSpecs(joker);
  const hasCounters = Object.keys(specs).length > 0;

  // 1. Direct clickable sell-value indicator above the card (no pencil icon!)
  const priceTag = createDirectPriceTag({
   price: currentSell,
   prefix: '$',
   className: 'owned-price-tag',
   id: 'owned-joker-sell-tag',
   editable: canEdit,
   ariaLabel: `Valor de venta de ${name}`,
   onCommit: newSell => {
    const err = options.updateJoker(joker.instanceId, buildPatch(joker, {sellValue: newSell}), binding);
    if (!err) setTimeout(() => { if (!cleaned) render(); }, 0);
    return err;
   },
   onError: options.reportError,
  });

  // 2. Floating Balatro description card beside the Joker
  const loc = getLocale();
  const info = el('div', '', 'shop-joker-info owned-inline-info');
  info.append(el('h2', catalogEntry?.names[loc] ?? name));
  const desc = el('p', '', 'shop-joker-description');
  desc.dataset.balatroSurface = 'light';
  if (catalogEntry) {
   desc.append(renderJokerBalatroText(catalogEntry, loc, {stripCurrentLine: true, surface: 'light'}));
  } else {
   desc.textContent = ALL_JOKER_FACTS[joker.catalogId]?.name ?? name;
  }
  const counterLines = Object.entries(specs).flatMap(([key, spec]) => {
   const fact = joker.counters[key];
   if (fact?.status !== 'known') return [];
   return [formatObservedCounterMarkup(key, spec.label, fact.value)];
  });
  if (counterLines.length) {
   const cur = el('span', '', 'shop-joker-current');
   cur.dataset.balatroSurface = 'light';
   cur.append(renderBalatroText(counterLines, undefined, {inline: true, surface: 'light'}));
   desc.append(cur);
  }
  info.append(desc);
  if (catalogEntry) {
   const rarity = el('span', rarityNames[catalogEntry.rarity] ?? '', 'shop-joker-rarity');
   rarity.dataset.rarity = String(catalogEntry.rarity);
   info.append(rarity);
  }

  // 3. Compact side tools (Edition, Stickers, Counters if variable, Red X to remove)
  const tools = el('div', '', 'owned-inline-tools');
  const makeSlot = (id: string, text: string, label: string, selected: boolean, disabled: boolean, action: () => void, extraClass = '') => {
   const btn = el('button', text, `shop-joker-slot owned-inline-slot ${extraClass}`.trim());
   btn.type = 'button';
   btn.id = id;
   btn.dataset.selected = String(selected);
   btn.disabled = disabled;
   btn.title = label;
   btn.setAttribute('aria-label', label);
   btn.onclick = action;
   return btn;
  };

  const edBtn = makeSlot(
   'owned-joker-edition',
   currentEdition === 'base' ? '+' : editionDisplayName(currentEdition).slice(0, 1),
   `${loc === 'en' ? 'Edition' : 'Edición'} · ${editionDisplayName(currentEdition)}`,
   currentEdition !== 'base',
   !canEdit,
   () => {
    editingCounters = false;
    activeModifierPicker = openOwnedJokerModifierPicker(
     'edition',
     currentEdition,
     currentStickers,
     () => options.snapshot().writable && !options.snapshot().dirty,
     patch => options.updateJoker(joker.instanceId, buildPatch(joker, patch), {runId: state.runId, revision: options.snapshot().state?.revision ?? state.revision}),
     () => {
      activeModifierPicker = undefined;
      if (!cleaned) render();
     },
    );
   },
  );

  const stBtn = makeSlot(
   'owned-joker-stickers',
   currentStickers.length ? '✓' : '+',
   currentStickers.length ? `Pegatinas · ${currentStickers.map(s => stickerLabels[s] ?? s).join(', ')}` : 'Pegatinas',
   currentStickers.length > 0,
   !canEdit,
   () => {
    editingCounters = false;
    activeModifierPicker = openOwnedJokerModifierPicker(
     'stickers',
     currentEdition,
     currentStickers,
     () => options.snapshot().writable && !options.snapshot().dirty,
     patch => options.updateJoker(joker.instanceId, buildPatch(joker, patch), {runId: state.runId, revision: options.snapshot().state?.revision ?? state.revision}),
     () => {
      activeModifierPicker = undefined;
      if (!cleaned) render();
     },
    );
   },
  );

  tools.append(edBtn, stBtn);

  if (hasCounters) {
   const counterBtn = makeSlot(
    'owned-joker-counters',
    '#',
    'Editar valores variables del comodín',
    editingCounters,
    !canEdit,
    () => {
     editingCounters = !editingCounters;
     render();
     if (editingCounters) dialog.querySelector<HTMLInputElement>('.owned-counter-input')?.focus({preventScroll: true});
    },
   );
   tools.append(counterBtn);
  }

  const removeBtn = el('button', '×', 'shop-joker-remove owned-inline-remove');
  removeBtn.type = 'button';
  removeBtn.id = 'owned-joker-remove';
  removeBtn.disabled = !canEdit;
  removeBtn.title = loc === 'en' ? 'Remove Joker without selling' : 'Quitar comodín del inventario sin vender';
  removeBtn.setAttribute('aria-label', loc === 'en' ? `Remove ${name}` : `Quitar ${name} del inventario`);
  removeBtn.onclick = () => {
   const err = options.removeJoker(joker.instanceId, binding);
   if (err) {
    options.reportError(err);
    return;
   }
   cleanup(false);
  };
  tools.append(removeBtn);

  // Sell button directly below the Joker card
  const sellLabel = currentSell === null ? t('common.sell') : `${t('common.sell')} +$${currentSell}`;
  const sellBtn = el('button', sellLabel, 'owned-inline-sell');
  sellBtn.type = 'button';
  sellBtn.id = 'owned-joker-sell';
  sellBtn.disabled = !canEdit || eternal || currentSell === null;
  sellBtn.title = eternal
   ? (loc === 'en' ? 'An Eternal Joker cannot be sold.' : 'Un comodín Eterno no se puede vender.')
   : currentSell === null
    ? (loc === 'en' ? 'Click $? above to set its sell value.' : 'Pulsa en $? arriba para indicar su valor de venta.')
    : (loc === 'en' ? `Sell ${name} for $${currentSell}` : `Vender ${name} por $${currentSell}`);
  sellBtn.setAttribute('aria-label', sellBtn.title);
  sellBtn.onclick = () => {
   const err = options.sellJoker(joker.instanceId, binding);
   if (err) {
    options.reportError(err);
    return;
   }
   cleanup(false);
  };

  const actions = el('div', '', 'owned-inline-actions');
  actions.append(sellBtn);

  const nodes: HTMLElement[] = [priceTag, info, tools, actions];

  // 5. Optional compact inline counter editor (only when user taps # on a variable Joker)
  if (editingCounters && hasCounters && canEdit) {
   const counterForm = el('form', '', 'owned-inline-counter-pop');
   counterForm.noValidate = true;
   const inputs = new Map<string, HTMLInputElement>();
   for (const [key, spec] of Object.entries(specs)) {
    const row = el('label', spec.label, 'owned-counter-row');
    const input = el('input', '', 'owned-counter-input');
    input.type = 'number';
    input.inputMode = 'numeric';
    input.step = '1';
    input.min = String(spec.min);
    if (spec.max !== undefined) input.max = String(spec.max);
    const curVal = value(joker.counters[key]);
    input.value = curVal === undefined ? '' : String(curVal);
    input.placeholder = '—';
    row.append(input);
    counterForm.append(row);
    inputs.set(key, input);
   }
   const applyBtn = el('button', 'Aplicar', 'owned-counter-apply');
   applyBtn.type = 'submit';
   counterForm.append(applyBtn);
   counterForm.onsubmit = event => {
    event.preventDefault();
    const counters: Record<string, number | null> = {};
    for (const [key, input] of inputs.entries()) {
     const spec = specs[key]!;
     const raw = input.value.trim();
     if (!raw) {
      counters[key] = null;
      continue;
     }
     const n = Number(raw);
     if (!Number.isSafeInteger(n) || n < spec.min || (spec.max !== undefined && n > spec.max)) {
      options.reportError(`${spec.label}: valor fuera del rango admitido.`);
      return;
     }
     counters[key] = n;
    }
    const live = options.snapshot().state;
    const err = options.updateJoker(
     joker.instanceId,
     buildPatch(joker, {counters}),
     {runId: state.runId, revision: live?.revision ?? state.revision},
    );
    if (err) {
     options.reportError(err);
     return;
    }
    editingCounters = false;
    render();
   };
   nodes.push(counterForm);
  }

  dialog.replaceChildren(...nodes);
  reposition();
 };

 const onOutside = (event: PointerEvent) => {
  if (activeModifierPicker?.open) return;
  const target = event.target as Node | null;
  if (target && (dialog.contains(target) || options.trigger.contains(target))) return;
  cleanup(false);
 };
 const onEscape = (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || activeModifierPicker?.open) return;
  event.preventDefault();
  if (editingCounters) {
   editingCounters = false;
   render();
  } else {
   cleanup(true);
  }
 };
 const onRoute = () => {
  if (location.hash !== initialHash) cleanup(false);
 };

 activeOwnedCleanup = cleanupNoFocus;
 options.trigger.classList.add('is-owned-selected');
 stage.append(dialog);
 render();
 dialog.show();
 reposition();

 document.addEventListener('pointerdown', onOutside, true);
 document.addEventListener('keydown', onEscape, true);
 window.addEventListener('resize', reposition);
 window.addEventListener('hashchange', onRoute);

 // Hydrate full Balatro rich-text description asynchronously from catalog.json if not yet cached
 if (initOwned && !catalogEntry) {
  void loadJokerCatalog().then(data => {
   cachedJokerCatalog = data.jokers;
   if (cleaned) return;
   const match = data.jokers.find(item => jokerPickerCatalogId(item) === initOwned.catalogId);
   if (match) {
    catalogEntry = match;
    render();
   }
  }).catch(() => {/* Keep basic name fallback if catalog fails. */});
 }
}

/**
 * Compact inline Balatro interaction for an owned Consumable in #blind-consumables.
 * Shows direct clickable sell-value badge above card, Usar / Vender buttons below,
 * edition toggle (N), compact red X to remove, and Balatro description card.
 */
export function openOwnedConsumableInline(options: OwnedConsumableInlineOptions): void {
 const existing = document.getElementById('owned-consumable-inline') as HTMLDialogElement | null;
 const same = existing?.open && existing.dataset.instanceId === options.instanceId;
 closeOwnedInlineControls();
 hideBalatroTooltip();
 if (same) return;

 const stage = options.trigger.closest<HTMLElement>('.blind-stage');
 if (!stage) return;

 const dialog = el('dialog', '', 'owned-card-inline owned-consumable-inline');
 dialog.id = 'owned-consumable-inline';
 dialog.dataset.instanceId = options.instanceId;
 dialog.setAttribute('aria-label', 'Acciones del consumible');

 const initialHash = location.hash;
 let cleaned = false;

 const cleanup = (restoreFocus: boolean) => {
  if (cleaned) return;
  cleaned = true;
  if (activeOwnedCleanup === cleanupNoFocus) activeOwnedCleanup = null;
  window.removeEventListener('resize', reposition);
  window.removeEventListener('hashchange', onRoute);
  document.removeEventListener('pointerdown', onOutside, true);
  document.removeEventListener('keydown', onEscape, true);
  options.trigger.classList.remove('is-owned-selected');
  if (dialog.open) dialog.close();
  dialog.remove();
  if (restoreFocus && location.hash === initialHash && options.trigger.isConnected) {
   options.trigger.focus({preventScroll: true});
  }
 };
 const cleanupNoFocus = () => cleanup(false);

 const reposition = () => {
  const liveTrigger = options.trigger.isConnected
   ? options.trigger
   : stage.querySelector<HTMLElement>(`[data-owned-consumable="${CSS.escape(options.instanceId)}"]`);
  if (!liveTrigger) {
   cleanup(false);
   return;
  }
  positionPopoverAtTrigger(dialog, liveTrigger, stage);
  dialog.dataset.infoSide = 'left';
 };

 const render = () => {
  const {state, writable, dirty} = options.snapshot();
  const items: OwnedConsumable[] | undefined = state ? value(value(state.observed.jokerContext)?.consumables) : undefined;
  const item = items?.find(entry => entry.instanceId === options.instanceId);
  if (!state || !item) {
   cleanup(false);
   return;
  }
  const canEdit = writable && !dirty && state.phase !== 'finished';
  const binding = {runId: state.runId, revision: state.revision};
  const label = consumableLabel(item.catalogId);

  const priceTag = createDirectPriceTag({
   price: item.sellValue,
   prefix: '$',
   className: 'owned-price-tag',
   id: 'owned-consumable-sell-tag',
   editable: canEdit,
   ariaLabel: `Valor de venta de ${label}`,
   onCommit: newSell => {
    const err = options.changeConsumables([{type: 'update', instanceId: item.instanceId, changes: {edition: item.edition, sellValue: newSell}}], binding);
    if (!err) setTimeout(() => { if (!cleaned) render(); }, 0);
    return err;
   },
   onError: options.reportError,
  });

  const info = el('div', '', 'shop-joker-info owned-inline-info');
  const spec = buildConsumableTooltipSpec(item.catalogId, state, item.edition);
  if (spec) {
   info.append(el('h2', spec.title));
   const desc = el('p', '', 'shop-joker-description');
   desc.dataset.balatroSurface = 'light';
   desc.append(spec.body);
   info.append(desc);
   if (spec.badges?.length) {
    const badges = el('div', '', 'balatro-tooltip-badges');
    for (const badge of spec.badges) {
     const pill = el('span', badge.label, 'balatro-tooltip-badge');
     pill.dataset.badgeTone = badge.tone;
     badges.append(pill);
    }
    info.append(badges);
   }
  } else {
   info.append(el('h2', label));
  }

  const tools = el('div', '', 'owned-inline-tools');
  const negBtn = el('button', item.edition === 'negative' ? 'N' : '+', 'shop-joker-slot owned-inline-slot');
  negBtn.type = 'button';
  negBtn.id = 'owned-consumable-edition';
  negBtn.dataset.selected = String(item.edition === 'negative');
  negBtn.disabled = !canEdit;
  negBtn.title = item.edition === 'negative' ? 'Edición: Negativa (pulsa para Base)' : 'Marcar como Negativa';
  negBtn.setAttribute('aria-label', negBtn.title);
  negBtn.onclick = () => {
   const nextEd = item.edition === 'negative' ? 'base' : 'negative';
   const err = options.changeConsumables([{type: 'update', instanceId: item.instanceId, changes: {edition: nextEd, sellValue: item.sellValue}}], binding);
   if (err) options.reportError(err);
   else render();
  };

  const removeBtn = el('button', '×', 'shop-joker-remove owned-inline-remove');
  removeBtn.type = 'button';
  removeBtn.id = 'owned-consumable-remove';
  removeBtn.disabled = !canEdit;
  removeBtn.title = getLocale() === 'en' ? 'Remove consumable without selling' : 'Quitar consumible sin vender';
  removeBtn.setAttribute('aria-label', `${t('common.remove')} ${label}`);
  removeBtn.onclick = () => {
   const err = options.changeConsumables([{type: 'remove', instanceId: item.instanceId}], binding);
   if (err) {
    options.reportError(err);
    return;
   }
   cleanup(false);
  };
  tools.append(negBtn, removeBtn);

  const actions = el('div', '', 'owned-inline-actions');
  const isMoneyTarot = item.kind === 'tarot' && !!moneyTarotDefinition(item.catalogId);
  const isTargetTarot = item.kind === 'tarot' && !!tarotDefinition(item.catalogId);
  const canUsePlanet = item.kind === 'planet' && state.phase === 'shop';
  const canUseMoneyTarot = isMoneyTarot && (state.phase === 'shop' || state.phase === 'in_round');
  const canUseTargetTarot = isTargetTarot && state.phase === 'in_round';

  if (canUsePlanet || canUseMoneyTarot || canUseTargetTarot) {
   const useBtn = el('button', t('common.use'), 'owned-inline-use');
   useBtn.type = 'button';
   useBtn.id = 'owned-consumable-use';
   useBtn.disabled = !canEdit;
   useBtn.onclick = () => {
    if (canUseTargetTarot) {
     void applyTarotAction(state, {type: 'use_tarot', instanceId: item.instanceId, targetCardIds: []}, {expectedRevision: state.revision, updatedAt: state.updatedAt});
     const trig = options.trigger;
     cleanup(false);
     options.openTargetTarot(item.instanceId, trig);
     return;
    }
    const err = canUseMoneyTarot
     ? options.useMoneyTarot(item.instanceId, binding)
     : options.useConsumable(item.instanceId, binding);
    if (err) {
     options.reportError(err);
     return;
    }
    cleanup(false);
   };
   actions.append(useBtn);
  }

  const sellBtn = el('button', `${t('common.sell')} +$${item.sellValue}`, 'owned-inline-sell');
  sellBtn.type = 'button';
  sellBtn.id = 'owned-consumable-sell';
  sellBtn.disabled = !canEdit;
  sellBtn.onclick = () => {
   const err = options.sellConsumable(item.instanceId, binding);
   if (err) {
    options.reportError(err);
    return;
   }
   cleanup(false);
  };
  actions.append(sellBtn);

  dialog.replaceChildren(priceTag, info, tools, actions);
  reposition();
 };

 const onOutside = (event: PointerEvent) => {
  const target = event.target as Node | null;
  if (target && (dialog.contains(target) || options.trigger.contains(target))) return;
  cleanup(false);
 };
 const onEscape = (event: KeyboardEvent) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  cleanup(true);
 };
 const onRoute = () => {
  if (location.hash !== initialHash) cleanup(false);
 };

 activeOwnedCleanup = cleanupNoFocus;
 options.trigger.classList.add('is-owned-selected');
 stage.append(dialog);
 render();
 dialog.show();
 reposition();

 document.addEventListener('pointerdown', onOutside, true);
 document.addEventListener('keydown', onEscape, true);
 window.addEventListener('resize', reposition);
 window.addEventListener('hashchange', onRoute);
}
