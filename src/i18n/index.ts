import {en} from './en.js';
import {es} from './es.js';
import type {MessageKey} from './es.js';

export type Locale = 'es' | 'en';
export type {MessageKey};

export const SUPPORTED_LOCALES: readonly Locale[] = ['es', 'en'];
export const DEFAULT_LOCALE: Locale = 'es';
export const LOCALE_STORAGE_KEY = 'balatro-advisor.locale.v1';
export const LOCALE_CHANGE_EVENT = 'balatro-locale-change';
export const LOCALE_LABELS: Readonly<Record<Locale, string>> = {
 es: 'Español',
 en: 'English',
};

const CATALOGS: Readonly<Record<Locale, Readonly<Record<MessageKey, string>>>> = {es, en};

export function parseLocale(raw: unknown): Locale | null {
 if (typeof raw !== 'string') return null;
 const norm = raw.trim().toLowerCase();
 if (norm === 'es' || norm.startsWith('es-') || norm.startsWith('es_')) return 'es';
 if (norm === 'en' || norm.startsWith('en-') || norm.startsWith('en_')) return 'en';
 return null;
}

/** Read-only resolution of the initial locale. Defaults to 'es' so existing
 * Spanish flows and tests never switch unexpectedly on cold boot. */
function resolveInitialLocale(): Locale {
 try {
  if (typeof location === 'object' && location && typeof location.search === 'string' && location.search) {
   const fromQuery = parseLocale(new URLSearchParams(location.search).get('lang'));
   if (fromQuery) return fromQuery;
  }
 } catch {/* Non-browser environment */}
 try {
  if (typeof localStorage === 'object' && localStorage) {
   const fromStorage = parseLocale(localStorage.getItem(LOCALE_STORAGE_KEY));
   if (fromStorage) return fromStorage;
  }
 } catch {/* Storage unavailable */}
 return DEFAULT_LOCALE;
}

let currentLocale: Locale = resolveInitialLocale();
const listeners = new Set<(locale: Locale) => void>();

export function getLocale(): Locale {
 return currentLocale;
}

export function onLocaleChange(listener: (locale: Locale) => void): () => void {
 listeners.add(listener);
 return () => { listeners.delete(listener); };
}

function syncDocumentLang(locale: Locale): void {
 try {
  if (typeof document === 'object' && document?.documentElement) {
   document.documentElement.lang = locale;
  }
 } catch {/* Non-DOM environment */}
}

function notify(locale: Locale): void {
 syncDocumentLang(locale);
 applyDomTranslations();
 for (const listener of [...listeners]) listener(locale);
 try {
  if (typeof document === 'object' && document && typeof CustomEvent === 'function') {
   document.dispatchEvent(new CustomEvent(LOCALE_CHANGE_EVENT, {detail: {locale}}));
  }
 } catch {/* Non-DOM environment */}
}

/** Updates active locale. Only writes localStorage when persist !== false (explicit user choice). */
export function setLocale(next: Locale, opts?: {persist?: boolean}): string | null {
 const resolved = parseLocale(next) ?? DEFAULT_LOCALE;
 let storageError: string | null = null;
 if (opts?.persist !== false) {
  try {
   if (typeof localStorage === 'object' && localStorage) {
    localStorage.setItem(LOCALE_STORAGE_KEY, resolved);
   }
  } catch {
   storageError = CATALOGS[resolved]['settings.storageError'];
  }
 }
 if (currentLocale !== resolved) {
  currentLocale = resolved;
  notify(resolved);
 } else {
  syncDocumentLang(resolved);
 }
 return storageError;
}

export function t(key: MessageKey, params?: Readonly<Record<string, string | number>>, locale: Locale = currentLocale): string {
 let text = CATALOGS[locale][key] ?? CATALOGS.es[key] ?? key;
 if (params) {
  for (const [k, v] of Object.entries(params)) {
   text = text.replaceAll(`{${k}}`, String(v));
  }
 }
 return text;
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions, locale: Locale = currentLocale): string {
 const tag = locale === 'en' ? 'en-US' : 'es';
 return new Intl.NumberFormat(tag, options).format(value);
}

/** Synchronize static DOM elements annotated with data-i18n* attributes. */
export function applyDomTranslations(root?: ParentNode): void {
 if (typeof document !== 'object' || !document) return;
 const scope = root ?? document;
 syncDocumentLang(currentLocale);
 for (const node of scope.querySelectorAll<HTMLElement>('[data-i18n]')) {
  const key = node.dataset.i18n as MessageKey | undefined;
  if (key && Object.hasOwn(CATALOGS.es, key)) node.textContent = t(key);
 }
 for (const node of scope.querySelectorAll<HTMLElement>('[data-i18n-aria-label]')) {
  const key = node.dataset.i18nAriaLabel as MessageKey | undefined;
  if (key && Object.hasOwn(CATALOGS.es, key)) node.setAttribute('aria-label', t(key));
 }
 for (const node of scope.querySelectorAll<HTMLElement>('[data-i18n-title]')) {
  const key = node.dataset.i18nTitle as MessageKey | undefined;
  if (key && Object.hasOwn(CATALOGS.es, key)) node.title = t(key);
 }
 for (const node of scope.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-i18n-placeholder]')) {
  const key = node.dataset.i18nPlaceholder as MessageKey | undefined;
  if (key && Object.hasOwn(CATALOGS.es, key)) node.placeholder = t(key);
 }
 // Preserve static-site-builder local badge replacement while keeping it translated at runtime.
 for (const badge of scope.querySelectorAll<HTMLElement>('.local-badge')) {
  const icon = badge.querySelector('i');
  const label = t('nav.local');
  if (icon) badge.replaceChildren(icon, document.createTextNode(' ' + label));
  else badge.textContent = label;
 }
}

if (typeof window === 'object' && window && typeof window.addEventListener === 'function') {
 syncDocumentLang(currentLocale);
 window.addEventListener('storage', event => {
  if (event.key === LOCALE_STORAGE_KEY || event.key === null) {
   const next = parseLocale(event.newValue) ?? DEFAULT_LOCALE;
   if (next !== currentLocale) {
    currentLocale = next;
    notify(next);
   }
  }
 });
}
