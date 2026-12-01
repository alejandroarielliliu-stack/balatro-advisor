import {deckDefinition} from '../catalog/decks.js';
import {RANKS} from '../catalog/initial.js';
import type {Card} from '../catalog/initial.js';
import type {GameState} from '../state/model.js';
import {tarotCardButton} from './tarot-view.js';

const suits = [
  {id: 'S', symbol: '♠', name: 'Picas'},
  {id: 'H', symbol: '♥', name: 'Corazones'},
  {id: 'C', symbol: '♣', name: 'Tréboles'},
  {id: 'D', symbol: '♦', name: 'Diamantes'},
] as const;

const editions: Readonly<Record<string, string>> = {
  foil: 'Laminada', holo: 'Holográfica', holographic: 'Holográfica', polychrome: 'Polícroma',
};
const seals: Readonly<Record<string, string>> = {red: 'rojo', blue: 'azul', gold: 'dorado', purple: 'morado'};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

interface PackHandPickerOptions {
  state: GameState;
  cards: readonly Card[];
  selected: readonly string[];
  count: number | null;
  trigger: HTMLElement;
  canWrite(): boolean;
  onSave(ids: string[]): string | null;
}

/** Selection stays in the dialog until the complete hand is registered. */
export function openPackHandPicker({state, cards, selected, count, trigger, canWrite, onSave}: PackHandPickerOptions): void {
  if (document.getElementById('pack-hand-dialog')) return;

  const dialog = element('dialog', '', 'pack-hand-dialog');
  dialog.id = 'pack-hand-dialog';
  const limit = count ?? cards.length;
  const initialHash = location.hash;
  const cardIds = new Set(cards.map(card => card.instanceId));
  const picked = new Set(selected.filter(id => cardIds.has(id)).slice(0, limit));
  const cardControls = new Map<string, {button: HTMLButtonElement; order: HTMLElement}>();

  const header = element('header', '', 'pack-hand-dialog-header');
  const title = element('h2', 'Selecciona la mano visible');
  title.id = 'pack-hand-dialog-title';
  title.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', title.id);
  const deckId = state.observed.deckId;
  const deckName = deckId.status === 'known' ? deckDefinition(deckId.value)?.name : undefined;
  const total = `${cards.length} ${cards.length === 1 ? 'carta' : 'cartas'}`;
  header.append(title, element('p', deckName ? `${deckName} · ${total}` : `Mazo actual · ${total}`));

  const hint = element('p', 'Pulsa las cartas que ves en el orden en que aparecieron, de izquierda a derecha.', 'pack-hand-dialog-hint');
  hint.id = 'pack-hand-dialog-hint';
  dialog.setAttribute('aria-describedby', hint.id);
  const deck = element('div', '', 'pack-hand-dialog-deck');
  const footer = element('footer', '', 'pack-hand-dialog-footer');
  const progress = element('output', '', 'pack-hand-count');
  progress.id = 'pack-hand-count';
  progress.setAttribute('aria-live', 'polite');
  const error = element('p', '', 'pack-hand-dialog-error');
  error.setAttribute('role', 'alert');
  const actions = element('div', '', 'pack-hand-dialog-actions');
  const cancel = element('button', 'Cancelar', 'secondary');
  cancel.type = 'button';
  cancel.id = 'pack-hand-cancel';
  cancel.onclick = () => dialog.close();
  const submit = element('button', 'Registrar mano');
  submit.type = 'button';
  submit.id = 'pack-observe-hand';
  submit.dataset.write = '';
  actions.append(cancel, submit);
  footer.append(progress, error, actions);

  function refreshSelection() {
    const order = new Map([...picked].map((id, index) => [id, index + 1]));
    for (const [id, control] of cardControls) {
      const position = order.get(id);
      control.button.setAttribute('aria-pressed', String(position !== undefined));
      control.button.setAttribute('aria-disabled', String(position === undefined && picked.size >= limit));
      control.order.textContent = position === undefined ? '' : String(position);
      control.order.hidden = position === undefined;
    }
    const totalSelected = count === null ? String(picked.size) : `${picked.size}/${count}`;
    progress.textContent = `${totalSelected} ${picked.size === 1 && count === null ? 'carta' : 'cartas'}`;
    const incomplete = count !== null && picked.size !== count;
    submit.dataset.localDisabled = String(incomplete);
    submit.disabled = incomplete || !canWrite();
    submit.textContent = picked.size === 0 && !incomplete ? 'Registrar mano vacía' : 'Registrar mano';
  }

  function toggleCard(id: string) {
    error.textContent = '';
    if (!picked.delete(id)) {
      if (picked.size >= limit) {
        error.textContent = `Ya elegiste ${limit} cartas. Quita una para cambiar la mano.`;
        return;
      }
      picked.add(id);
    }
    refreshSelection();
  }

  for (const suit of suits) {
    const cardsOfSuit = cards.filter(card => card.suit === suit.id)
      .sort((first, second) => RANKS.indexOf(second.rank) - RANKS.indexOf(first.rank));
    if (!cardsOfSuit.length) continue;
    const row = element('section', '', 'pack-hand-suit');
    const suitTitle = element('h3', `${suit.symbol} ${suit.name}`, 'pack-hand-suit-title');
    suitTitle.id = `pack-hand-suit-${suit.id}`;
    row.setAttribute('aria-labelledby', suitTitle.id);
    const rowCards = element('div', '', 'pack-hand-suit-cards');
    for (const card of cardsOfSuit) {
      const button = tarotCardButton(card);
      button.classList.add('pack-hand-card');
      button.dataset.packHandCard = card.instanceId;
      button.dataset.edition = card.edition;
      button.dataset.seal = card.seal;
      const attributes = [
        card.edition === 'base' ? '' : editions[card.edition] ?? card.edition,
        card.seal === 'none' ? '' : `Sello ${seals[card.seal] ?? card.seal}`,
        card.extraChips ? `+${card.extraChips} fichas` : '',
        card.debuff ? 'Debilitada' : '',
      ].filter(Boolean);
      if (attributes.length) button.title += ' · ' + attributes.join(' · ');
      button.setAttribute('aria-label', button.title);
      if (card.seal !== 'none') {
        const seal = element('span', '', 'pack-hand-card-seal');
        seal.setAttribute('aria-hidden', 'true');
        button.append(seal);
      }
      const order = element('span', '', 'pack-hand-card-order');
      order.setAttribute('aria-hidden', 'true');
      button.append(order);
      button.onclick = () => toggleCard(card.instanceId);
      cardControls.set(card.instanceId, {button, order});
      rowCards.append(button);
    }
    row.append(suitTitle, rowCards);
    deck.append(row);
  }

  submit.onclick = () => {
    if (!canWrite() || (count !== null && picked.size !== count)) {
      refreshSelection();
      return;
    }
    const issue = onSave([...picked]);
    if (issue) {
      error.textContent = issue;
      return;
    }
    dialog.close();
  };

  const onRoute = () => {
    if (location.hash !== initialHash) dialog.close();
  };
  window.addEventListener('hashchange', onRoute);
  dialog.addEventListener('close', () => {
    window.removeEventListener('hashchange', onRoute);
    dialog.remove();
    if (location.hash !== initialHash) return;
    const currentTrigger = trigger.isConnected ? trigger : document.getElementById(trigger.id)
      ?? document.getElementById('pack-hand-open') ?? document.getElementById('pack-hand-editor');
    currentTrigger?.focus({preventScroll: true});
  }, {once: true});

  dialog.append(header, hint, deck, footer);
  (document.getElementById('app-shell') ?? document.body).append(dialog);
  refreshSelection();
  dialog.showModal();
  title.focus({preventScroll: true});
}
