import assert from 'node:assert/strict';
import test from 'node:test';
import {es} from '../src/i18n/es.js';
import {en} from '../src/i18n/en.js';
import {DEFAULT_LOCALE,formatNumber,getLocale,parseLocale,setLocale,t} from '../src/i18n/index.js';
import {
 blindKindDisplayName,
 boosterDisplayName,
 bossDisplayDescription,
 bossDisplayName,
 consumableDisplayName,
 deckDisplayEffect,
 deckDisplayName,
 editionDisplayName,
 enhancementDisplayName,
 handDisplayName,
 rarityDisplayName,
 sealDisplayName,
 stakeDisplayName,
 stickerDisplayName,
 suitDisplayName,
 tagDisplayName,
 voucherDisplayDescription,
 voucherDisplayName,
} from '../src/i18n/entities.js';
import {translateAdvisorText} from '../src/i18n/advisor-translate.js';

function placeholders(text: string): string[] {
 return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]!).sort();
}

test('i18n catalogs have exact key parity, non-empty strings, and matching placeholders', () => {
 const esKeys = Object.keys(es).sort();
 const enKeys = Object.keys(en).sort();
 assert.deepEqual(enKeys, esKeys, 'es and en catalogs must contain the exact same keys');
 for (const key of esKeys as Array<keyof typeof es>) {
  const esVal = es[key];
  const enVal = en[key];
  if (key !== 'screen.blind.kicker') {
   assert.ok(esVal.length > 0, `es[${key}] must not be empty`);
   assert.ok(enVal.length > 0, `en[${key}] must not be empty`);
  }
  assert.deepEqual(placeholders(enVal), placeholders(esVal), `Placeholder mismatch for ${key}`);
 }
});

test('i18n defaults to Spanish, switches cleanly, formats numbers, and parses locales', () => {
 assert.equal(DEFAULT_LOCALE, 'es');
 assert.equal(parseLocale('en-US'), 'en');
 assert.equal(parseLocale('es_419'), 'es');
 assert.equal(parseLocale('fr'), null);

 setLocale('es', {persist: false});
 assert.equal(getLocale(), 'es');
 assert.equal(t('menu.play'), 'JUGAR');
 assert.equal(t('advisor.buyTitle', {name: 'Joker'}), 'Compra Joker');
 assert.equal(formatNumber(12000), '12.000');

 setLocale('en', {persist: false});
 assert.equal(getLocale(), 'en');
 assert.equal(t('menu.play'), 'PLAY');
 assert.equal(t('advisor.buyTitle', {name: 'Joker'}), 'Buy Joker');
 assert.equal(formatNumber(12000), '12,000');

 setLocale('es', {persist: false});
});

test('entity localization resolves English and Spanish names accurately', () => {
 assert.equal(deckDisplayName('blue', 'en'), 'Blue Deck');
 assert.equal(deckDisplayName('blue', 'es'), 'Baraja azul');
 assert.match(deckDisplayEffect('red', 'en'), /discard/i);
 assert.equal(stakeDisplayName('white', 'en'), 'White');
 assert.equal(stakeDisplayName('white', 'es'), 'Blanca');
 assert.equal(bossDisplayName('the_hook', 'en'), 'The Hook');
 assert.equal(bossDisplayName('the_hook', 'es'), 'El garfio');
 assert.match(bossDisplayDescription('the_wall', 'en'), /4×/);
 assert.equal(tagDisplayName('tag_economy', 'en'), 'Economy Tag');
 assert.equal(tagDisplayName('tag_economy', 'es'), 'Etiqueta de economía');
 assert.equal(voucherDisplayName('v_overstock_norm', 'en'), 'Overstock');
 assert.equal(voucherDisplayDescription('v_overstock_norm', 'en'), '+1 card slot available in shop');
 assert.equal(boosterDisplayName('arcana', 'mega', 'en'), 'Mega Arcana Pack');
 assert.equal(consumableDisplayName('c_fool', 'en'), 'The Fool');
 assert.equal(consumableDisplayName('c_fool', 'es'), 'El Loco');
 assert.equal(handDisplayName('straight_flush', 'en'), 'Straight Flush');
 assert.equal(suitDisplayName('S', 'en'), 'Spades');
 assert.equal(rarityDisplayName(3, 'en'), 'Rare');
 assert.equal(editionDisplayName('foil', 'en'), 'Foil');
 assert.equal(enhancementDisplayName('steel', 'en'), 'Steel');
 assert.equal(sealDisplayName('gold', 'en'), 'Gold');
 assert.equal(stickerDisplayName('rental', 'en'), 'Rental');
 assert.equal(blindKindDisplayName('boss', 'en'), 'Boss Blind');
});

test('advisor translator leaves Spanish untouched and translates common English strings', () => {
 const rawEs = 'La próxima ciega se supera en 28 de 32 pruebas.';
 assert.equal(translateAdvisorText(rawEs, 'es'), rawEs);
 assert.equal(translateAdvisorText(rawEs, 'en'), 'The next blind is cleared in 28 of 32 trials.');
 assert.equal(translateAdvisorText('Economía te da $12 más y puedes seguir sin esta tienda.', 'en'), 'Economy Tag gives $12 more and you can skip this shop.');
 assert.equal(translateAdvisorText('Alquiler (2 comodines)', 'en'), 'Rental (2 Jokers)');
 assert.equal(translateAdvisorText('Falta la recompensa base de la ciega.', 'en'), 'Missing base blind reward.');

 const planEs = 'Vende Riff-Raff → Compra abstract_joker';
 assert.equal(translateAdvisorText(planEs, 'es'), planEs);
 assert.equal(translateAdvisorText(planEs, 'en'), 'Sell Riff-Raff → Buy Abstract Joker');

 const reasonEs = 'Crecimiento: reemplaza una pieza débil o en desgaste; refuerza el margen frente al jefe; mejora la puntuación proyectada para la ciega.';
 assert.equal(translateAdvisorText(reasonEs, 'es'), reasonEs);
 assert.equal(
  translateAdvisorText(reasonEs, 'en'),
  'Growth: replaces a weak or decaying slot; strengthens margin against the boss; improves projected score for the blind.',
 );
 assert.equal(
  translateAdvisorText('Tu puntuación alcanza para el jefe. Si lo vences, cobras $25.', 'en'),
  'Your score clears the boss. Beat it to cash out $25.',
 );
});
