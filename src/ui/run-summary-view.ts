import {bossDefinition} from '../catalog/bosses.js';
import type {HandId} from '../catalog/initial.js';
import type {Fact,GameState} from '../state/model.js';
import type {ConfirmedRecord} from '../storage/confirmed-store.js';
import {activeHistory,historyTargets} from '../storage/confirmed-record.js';
import {blindArt} from './blind-art.js';
import {jokerArt} from './collection.js';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
 const node = document.createElement(tag);
 node.textContent = text;
 node.className = className;
 return node;
};
const value = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

const HAND_LABELS: Readonly<Record<HandId, string>> = {
 flush_five: 'Cinco de color',
 flush_house: 'Full de color',
 five_kind: 'Cinco iguales',
 straight_flush: 'Escalera de color',
 four_kind: 'Póker',
 full_house: 'Full',
 flush: 'Color',
 straight: 'Escalera',
 three_kind: 'Trío',
 two_pair: 'Doble pareja',
 pair: 'Pareja',
 high_card: 'Carta alta',
};

const PURCHASE_ACTIONS = new Set([
 'buy',
 'replace',
 'buy_voucher',
 'buy_pack',
 'buy_consumable',
 'buy_use_consumable',
 'buy_playing_card',
]);

export interface RunSummaryBlindInfo {
 name: string;
 artId: string;
 kind: 'small' | 'big' | 'boss';
 shortDescription?: string;
}

export interface RunSummaryStats {
 outcome: 'won' | 'lost';
 bestHandScore: number | null;
 mostPlayedHand: {handId: HandId; label: string; count: number} | null;
 cardsPlayed: number | null;
 cardsDiscarded: number | null;
 cardsPurchased: number | null;
 timesRerolled: number | null;
 ante: number | null;
 round: number | null;
 finalMoney: number | null;
 blind: RunSummaryBlindInfo | null;
 seed: string | null;
 jokerCount: number | null;
}

/**
 * Pure observed-facts-only stats extractor for Game Over / Victory (T14).
 * Never invents unknown stats; unknown values stay null and render as "—".
 */
export function computeRunSummaryStats(
 state: GameState,
 history: ConfirmedRecord['history'],
): RunSummaryStats {
 const outcome: 'won' | 'lost' =
  state.schemaVersion === '0.2' && state.phase === 'finished' && state.phaseData.outcome === 'won'
   ? 'won'
   : 'lost';

 // Best observed score from recorded rounds (never invents unrecorded hand scores).
 let bestHandScore: number | null = null;
 for (const entry of state.recentRounds ?? []) {
  if (Number.isSafeInteger(entry.score) && entry.score > 0) {
   bestHandScore = bestHandScore === null ? entry.score : Math.max(bestHandScore, entry.score);
  }
 }

 // Most played poker hand from cumulative handCounts (single source of truth, T08).
 let mostPlayedHand: RunSummaryStats['mostPlayedHand'] = null;
 const ctx = value(state.observed.jokerContext);
 if (ctx?.handCounts) {
  for (const [key, fact] of Object.entries(ctx.handCounts)) {
   if (fact?.status !== 'known' || fact.value <= 0) continue;
   const handId = key as HandId;
   if (!(handId in HAND_LABELS)) continue;
   if (!mostPlayedHand || fact.value > mostPlayedHand.count) {
    mostPlayedHand = {handId, label: HAND_LABELS[handId], count: fact.value};
   }
  }
 }

 // Purchases and rerolls synced strictly from active journal history.
 const active = activeHistory(history);
 const hasTrackedHistory = active.length > 0 || state.revision === 0;
 let cardsPurchased: number | null = hasTrackedHistory ? 0 : null;
 let timesRerolled: number | null = hasTrackedHistory ? 0 : null;
 if (hasTrackedHistory) {
  for (const entry of active) {
   if (entry.kind === 'action' && entry.action && PURCHASE_ACTIONS.has(entry.action.type)) {
    cardsPurchased = (cardsPurchased ?? 0) + 1;
   } else if (entry.kind === 'correction' && entry.reason?.startsWith('Compra registrada con precio observado')) {
    cardsPurchased = (cardsPurchased ?? 0) + 1;
   }
   if (entry.kind === 'progress' && 'progress' in entry && entry.progress?.command?.type === 'record_reroll') {
    timesRerolled = (timesRerolled ?? 0) + 1;
   } else if (entry.kind === 'correction' && entry.reason?.includes('Renovación observada')) {
    timesRerolled = (timesRerolled ?? 0) + 1;
   }
  }
 }

 // Ante & round reached.
 const currentBlind = value(state.observed.nextBlind);
 const clearedBlind = value(state.observed.lastCleared);
 const ref = outcome === 'won' ? (clearedBlind ?? currentBlind) : (currentBlind ?? clearedBlind);
 const ante = ref?.ante ?? null;
 const skipped = value(ctx?.blindsSkipped);
 const round =
  ref && skipped !== undefined
   ? Math.max(1, (ref.ante - 1) * 3 + ({small: 0, big: 1, boss: 2}[ref.kind]) - skipped + 1)
   : null;

 // Final money: known directly on Victory; on Loss, fall back to the exact observed balance right before pressing "Perdí la ronda".
 let finalMoney = value(state.observed.money) ?? null;
 if (finalMoney === null && outcome === 'lost' && active.length > 0) {
  const latest = active[active.length - 1];
  if (latest?.kind === 'progress' && 'progress' in latest && latest.progress?.command?.type === 'report_result') {
   finalMoney = value(latest.before.observed.money) ?? null;
  }
 }

 // Blind that caused defeat (or Ante 8 Boss conquered on victory).
 let blind: RunSummaryBlindInfo | null = null;
 const blindSource = currentBlind ?? (clearedBlind ? {...clearedBlind, bossId: undefined} : undefined);
 if (blindSource) {
  if (blindSource.kind === 'small') {
   blind = {name: 'Ciega pequeña', artId: 'small', kind: 'small'};
  } else if (blindSource.kind === 'big') {
   blind = {name: 'Ciega grande', artId: 'big', kind: 'big'};
  } else {
   const visibleBoss = value(state.observed.visibleBoss);
   const rawBossId =
    ('bossId' in blindSource && blindSource.bossId ? value(blindSource.bossId) : undefined)
    ?? (visibleBoss?.ante === blindSource.ante ? value(visibleBoss.bossId) : undefined);
   const def = rawBossId ? bossDefinition(rawBossId) : undefined;
   blind = {
    name: def?.name ?? (rawBossId && rawBossId !== 'none' ? rawBossId : 'Ciega jefe'),
    artId: def?.artId ?? (rawBossId && rawBossId !== 'none' ? rawBossId : 'boss'),
    kind: 'boss',
    ...(def?.shortDescription ? {shortDescription: def.shortDescription} : {}),
   };
  }
 }

 const seed = state.schemaVersion === '0.2' && state.seed?.trim() ? state.seed.trim() : null;
 const jokers = value(state.observed.jokers);

 return {
  outcome,
  bestHandScore,
  mostPlayedHand,
  // Individual card plays/discards are not observed by Balatro Advisor; keep honest "—".
  cardsPlayed: null,
  cardsDiscarded: null,
  cardsPurchased,
  timesRerolled,
  ante,
  round,
  finalMoney,
  blind,
  seed,
  jokerCount: jokers ? jokers.length : null,
 };
}

/** Brief, honest Advisor observation derived strictly from recorded run facts. */
export function buildAdvisorPostmortem(stats: RunSummaryStats): string {
 const parts: string[] = [];
 if (stats.outcome === 'won') {
  if (stats.blind) parts.push(`Superaste ${stats.blind.name} y completaste el ante 8.`);
  else parts.push('Completaste los 8 antes de la partida.');
  if (stats.mostPlayedHand) {
   parts.push(`Tu mano base fue ${stats.mostPlayedHand.label} (${stats.mostPlayedHand.count}).`);
  } else if (stats.finalMoney !== null) {
   parts.push(`Cerraste con $${stats.finalMoney} y ${stats.cardsPurchased ?? 0} compras.`);
  }
  return parts.join(' ');
 }

 if (stats.ante !== null && stats.blind) {
  parts.push(`Caíste en ante ${stats.ante} ante ${stats.blind.name}.`);
 } else if (stats.blind) {
  parts.push(`Caíste ante ${stats.blind.name}.`);
 } else {
  parts.push('Partida finalizada.');
 }

 if (stats.finalMoney !== null && stats.finalMoney >= 25 && (stats.cardsPurchased ?? 0) <= 2) {
  parts.push(`Quedaron $${stats.finalMoney} sin invertir en la tienda.`);
 } else if (stats.mostPlayedHand) {
  parts.push(`Tu mano más jugada fue ${stats.mostPlayedHand.label} (${stats.mostPlayedHand.count}).`);
 } else if (stats.jokerCount !== null && stats.jokerCount <= 1 && (stats.ante ?? 1) >= 2) {
  parts.push(`Llegaste con ${stats.jokerCount === 0 ? 'sin comodines' : 'solo 1 comodín'} en equipo.`);
 } else if (stats.cardsPurchased !== null && stats.timesRerolled !== null) {
  parts.push(`Registraste ${stats.cardsPurchased} compras y ${stats.timesRerolled} renovaciones.`);
 }
 return parts.join(' ');
}

export interface RunSummaryOverlayOptions {
 onNewRun(): void;
 onMainMenu(): void;
 onUndo(): string | null;
}

/**
 * T14: Balatro-faithful Game Over (red overlay) and Ante 8 Victory (emerald-gold overlay)
 * rendered right over the visible run table background.
 */
export function mountRunSummaryOverlay(stage: HTMLElement, options: RunSummaryOverlayOptions) {
 const overlay = el('section', '', 'run-summary-overlay');
 overlay.id = 'run-summary-overlay';
 overlay.hidden = true;
 overlay.setAttribute('aria-label', 'Resumen de la partida');
 stage.append(overlay);

 let renderedToken = '';
 let copyTimer: ReturnType<typeof setTimeout> | undefined;
 let lastCopyMessage = '';

 const makeStatRow = (labelText: string, valueText: string, valueTone = '', wide = false): HTMLElement => {
  const row = el('div', '', `run-summary-row${wide ? ' is-wide' : ''}`);
  const label = el('span', labelText, 'run-summary-label');
  const val = el('strong', valueText, `run-summary-value${valueTone ? ' tone-' + valueTone : ''}`);
  row.append(label, val);
  return row;
 };

 function refresh(state: GameState | null, history: ConfirmedRecord['history'], writable: boolean): void {
  const show =
   state?.schemaVersion === '0.2'
   && state.phase === 'finished'
   && (state.phaseData.outcome === 'lost' || state.phaseData.outcome === 'won');
  overlay.hidden = !show;
  if (!show || !state) {
   renderedToken = '';
   return;
  }

  const canUndo = writable && Boolean(historyTargets(history).undo);
  const stats = computeRunSummaryStats(state, history);
  const token = JSON.stringify([stats, canUndo]);
  if (token === renderedToken) return;
  renderedToken = token;

  const isWin = stats.outcome === 'won';
  overlay.dataset.outcome = stats.outcome;
  overlay.setAttribute('aria-label', isWin ? 'Victoria — Resumen de la partida' : 'Game Over — Resumen de la partida');

  const layout = el('div', '', 'run-summary-layout');

  // Left: Jimbo Joker + confetti accents + Advisor postmortem bubble
  const advisorCol = el('div', '', 'run-summary-advisor');
  const jimboWrap = el('div', '', 'run-summary-jimbo');
  jimboWrap.append(jokerArt('j_joker', 'Comodín asesor'));
  const speech = el('div', '', 'run-summary-speech');
  speech.id = 'run-summary-advisor-message';
  speech.textContent = buildAdvisorPostmortem(stats);
  advisorCol.append(jimboWrap, speech);

  // Center: Balatro Game Over / Victory panel
  const panel = el('div', '', 'run-summary-panel');
  const heading = el('h1', isWin ? '¡VICTORIA!' : 'GAME OVER', 'run-summary-title');
  heading.id = 'run-summary-title';

  const well = el('div', '', 'run-summary-well');

  // Top wide rows (Best Hand + Most Played Hand)
  const bestRow = el('div', '', 'run-summary-row is-wide');
  bestRow.dataset.stat = 'best-hand';
  bestRow.append(el('span', 'Mejor mano', 'run-summary-label'));
  const bestVal = el('strong', '', 'run-summary-value tone-red');
  if (stats.bestHandScore !== null) {
   const chip = el('span', '✺', 'run-summary-chip-icon');
   chip.setAttribute('aria-hidden', 'true');
   bestVal.append(chip, ' ', stats.bestHandScore.toLocaleString('es'));
  } else {
   bestVal.textContent = '—';
   bestVal.classList.add('is-unknown');
  }
  bestRow.append(bestVal);

  const mostRow = makeStatRow(
   'Mano más jugada',
   stats.mostPlayedHand ? `${stats.mostPlayedHand.label} [${stats.mostPlayedHand.count}]` : '—',
   stats.mostPlayedHand ? 'light' : 'muted',
   true,
  );
  mostRow.dataset.stat = 'most-played-hand';

  // Two-column stats body matching Balatro original layout
  const cols = el('div', '', 'run-summary-columns');
  const leftCol = el('div', '', 'run-summary-col');
  const rightCol = el('div', '', 'run-summary-col');

  const playedRow = makeStatRow('Cartas jugadas', stats.cardsPlayed !== null ? String(stats.cardsPlayed) : '—', stats.cardsPlayed !== null ? 'blue' : 'muted');
  playedRow.dataset.stat = 'cards-played';
  const discardedRow = makeStatRow('Cartas descartadas', stats.cardsDiscarded !== null ? String(stats.cardsDiscarded) : '—', stats.cardsDiscarded !== null ? 'red' : 'muted');
  discardedRow.dataset.stat = 'cards-discarded';
  const boughtRow = makeStatRow('Cartas compradas', stats.cardsPurchased !== null ? String(stats.cardsPurchased) : '—', stats.cardsPurchased !== null ? 'gold' : 'muted');
  boughtRow.dataset.stat = 'cards-purchased';
  const rerollRow = makeStatRow('Renovaciones', stats.timesRerolled !== null ? String(stats.timesRerolled) : '—', stats.timesRerolled !== null ? 'teal' : 'muted');
  rerollRow.dataset.stat = 'times-rerolled';
  const moneyRow = makeStatRow(
   'Dinero final',
   stats.finalMoney !== null ? (stats.finalMoney < 0 ? `-$${Math.abs(stats.finalMoney)}` : `$${stats.finalMoney}`) : '—',
   stats.finalMoney !== null ? 'gold' : 'muted',
  );
  moneyRow.dataset.stat = 'final-money';

  const seedGroup = el('div', '', 'run-summary-seed-group');
  const seedRow = makeStatRow('Semilla', stats.seed ?? '—', stats.seed ? 'light' : 'muted');
  seedRow.dataset.stat = 'seed';
  seedGroup.append(seedRow);

  if (stats.seed) {
   const copyWrap = el('div', '', 'run-summary-copy-wrap');
   const copyBtn = el('button', 'Copiar', 'run-summary-copy-btn');
   copyBtn.type = 'button';
   copyBtn.id = 'run-summary-copy-seed';
   copyBtn.setAttribute('aria-label', `Copiar semilla ${stats.seed}`);
   const copyTip = el('span', '', 'run-summary-copy-tip');
   copyTip.setAttribute('role', 'status');
   copyBtn.onclick = async () => {
    clearTimeout(copyTimer);
    let ok = false;
    try {
     await navigator.clipboard.writeText(stats.seed!);
     ok = true;
    } catch {
     ok = false;
    }
    let msg = ok ? '¡Copiada!' : 'No se pudo copiar';
    if (msg === lastCopyMessage) msg += '\u00A0';
    lastCopyMessage = msg;
    copyBtn.dataset.copied = String(ok);
    copyTip.textContent = msg;
    copyTimer = setTimeout(() => {
     delete copyBtn.dataset.copied;
     copyTip.textContent = '';
    }, 2000);
   };
   copyWrap.append(copyBtn, copyTip);
   seedGroup.append(copyWrap);
  }

  leftCol.append(playedRow, discardedRow, boughtRow, rerollRow, moneyRow, seedGroup);

  const anteRow = makeStatRow('Ante', stats.ante !== null ? String(stats.ante) : '—', stats.ante !== null ? 'gold' : 'muted');
  anteRow.dataset.stat = 'ante';
  const roundRow = makeStatRow('Ronda', stats.round !== null ? String(stats.round) : '—', stats.round !== null ? 'gold' : 'muted');
  roundRow.dataset.stat = 'round';

  const blindCard = el('div', '', 'run-summary-blind-card');
  blindCard.dataset.stat = 'blind';
  blindCard.append(el('span', isWin ? 'Jefe vencido' : 'Derrotado por', 'run-summary-blind-heading'));
  const blindBody = el('div', '', 'run-summary-blind-body');
  if (stats.blind) {
   blindBody.append(
    el('strong', stats.blind.name, 'run-summary-blind-name'),
    blindArt(stats.blind.artId, stats.blind.name),
   );
  } else {
   blindBody.append(el('strong', '—', 'run-summary-blind-name'));
  }
  blindCard.append(blindBody);

  rightCol.append(anteRow, roundRow, blindCard);
  cols.append(leftCol, rightCol);
  well.append(bestRow, mostRow, cols);

  // Bottom action buttons (New Run, Main Menu, plus Undo for accidental defeat!)
  const actions = el('div', '', 'run-summary-actions');
  const newRunBtn = el('button', 'Nueva partida', 'run-summary-btn');
  newRunBtn.type = 'button';
  newRunBtn.id = 'run-summary-new';
  newRunBtn.onclick = options.onNewRun;

  const mainMenuBtn = el('button', 'Menú principal', 'run-summary-btn');
  mainMenuBtn.type = 'button';
  mainMenuBtn.id = 'run-summary-menu';
  mainMenuBtn.onclick = options.onMainMenu;

  actions.append(newRunBtn, mainMenuBtn);

  const errorLine = el('p', '', 'run-summary-error');
  errorLine.setAttribute('role', 'alert');

  if (canUndo) {
   const undoBtn = el('button', isWin ? '↶ Deshacer último registro' : '↶ Deshacer derrota', 'run-summary-undo');
   undoBtn.type = 'button';
   undoBtn.id = 'run-summary-undo';
   undoBtn.onclick = () => {
    const err = options.onUndo();
    if (err) errorLine.textContent = err;
   };
   actions.append(undoBtn);
  }

  panel.append(heading, well, actions, errorLine);
  layout.append(advisorCol, panel);
  overlay.replaceChildren(layout);
 }

 return {refresh, element: overlay};
}
