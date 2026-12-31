import {getLocale} from '../i18n/index.js';
import {BALATRO_DESCRIPTIONS} from '../catalog/balatro-descriptions.js';
import type {JokerReference} from '../catalog/collection.js';

export type BalatroColorKey =
 | 'red'
 | 'mult'
 | 'blue'
 | 'chips'
 | 'green'
 | 'money'
 | 'gold'
 | 'attention'
 | 'orange'
 | 'purple'
 | 'white'
 | 'inactive'
 | 'spades'
 | 'hearts'
 | 'clubs'
 | 'diamonds'
 | 'tarot'
 | 'planet'
 | 'spectral'
 | 'voucher'
 | 'joker'
 | 'enhanced'
 | 'edition'
 | 'dark_edition'
 | 'legendary'
 | 'light_black'
 | 'black'
 | 'grey'
 | 'rarity1'
 | 'rarity2'
 | 'rarity3'
 | 'rarity4'
 | 'hand_lvl1'
 | 'hand_lvl2'
 | 'hand_lvl3'
 | 'hand_lvl4'
 | 'hand_lvl5'
 | 'hand_lvl6'
 | 'hand_lvl7';

const KNOWN_COLORS: ReadonlySet<string> = new Set<BalatroColorKey>([
 'red','mult','blue','chips','green','money','gold','attention','orange','purple','white','inactive',
 'spades','hearts','clubs','diamonds','tarot','planet','spectral','voucher','joker','enhanced',
 'edition','dark_edition','legendary','light_black','black','grey',
 'rarity1','rarity2','rarity3','rarity4',
 'hand_lvl1','hand_lvl2','hand_lvl3','hand_lvl4','hand_lvl5','hand_lvl6','hand_lvl7',
]);

export interface BalatroSegment {
 readonly text: string;
 readonly color?: BalatroColorKey;
 readonly background?: BalatroColorKey;
 readonly scale?: number;
 readonly effect?: '1' | '2';
 readonly ref?: string;
}

export interface BalatroLine {
 readonly segments: readonly BalatroSegment[];
}

export interface BalatroTextOptions {
 /** Dynamic 1-based color overrides for {V:n} directives (e.g. suit or hand-level colors). */
 readonly varColors?: readonly string[];
 /** Dynamic 1-based variable value overrides for #n# placeholders. */
 readonly liveVars?: Readonly<Record<number, string | number>>;
 /** Render lines separated by spaces instead of line breaks (<br>). */
 readonly inline?: boolean;
 /** Strip trailing static "(Actual...)" / "(Actualmente...)" / "(Currently...)" lines. */
 readonly stripCurrentLine?: boolean;
 /** Optional CSS class added to badge/styled spans for surface theming. */
 readonly surface?: 'light' | 'dark';
}

interface RawControl {
 color?: BalatroColorKey;
 background?: BalatroColorKey;
 scale?: number;
 effect?: '1' | '2';
 ref?: string;
}

export function normalizeBalatroColor(raw: string | undefined): BalatroColorKey | undefined {
 if (!raw) return undefined;
 const key = raw.trim().toLowerCase();
 if (KNOWN_COLORS.has(key)) return key as BalatroColorKey;
 if (key === 'filter' || key === 'important') return 'attention';
 if (key === 'xmult') return 'mult';
 if (key === 'chance') return 'green';
 if (key === 'common') return 'rarity1';
 if (key === 'uncommon') return 'rarity2';
 if (key === 'rare') return 'rarity3';
 return undefined;
}

/** Map a poker hand level (1..N) to Balatro's native G.C.HAND_LEVELS color key. */
export function handLevelColorKey(level: number): BalatroColorKey {
 const clamped = Math.max(1, Math.min(7, Math.floor(level)));
 return `hand_lvl${clamped}` as BalatroColorKey;
}

function parseControlBlock(rawBlock: string, varColors?: readonly string[]): RawControl {
 const trimmed = rawBlock.trim();
 if (!trimmed) return {};
 const control: RawControl = {};
 for (const part of trimmed.split(',')) {
  const colon = part.indexOf(':');
  if (colon <= 0) continue;
  const key = part.slice(0, colon).trim();
  const val = part.slice(colon + 1).trim();
  if (key === 'C') {
   const color = normalizeBalatroColor(val);
   if (color) control.color = color;
  } else if (key === 'X') {
   const bg = normalizeBalatroColor(val);
   if (bg) control.background = bg;
  } else if (key === 'V') {
   const idx = Number.parseInt(val, 10);
   const mapped = Number.isInteger(idx) && idx >= 1 ? varColors?.[idx - 1] : undefined;
   control.color = normalizeBalatroColor(mapped) ?? 'attention';
  } else if (key === 's' || key === 'S') {
   const scale = Number.parseFloat(val);
   if (Number.isFinite(scale) && scale > 0) control.scale = Math.max(0.78, Math.min(1.22, scale));
  } else if (key === 'E' && (val === '1' || val === '2')) {
   control.effect = val;
  } else if (key === 'T' && val) {
   control.ref = val;
  }
 }
 return control;
}

function formatVariableValue(val: unknown): string {
 if (val === null || val === undefined) return '?';
 if (typeof val === 'number') {
  if (Number.isInteger(val)) return String(val);
  return String(Number(val.toFixed(2)));
 }
 return String(val);
}

function interpolateVariables(
 text: string,
 vars?: readonly unknown[],
 liveVars?: Readonly<Record<number, string | number>>,
): string {
 return text
  .replace(/#(\d+)#/g, (match, digits: string) => {
   const idx = Number.parseInt(digits, 10);
   if (!Number.isInteger(idx) || idx < 1) return match;
   if (liveVars && Object.prototype.hasOwnProperty.call(liveVars, idx)) {
    return formatVariableValue(liveVars[idx]);
   }
   if (vars && idx <= vars.length && vars[idx - 1] !== undefined) {
    return formatVariableValue(vars[idx - 1]);
   }
   return match;
  })
  .replace(/cualquierpaquete/gi, 'cualquier paquete');
}

function isStaticCurrentLine(line: string): boolean {
 const stripped = line.replace(/\{[^}]*\}/g, '').trim();
 return /^\((?:Actual(?:mente)?|Currently)\b[^)]*\)$/i.test(stripped);
}

/** Parse Balatro localization template lines following 1.0.1o loc_parse_string rules. */
export function parseBalatroLines(
 template: string | readonly string[],
 vars?: readonly unknown[],
 options: BalatroTextOptions = {},
): BalatroLine[] {
 const rawLines = Array.isArray(template) ? [...template] : String(template).split('\n');
 const filtered = options.stripCurrentLine
  ? rawLines.filter(line => !isStaticCurrentLine(line))
  : rawLines;
 const parsedLines: BalatroLine[] = [];

 for (const rawLine of filtered) {
  const segments: BalatroSegment[] = [];
  let control: RawControl = {};
  let cursor = 0;

  const pushText = (chunk: string, active: RawControl) => {
   if (!chunk) return;
   const interpolated = interpolateVariables(chunk, vars, options.liveVars);
   if (!interpolated) return;
   if (active.background) {
    // In Balatro loc_parse_string, {X:mult,C:white} X#1# {} wraps badge text with spaces
    // outside the pill and tightly trimmed text inside the pill.
    const leading = /^\s+/.exec(interpolated)?.[0] ?? '';
    const trailing = /\s+$/.exec(interpolated)?.[0] ?? '';
    const inner = interpolated.trim();
    if (leading) segments.push({text: ' '});
    if (inner) {
     segments.push({
      text: inner,
      background: active.background,
      color: active.color ?? 'white',
      ...(active.scale !== undefined ? {scale: active.scale} : {}),
      ...(active.effect ? {effect: active.effect} : {}),
      ...(active.ref ? {ref: active.ref} : {}),
     });
    }
    if (trailing && inner) segments.push({text: ' '});
    return;
   }
   segments.push({
    text: interpolated,
    ...(active.color ? {color: active.color} : {}),
    ...(active.scale !== undefined ? {scale: active.scale} : {}),
    ...(active.effect ? {effect: active.effect} : {}),
    ...(active.ref ? {ref: active.ref} : {}),
   });
  };

  while (cursor < rawLine.length) {
   const open = rawLine.indexOf('{', cursor);
   if (open < 0) {
    pushText(rawLine.slice(cursor), control);
    break;
   }
   const close = rawLine.indexOf('}', open + 1);
   if (close < 0) {
    pushText(rawLine.slice(cursor), control);
    break;
   }
   if (open > cursor) {
    pushText(rawLine.slice(cursor, open), control);
   }
   control = parseControlBlock(rawLine.slice(open + 1, close), options.varColors);
   cursor = close + 1;
  }

  parsedLines.push({segments});
 }

 // Trim leading/trailing empty lines produced after filtering
 while (parsedLines.length > 0 && parsedLines[0]!.segments.length === 0) parsedLines.shift();
 while (parsedLines.length > 0 && parsedLines[parsedLines.length - 1]!.segments.length === 0) parsedLines.pop();
 return parsedLines;
}

/** Return clean plain text (without markup braces) for ARIA labels, titles, and search. */
export function balatroPlainText(
 template: string | readonly string[],
 vars?: readonly unknown[],
 options: BalatroTextOptions = {},
): string {
 return parseBalatroLines(template, vars, options)
  .map(line => line.segments.map(seg => seg.text).join(''))
  .filter(Boolean)
  .join(' ')
  .replace(/\s+/g, ' ')
  .trim();
}

/** Render Balatro localization markup into safe DOM nodes (never innerHTML). */
export function renderBalatroText(
 template: string | readonly string[],
 vars?: readonly unknown[],
 options: BalatroTextOptions = {},
): DocumentFragment {
 const fragment = document.createDocumentFragment();
 const lines = parseBalatroLines(template, vars, options);

 for (let i = 0; i < lines.length; i++) {
  const line = lines[i]!;
  if (i > 0) {
   if (options.inline) {
    if (line.segments.length > 0) fragment.append(document.createTextNode(' '));
   } else if (line.segments.length === 0) {
    const spacer = document.createElement('span');
    spacer.className = 'balatro-rt-gap';
    spacer.setAttribute('aria-hidden', 'true');
    fragment.append(spacer);
    continue;
   } else {
    fragment.append(document.createElement('br'));
   }
  }
  for (const segment of line.segments) {
   const isStyled = Boolean(segment.color || segment.background || segment.scale !== undefined || segment.effect);
   if (!isStyled) {
    fragment.append(document.createTextNode(segment.text));
    continue;
   }
   const span = document.createElement('span');
   const classes = ['balatro-rt'];
   if (segment.background) classes.push('balatro-rt-badge');
   if (segment.effect === '1') classes.push('balatro-rt-fx-float');
   else if (segment.effect === '2') classes.push('balatro-rt-fx-bump');
   span.className = classes.join(' ');
   if (segment.color) span.dataset.balatroColor = segment.color;
   if (segment.background) span.dataset.balatroBg = segment.background;
   if (segment.ref) span.dataset.balatroRef = segment.ref;
   if (segment.scale !== undefined && Math.abs(segment.scale - 1) > 0.01) {
    span.style.fontSize = `${segment.scale}em`;
   }
   span.textContent = segment.text;
   fragment.append(span);
  }
 }
 return fragment;
}

/** Replace target element's children with rendered Balatro rich text. */
export function setBalatroText(
 target: HTMLElement,
 template: string | readonly string[],
 vars?: readonly unknown[],
 options: BalatroTextOptions = {},
): void {
 if (options.surface) target.dataset.balatroSurface = options.surface;
 target.replaceChildren(renderBalatroText(template, vars, options));
}

/** Resolve and render a cataloged non-Joker entity (Tarot, Planet, Spectral, Voucher, Pack, Tag, Blind, Enhancement, Edition, Seal, Deck). */
export function balatroEntityTemplate(id: string): {
 readonly template: readonly string[];
 readonly vars?: readonly (string | number)[];
 readonly varColors?: readonly string[];
} | undefined {
 return BALATRO_DESCRIPTIONS[id];
}

export function renderBalatroEntity(
 id: string,
 fallbackPlainText = '',
 options: BalatroTextOptions = {},
): DocumentFragment {
 const entry = getLocale() === 'en' ? undefined : BALATRO_DESCRIPTIONS[id];
 if (!entry) {
  const fragment = document.createDocumentFragment();
  if (fallbackPlainText) fragment.append(document.createTextNode(fallbackPlainText));
  return fragment;
 }
 const merged: BalatroTextOptions = {
  ...options,
  ...(options.varColors ? {varColors: options.varColors} : entry.varColors ? {varColors: entry.varColors} : {}),
 };
 return renderBalatroText(entry.template, entry.vars, merged);
}

export function setBalatroEntityText(
 target: HTMLElement,
 id: string,
 fallbackPlainText = '',
 options: BalatroTextOptions = {},
): void {
 if (options.surface) target.dataset.balatroSurface = options.surface;
 target.replaceChildren(renderBalatroEntity(id, fallbackPlainText, options));
}

/** Render a Joker's official es_419/en-us localization template with authentic Balatro colors. */
export function renderJokerBalatroText(
 joker: JokerReference,
 lang: 'es' | 'en' = 'es',
 options: BalatroTextOptions = {},
): DocumentFragment {
 const loc = joker.localization[lang];
 if (loc.template?.length && balatroPlainText(loc.template, loc.variables, options).length > 0) {
  return renderBalatroText(loc.template, loc.variables, options);
 }
 if (lang === 'es' && BALATRO_DESCRIPTIONS[joker.id]) {
  return renderBalatroEntity(joker.id, loc.description, options);
 }
 const fragment = document.createDocumentFragment();
 fragment.append(document.createTextNode(loc.description));
 return fragment;
}

export function setJokerBalatroText(
 target: HTMLElement,
 joker: JokerReference,
 lang: 'es' | 'en' = 'es',
 options: BalatroTextOptions = {},
): void {
 if (options.surface) target.dataset.balatroSurface = options.surface;
 target.replaceChildren(renderJokerBalatroText(joker, lang, options));
}

/** Format an observed counter value using Balatro's native markup syntax. */
export function formatObservedCounterMarkup(key: string, specLabel: string, value: number): string {
 const en = getLocale() === 'en';
 const cur = en ? 'Currently' : 'Actual';
 if (key === 'x100') {
  const formatted = (value / 100).toLocaleString(en ? 'en-US' : 'es');
  return `{C:inactive}(${cur} {X:mult,C:white} X${formatted} {C:inactive} ${en ? 'Mult' : 'multi'}){}`;
 }
 if (key === 'mult' || key === 'greenMult') {
  return `{C:inactive}(${cur} {C:mult}+${value}{} {C:inactive}${en ? 'Mult' : 'multi'}){}`;
 }
 if (key === 'chips') {
  return `{C:inactive}(${cur} {C:chips}+${value}{} {C:inactive}${en ? 'Chips' : 'fichas'}){}`;
 }
 if (key === 'money' || key === 'dollars' || key === 'sellValue') {
  return `{C:inactive}(${cur} {C:money}$${value}{}{C:inactive}){}`;
 }
 return `{C:inactive}(${specLabel}: {C:attention}${value}{}{C:inactive}){}`;
}
