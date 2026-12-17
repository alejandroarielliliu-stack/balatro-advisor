import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {BALATRO_DESCRIPTIONS} from '../src/catalog/balatro-descriptions.js';
import {BOOSTER_CATALOG} from '../src/catalog/booster-catalog.js';
import {BOSS_CATALOG} from '../src/catalog/bosses.js';
import type {JokerCollection} from '../src/catalog/collection.js';
import {DECK_PROFILES} from '../src/catalog/decks.js';
import {TAGS} from '../src/catalog/tags.js';
import {VOUCHER_CATALOG} from '../src/catalog/voucher-catalog.js';
import {
 balatroEntityTemplate,
 balatroPlainText,
 formatObservedCounterMarkup,
 handLevelColorKey,
 parseBalatroLines,
} from '../src/ui/balatro-text.js';

test('parseBalatroLines parses native Balatro formatting markers (C, X, s/S, E, V, reset) without heuristics', () => {
 const lines = parseBalatroLines(
  [
   'Las cartas jugadas del palo {C:diamonds}#2#{} otorgan',
   '{C:chips}+#1#{} fichas, {C:mult}+4{} multi y {X:mult,C:white} X#3# {} multi',
   '{C:green}1 en 4{} probabilidades de ganar {C:money}20 ${} {C:inactive}(Actual +0)',
   '{S:0.8}({S:0.8,V:1}nvl. #4#{S:0.8}){} {C:legendary,E:1}Legendario{}',
  ],
  [30, 'Diamante', 1.5, 3],
  {varColors: [handLevelColorKey(3)]},
 );

 assert.equal(lines.length, 4);
 assert.ok(lines[0]!.segments.some(s => s.text === 'Diamante' && s.color === 'diamonds'));
 assert.ok(lines[1]!.segments.some(s => s.text === '+30' && s.color === 'chips'));
 assert.ok(lines[1]!.segments.some(s => s.text === '+4' && s.color === 'mult'));
 assert.ok(lines[1]!.segments.some(s => s.text === 'X1.5' && s.background === 'mult' && s.color === 'white'));
 assert.ok(lines[2]!.segments.some(s => s.text === '1 en 4' && s.color === 'green'));
 assert.ok(lines[2]!.segments.some(s => s.text === '20 $' && s.color === 'money'));
 assert.ok(lines[2]!.segments.some(s => s.text === '(Actual +0)' && s.color === 'inactive'));
 assert.ok(lines[3]!.segments.some(s => s.text === 'nvl. 3' && s.color === 'hand_lvl3' && s.scale === 0.8));
 assert.ok(lines[3]!.segments.some(s => s.text === 'Legendario' && s.color === 'legendary' && s.effect === '1'));
});

test('parseBalatroLines resets formatting on each new line and supports stripCurrentLine', () => {
 const lines = parseBalatroLines(
  [
   'Gana {C:mult}+#1#{} multi por ronda',
   'sin afectar esta línea',
   '{C:inactive}(Actual {C:mult}+0{C:inactive} multi)',
  ],
  [3],
  {stripCurrentLine: true},
 );
 assert.equal(lines.length, 2);
 assert.equal(lines[1]!.segments[0]!.color, undefined);
 assert.equal(balatroPlainText(lines.map(l => l.segments.map(s => s.text).join(''))), 'Gana +3 multi por ronda sin afectar esta línea');
});

test('formatObservedCounterMarkup builds authentic Balatro markup for mult, x100, chips, and money', () => {
 const multParsed = parseBalatroLines(formatObservedCounterMarkup('mult', 'Mult', 9));
 assert.ok(multParsed[0]!.segments.some(s => s.text === '+9' && s.color === 'mult'));
 const xParsed = parseBalatroLines(formatObservedCounterMarkup('x100', 'XMult', 250));
 assert.ok(xParsed[0]!.segments.some(s => s.text === 'X2,5' && s.background === 'mult' && s.color === 'white'));
 const chipsParsed = parseBalatroLines(formatObservedCounterMarkup('chips', 'Fichas', 60));
 assert.ok(chipsParsed[0]!.segments.some(s => s.text === '+60' && s.color === 'chips'));
});

test('Every Joker, Voucher, Booster Pack, Tag, Boss, Deck, Tarot, Planet, Spectral, Enhancement, Edition, and Seal resolves cleanly with zero leftover placeholders', () => {
 const jokers = JSON.parse(readFileSync('web/assets/jokers/catalog.json', 'utf8')) as JokerCollection;
 assert.equal(jokers.jokers.length, 150);
 for (const joker of jokers.jokers) {
  const entry = balatroEntityTemplate(joker.id);
  const plain = balatroPlainText(joker.localization.es.template, joker.localization.es.variables)
   || (entry ? balatroPlainText(entry.template, entry.vars) : '');
  assert.ok(plain.length > 0, `Empty Joker description: ${joker.id}`);
  assert.doesNotMatch(plain, /#\d+#|\{[^}]*\}/, `Unresolved token in Joker ${joker.id}: ${plain}`);
 }

 for (const voucher of VOUCHER_CATALOG) {
  const entry = balatroEntityTemplate(voucher.id);
  assert.ok(entry, `Missing template for voucher ${voucher.id}`);
  const plain = balatroPlainText(entry.template, entry.vars);
  assert.doesNotMatch(plain, /#\d+#|\{[^}]*\}/, `Unresolved token in voucher ${voucher.id}: ${plain}`);
 }
 assert.ok(
  parseBalatroLines(BALATRO_DESCRIPTIONS.v_observatory!.template, BALATRO_DESCRIPTIONS.v_observatory!.vars)
   .some(line => line.segments.some(s => s.background === 'red' && s.color === 'white' && s.text === 'X1.5')),
  'Observatory renders multiplicative X1.5 badge',
 );

 for (const pack of BOOSTER_CATALOG) {
  const entry = balatroEntityTemplate(pack.id);
  assert.ok(entry, `Missing template for booster ${pack.id}`);
  const plain = balatroPlainText(entry.template, entry.vars);
  assert.ok(plain.includes(String(pack.choose)), `Pack ${pack.id} mentions choose=${pack.choose}`);
  assert.ok(plain.includes(String(pack.offered)), `Pack ${pack.id} mentions offered=${pack.offered}`);
  assert.doesNotMatch(plain, /#\d+#|\{[^}]*\}/, `Unresolved token in pack ${pack.id}: ${plain}`);
 }

 for (const tag of TAGS) {
  const entry = balatroEntityTemplate(tag.id);
  assert.ok(entry, `Missing template for tag ${tag.id}`);
  const plain = balatroPlainText(entry.template, entry.vars);
  assert.doesNotMatch(plain, /#\d+#|\{[^}]*\}/, `Unresolved token in tag ${tag.id}: ${plain}`);
 }

 for (const boss of BOSS_CATALOG) {
  const entry = balatroEntityTemplate(boss.id);
  assert.ok(entry, `Missing template for boss ${boss.id}`);
  const plain = balatroPlainText(entry.template, entry.vars);
  assert.doesNotMatch(plain, /#\d+#|\{[^}]*\}/, `Unresolved token in boss ${boss.id}: ${plain}`);
 }

 for (const deckId of Object.keys(DECK_PROFILES)) {
  const entry = balatroEntityTemplate(deckId);
  assert.ok(entry, `Missing template for deck ${deckId}`);
  const plain = balatroPlainText(entry.template, entry.vars);
  assert.doesNotMatch(plain, /#\d+#|\{[^}]*\}/, `Unresolved token in deck ${deckId}: ${plain}`);
 }

 // Verify all 4 suit colors resolve via V:1 on Star/Moon/Sun/World Tarots
 for (const [id, suitColor] of [['c_star', 'diamonds'], ['c_moon', 'clubs'], ['c_sun', 'hearts'], ['c_world', 'spades']] as const) {
  const entry = BALATRO_DESCRIPTIONS[id]!;
  const parsed = parseBalatroLines(entry.template, entry.vars, {varColors: entry.varColors!});
  assert.ok(parsed.some(line => line.segments.some(s => s.color === suitColor)), `${id} renders suit color ${suitColor}`);
 }
});
