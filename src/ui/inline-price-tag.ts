export interface DirectPriceTagOptions {
 price: number | null;
 prefix?: string;
 className?: string;
 id?: string;
 editable: boolean;
 ariaLabel: string;
 onCommit(price: number): string | null;
 onError?(message: string): void;
}

/**
 * Clickable Balatro price / sell-value indicator ($X).
 * Clicking directly on the badge opens an inline integer input (Enter saves, Escape/blur cancels)
 * without requiring any pencil icon or modal dialog.
 */
export function createDirectPriceTag(options: DirectPriceTagOptions): HTMLElement {
 const prefix = options.prefix ?? '$';
 const formatText = (val: number | null) => (val === null ? `${prefix}?` : `${prefix}${val}`);

 const tag = document.createElement('strong');
 tag.className = options.className ?? 'game-shop-price-tag';
 if (options.id) tag.id = options.id;
 tag.textContent = formatText(options.price);
 tag.dataset.priceEditable = String(options.editable);

 if (!options.editable) return tag;

 tag.setAttribute('role', 'button');
 tag.tabIndex = 0;
 tag.setAttribute('aria-label', `${options.ariaLabel} (${formatText(options.price)}). Pulsa para editar.`);
 tag.title = 'Pulsa para editar el precio';

 let editing = false;
 let committing = false;

 const finishEdit = (restoreText: string, restoreFocus: boolean) => {
  if (!editing) return;
  editing = false;
  delete tag.dataset.priceEditing;
  tag.replaceChildren(restoreText);
  if (restoreFocus && tag.isConnected) tag.focus({preventScroll: true});
 };

 const startEdit = (event: Event) => {
  event.preventDefault();
  event.stopPropagation();
  if (editing) return;
  editing = true;
  tag.dataset.priceEditing = 'true';

  const input = document.createElement('input');
  input.type = 'number';
  input.inputMode = 'numeric';
  input.min = '0';
  input.step = '1';
  input.className = 'inline-price-input game-shop-price-input';
  input.autocomplete = 'off';
  input.enterKeyHint = 'done';
  input.setAttribute('aria-label', options.ariaLabel);
  input.value = options.price === null ? '' : String(options.price);

  const tryCommit = () => {
   if (!editing || committing) return;
   const raw = input.value.trim();
   if (input.validity.badInput || raw === '') {
    input.setAttribute('aria-invalid', 'true');
    options.onError?.('Introduce un precio en dólares enteros ($0 o más).');
    input.focus({preventScroll: true});
    return;
   }
   const parsed = Number(raw);
   if (!Number.isSafeInteger(parsed) || parsed < 0) {
    input.setAttribute('aria-invalid', 'true');
    options.onError?.('Introduce un precio en dólares enteros ($0 o más).');
    input.focus({preventScroll: true});
    return;
   }
   if (parsed === options.price) {
    finishEdit(formatText(options.price), true);
    return;
   }
   committing = true;
   let problem: string | null = null;
   try {
    problem = options.onCommit(parsed);
   } finally {
    committing = false;
   }
   if (problem) {
    input.setAttribute('aria-invalid', 'true');
    options.onError?.(problem);
    input.focus({preventScroll: true});
    return;
   }
   finishEdit(formatText(parsed), false);
  };

  input.addEventListener('pointerdown', e => e.stopPropagation());
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('keydown', e => {
   if (e.isComposing) return;
   if (e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    tryCommit();
    return;
   }
   if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    finishEdit(formatText(options.price), true);
   }
  });
  input.addEventListener('blur', () => {
   if (committing) return;
   finishEdit(formatText(options.price), false);
  });

  const prefixNode = document.createElement('span');
  prefixNode.className = 'inline-price-prefix';
  prefixNode.textContent = prefix;
  prefixNode.setAttribute('aria-hidden', 'true');

  tag.replaceChildren(prefixNode, input);
  input.focus({preventScroll: true});
  input.select();
 };

 tag.addEventListener('pointerdown', event => {
  event.stopPropagation();
 });
 tag.addEventListener('click', startEdit);
 tag.addEventListener('keydown', event => {
  if (editing) return;
  if (event.key === 'Enter' || event.key === ' ') {
   startEdit(event);
  }
 });

 return tag;
}
