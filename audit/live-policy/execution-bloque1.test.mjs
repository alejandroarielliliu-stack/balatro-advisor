import test from 'node:test';
import assert from 'node:assert/strict';
import { createNewRun } from '../../dist/src/run/start.js';
import { applyPackAction } from '../../dist/src/rules/pack-shop.js';
import { levelUp } from '../../dist/src/rules/random-jokers.js';
import { comparePackChoices } from '../../dist/src/advisor/pack-choices.js';
import { classifyHandIntent, classifyVisibleHandIntent } from '../../dist/src/advisor/hand-intent.js';
import { applyJokerOrderToVisible, planJokerOrder, planPreBlindJokerOrder } from './joker_order.mjs';
import { buildHandsForRedCard, pickDeterministicPack } from './sweep.mjs';
import { planVerdantLeafSell } from './verdant_leaf.mjs';

test('Bloque 1 (joker_order): comodines +Mult on-scored/on-held siempre quedan a la izquierda de xMult on-scored/on-held (ej. [photograph, greedy_joker, smiley])', () => {
  const mkJ = (id, key, edition = 'BASE', effect = '', state = {}) => ({
    id, key, label: key, modifier: { edition }, value: { effect }, state, cost: { sell: 2 },
  });

  // 1. DV2AENSZ regression: [photograph, greedy_joker, smiley] -> [greedy_joker, smiley, photograph], idempotent afterwards.
  const visEnsz = {
    state: 'SELECTING_HAND', money: 20, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(1, 'j_photograph', 'BASE', 'First played face card gives X2 Mult when scored'),
        mkJ(2, 'j_greedy_joker', 'BASE', 'Played cards with Diamond suit give +3 Mult when scored'),
        mkJ(3, 'j_smiley', 'BASE', 'Played face cards give +5 Mult when scored'),
      ],
    },
  };
  const rEnsz = planJokerOrder(visEnsz, { protectDagger: false });
  assert.ok(rEnsz, 'Debe reordenar [photograph, greedy_joker, smiley].');
  assert.deepEqual(rEnsz.params.jokers, [1, 2, 0]);
  const orderedEnsz = applyJokerOrderToVisible(visEnsz, rEnsz.params.jokers);
  assert.deepEqual(orderedEnsz.jokers.cards.map(j => j.key), ['j_greedy_joker', 'j_smiley', 'j_photograph']);
  assert.equal(planJokerOrder(orderedEnsz, { protectDagger: false }), null, 'Reordenar dos veces debe ser nulo (sin bucle RPC).');

  // 2. Full on-scored matrix: all on-scored +Mult (incl. both gluttonous/gluttenous spellings) left of all on-scored xMult.
  const onScoredPlus = [
    'j_smiley', 'j_greedy_joker', 'j_lusty_joker', 'j_wrathful_joker', 'j_gluttenous_joker', 'j_gluttonous_joker',
    'j_even_steven', 'j_scholar', 'j_fibonacci', 'j_walkie_talkie', 'j_onyx_agate',
  ];
  const onScoredX = ['j_photograph', 'j_triboulet', 'j_ancient', 'j_bloodstone', 'j_idol'];
  for (const xKey of onScoredX) {
    for (const pKey of onScoredPlus) {
      const vis = {
        state: 'SELECTING_HAND', money: 15, round: { hands_left: 4, discards_left: 3 },
        jokers: { limit: 5, cards: [mkJ(10, xKey), mkJ(11, pKey)] },
      };
      const plan = planJokerOrder(vis, { protectDagger: false });
      assert.ok(plan, `${pKey} debe moverse a la izquierda de ${xKey}`);
      const keys = applyJokerOrderToVisible(vis, plan.params.jokers).jokers.cards.map(j => j.key);
      assert.deepEqual(keys, [pKey, xKey]);
    }
  }

  // 3. On-held phase: shoot_the_moon and raised_fist strictly left of baron.
  const visHeld = {
    state: 'SELECTING_HAND', money: 15, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [mkJ(20, 'j_baron'), mkJ(21, 'j_shoot_the_moon'), mkJ(22, 'j_raised_fist')],
    },
  };
  const planHeld = planJokerOrder(visHeld, { protectDagger: false });
  assert.ok(planHeld);
  const heldKeys = applyJokerOrderToVisible(visHeld, planHeld.params.jokers).jokers.cards.map(j => j.key);
  assert.ok(heldKeys.indexOf('j_shoot_the_moon') < heldKeys.indexOf('j_baron'));
  assert.ok(heldKeys.indexOf('j_raised_fist') < heldKeys.indexOf('j_baron'));

  // 4. Blueprint + [photograph, smiley] -> [smiley, blueprint, photograph]; Baseball + [photograph, fibonacci, gros_michel] -> gros_michel < fibonacci < photograph.
  const visBp = {
    state: 'SELECTING_HAND', money: 15, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [mkJ(30, 'j_blueprint'), mkJ(31, 'j_photograph'), mkJ(32, 'j_smiley')],
    },
  };
  const planBp = planJokerOrder(visBp, { protectDagger: false });
  assert.ok(planBp);
  assert.deepEqual(applyJokerOrderToVisible(visBp, planBp.params.jokers).jokers.cards.map(j => j.key),
    ['j_smiley', 'j_blueprint', 'j_photograph']);

  const visBb = {
    state: 'SELECTING_HAND', money: 15, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [mkJ(40, 'j_photograph'), mkJ(41, 'j_fibonacci'), mkJ(42, 'j_gros_michel'), mkJ(43, 'j_baseball')],
    },
  };
  const planBb = planJokerOrder(visBb, { protectDagger: false });
  assert.ok(planBb);
  const bbKeys = applyJokerOrderToVisible(visBb, planBb.params.jokers).jokers.cards.map(j => j.key);
  assert.ok(bbKeys.indexOf('j_gros_michel') < bbKeys.indexOf('j_fibonacci'));
  assert.ok(bbKeys.indexOf('j_fibonacci') < bbKeys.indexOf('j_photograph'));

  // 5. Amber Acorn H1 & Ceremonial Dagger pre-blind safety remain intact.
  const visHidden = {
    state: 'SELECTING_HAND', money: 15, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [mkJ(50, 'j_photograph', 'BASE', '', { hidden: true }), mkJ(51, 'j_smiley')],
    },
  };
  assert.equal(planJokerOrder(visHidden, { protectDagger: false }), null);
  assert.equal(planPreBlindJokerOrder(visHidden), null);
});

test('Bloque 1 (pickDeterministicPack con Red Card): skipea sobres de relleno (+3 Mult), toma opciones superiores/on-build, soporta Mega 2-pick y no altera sin Red Card', () => {
  const buildHands = {
    'Two Pair': { level: 5, chips: 100, mult: 6, played: 24, played_this_round: 0 },
    Flush: { level: 3, chips: 65, mult: 8, played: 7, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 3, played_this_round: 0 },
    Pair: { level: 1, chips: 10, mult: 2, played: 2, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
  };
  const redCardJokers = {
    limit: 5,
    cards: [
      { id: 1, key: 'j_red_card', value: { effect: 'Currently +0 Mult' }, cost: { sell: 4 } },
      { id: 2, key: 'j_mystic_summit', value: { effect: '+15 Mult' }, cost: { sell: 4 } },
    ],
  };
  const noRedCardJokers = {
    limit: 5,
    cards: [{ id: 2, key: 'j_mystic_summit', value: { effect: '+15 Mult' }, cost: { sell: 4 } }],
  };

  // 1. Celestial Pack: off-build planets [Saturn, Mars] -> skip with Red Card, pick without Red Card.
  const celFiller = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 4, money: 20, hands: buildHands, jokers: redCardJokers,
    pack: { cards: [{ set: 'PLANET', key: 'c_saturn' }, { set: 'PLANET', key: 'c_mars' }] },
  };
  assert.deepEqual(pickDeterministicPack(celFiller).params, { skip: true });
  assert.deepEqual(pickDeterministicPack({ ...celFiller, jokers: noRedCardJokers }).params, { card: 0 });

  // On-build primary (Two Pair -> c_uranus) and secondary (Flush -> c_jupiter) -> never skipped!
  const celPrimary = {
    ...celFiller,
    pack: { cards: [{ set: 'PLANET', key: 'c_saturn' }, { set: 'PLANET', key: 'c_uranus' }] },
  };
  assert.deepEqual(pickDeterministicPack(celPrimary).params, { card: 1 });
  const celSecondary = {
    ...celFiller,
    pack: { cards: [{ set: 'PLANET', key: 'c_mars' }, { set: 'PLANET', key: 'c_jupiter' }] },
  };
  assert.deepEqual(pickDeterministicPack(celSecondary).params, { card: 1 });

  // Mega Celestial (2 picks): Pick 1 takes c_uranus; Pick 2 on remaining off-build [c_saturn, c_mars, c_neptune] skips cleanly ({ skip: true }).
  const megaCelPick1 = pickDeterministicPack({
    ...celFiller,
    pack: {
      highlighted_limit: 1,
      cards: [
        { set: 'PLANET', key: 'c_saturn' },
        { set: 'PLANET', key: 'c_uranus' },
        { set: 'PLANET', key: 'c_mars' },
        { set: 'PLANET', key: 'c_neptune' },
      ],
    },
  });
  assert.deepEqual(megaCelPick1.params, { card: 1 });
  const megaCelPick2 = pickDeterministicPack({
    ...celFiller,
    pack: {
      highlighted_limit: 1,
      cards: [
        { set: 'PLANET', key: 'c_saturn' },
        { set: 'PLANET', key: 'c_mars' },
        { set: 'PLANET', key: 'c_neptune' },
      ],
    },
  });
  assert.deepEqual(megaCelPick2.params, { skip: true });

  // 2. Standard Pack: skips Gold Seal (55) / Purple Seal (80) without Hologram, takes Blue Seal (100) or with Hologram.
  const stdGold = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 4, jokers: redCardJokers,
    pack: { cards: [{ set: 'DEFAULT', modifier: { seal: 'GOLD' } }, { set: 'ENHANCED', modifier: { enhancement: 'GLASS' } }] },
  };
  assert.deepEqual(pickDeterministicPack(stdGold).params, { skip: true });
  assert.deepEqual(pickDeterministicPack({ ...stdGold, jokers: noRedCardJokers }).params, { card: 0 });
  assert.deepEqual(pickDeterministicPack({
    ...stdGold,
    jokers: { limit: 5, cards: [...redCardJokers.cards, { id: 3, key: 'j_hologram' }] },
  }).params, { card: 0 });
  assert.deepEqual(pickDeterministicPack({
    ...stdGold,
    pack: { cards: [{ set: 'DEFAULT', modifier: { seal: 'GOLD' } }, { set: 'DEFAULT', modifier: { seal: 'BLUE' } }] },
  }).params, { card: 1 });

  // 3. Arcana / Spectral Pack: skips filler (Magician/Lovers/Justice), takes Hermit/Temperance/Death/Hanged Man/Immolate/Soul.
  const hand = {
    cards: [
      { id: 10, value: { rank: '2', suit: 'C' }, modifier: {} },
      { id: 11, value: { rank: '3', suit: 'D' }, modifier: {} },
      { id: 12, value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'STEEL' } },
    ],
  };
  const arcFiller = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 4, money: 20, jokers: redCardJokers, hand,
    pack: { cards: [{ set: 'TAROT', key: 'c_magician' }, { set: 'TAROT', key: 'c_lovers' }, { set: 'TAROT', key: 'c_justice' }] },
  };
  assert.deepEqual(pickDeterministicPack(arcFiller).params, { skip: true });
  assert.equal(pickDeterministicPack({ ...arcFiller, jokers: noRedCardJokers }).params.card, 2);

  assert.deepEqual(pickDeterministicPack({ ...arcFiller, pack: { cards: [{ set: 'TAROT', key: 'c_hermit' }] } }).params, { card: 0 });
  assert.deepEqual(pickDeterministicPack({ ...arcFiller, pack: { cards: [{ set: 'TAROT', key: 'c_temperance' }] } }).params, { card: 0 });
  assert.deepEqual(pickDeterministicPack({ ...arcFiller, pack: { cards: [{ set: 'SPECTRAL', key: 'c_immolate' }] } }).params, { card: 0 });
  assert.deepEqual(pickDeterministicPack({ ...arcFiller, pack: { cards: [{ set: 'SPECTRAL', key: 'c_soul' }] } }).params, { card: 0 });
  assert.deepEqual(pickDeterministicPack({ ...arcFiller, pack: { cards: [{ set: 'TAROT', key: 'c_hanged_man' }] } }).params, { card: 0, targets: [0, 1] });
  const deathPick = pickDeterministicPack({ ...arcFiller, pack: { cards: [{ set: 'TAROT', key: 'c_death' }] } });
  assert.deepEqual(deathPick.params, { card: 0, targets: [0, 2] });

  // 4. Buffoon Pack: skips filler [j_devious, j_faceless] (DV2AHBBH), takes Cavendish / top xMult, preserves non-Red-Card behavior.
  const bufFiller = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 3, jokers: redCardJokers,
    pack: { cards: [{ set: 'JOKER', key: 'j_devious' }, { set: 'JOKER', key: 'j_faceless' }] },
  };
  assert.deepEqual(pickDeterministicPack(bufFiller).params, { skip: true });
  assert.deepEqual(pickDeterministicPack({ ...bufFiller, jokers: noRedCardJokers }).params, { card: 0 });

  const bufTop = {
    ...bufFiller,
    jokers: { limit: 5, cards: [...redCardJokers.cards, { id: 4, key: 'j_stencil' }] },
    pack: { cards: [{ set: 'JOKER', key: 'j_devious' }, { set: 'JOKER', key: 'j_cavendish' }] },
  };
  assert.deepEqual(pickDeterministicPack(bufTop).params, { card: 1 });
});

test('Verdant Leaf: prioriza vender j_luchador (idx 4) y conserva j_erosion con [j_baseball, j_erosion, j_bull, j_ramen, j_luchador]', () => {
  const baseHands = {
    'High Card': { level: 4, chips: 35, mult: 4, played: 26, played_this_round: 0 },
    Pair: { level: 2, chips: 25, mult: 3, played: 8, played_this_round: 0 },
    'Two Pair': { level: 1, chips: 20, mult: 2, played: 2, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 4, chips: 115, mult: 10, played: 1, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };
  const vis = {
    state: 'SELECTING_HAND', ante_num: 8, round_num: 23, won: false, money: 27, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 6, discards_left: 4, chips: 0, hands_played: 0, discards_used: 0 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'Verdant Leaf', score: 100000 } },
    hand: {
      highlighted_limit: 5,
      cards: [
        { id: 1, value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'MULT' }, state: { debuff: true } },
        { id: 2, value: { rank: 'K', suit: 'H' }, modifier: { enhancement: 'BONUS' }, state: { debuff: true } },
        { id: 3, value: { rank: 'Q', suit: 'D' }, modifier: { enhancement: 'STEEL' }, state: { debuff: true } },
        { id: 4, value: { rank: 'Q', suit: 'C' }, modifier: {}, state: { debuff: true } },
        { id: 5, value: { rank: '9', suit: 'S' }, modifier: {}, state: { debuff: true } },
        { id: 6, value: { rank: '7', suit: 'H' }, modifier: {}, state: { debuff: true } },
        { id: 7, value: { rank: '5', suit: 'D' }, modifier: {}, state: { debuff: true } },
        { id: 8, value: { rank: '3', suit: 'C' }, modifier: {}, state: { debuff: true } },
      ],
    },
    jokers: {
      limit: 5,
      cards: [
        { id: 10, key: 'j_baseball', label: 'Baseball Card', value: { effect: 'Uncommon Jokers each give X1.5 Mult' }, modifier: {}, state: {}, cost: { sell: 4 } },
        { id: 11, key: 'j_erosion', label: 'Erosion', value: { effect: '+4 Mult for each card below 52 (Currently +12 Mult)' }, modifier: {}, state: {}, cost: { sell: 3 } },
        { id: 12, key: 'j_bull', label: 'Bull', value: { effect: '+2 Chips for each $1 you have (Currently +54 Chips)' }, modifier: {}, state: {}, cost: { sell: 3 } },
        { id: 13, key: 'j_ramen', label: 'Ramen', value: { effect: 'X1.37 Mult, loses X0.01 Mult per card discarded' }, modifier: {}, state: {}, cost: { sell: 3 } },
        { id: 14, key: 'j_luchador', label: 'Luchador', value: { effect: 'Sell this card to disable the current Boss Blind' }, modifier: {}, state: {}, cost: { sell: 2 } },
      ],
    },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    hands: baseHands,
  };
  const plan = planVerdantLeafSell(vis);
  assert.ok(plan, 'Debe recomendar vender un comodín en Verdant Leaf.');
  assert.equal(plan.method, 'sell');
  assert.equal(plan.params.joker, 4, 'Debe vender j_luchador (idx 4) y conservar j_erosion (idx 1).');
  assert.equal(plan.diagnostics.soldKey, 'j_luchador');

  // General tiebreak without Luchador: pure econ/utility (j_golden) sells before active scoring (j_erosion).
  const visNoLuchador = structuredClone(vis);
  visNoLuchador.jokers.cards[4] = {
    id: 15, key: 'j_golden', label: 'Golden Joker', value: { effect: 'Earn $4 at end of round' }, modifier: {}, state: {}, cost: { sell: 3 },
  };
  visNoLuchador.jokers.cards[1].value.effect = '+4 Mult for each card below 52 (Currently +0 Mult)';
  const planEcon = planVerdantLeafSell(visNoLuchador);
  assert.ok(planEcon);
  assert.equal(planEcon.diagnostics.soldKey, 'j_golden', 'Sin Luchador, debe sacrificar utilidad/econ pura (j_golden) antes que j_erosion.');
});

test('Bloque 1 (PR B1.2 intención de mano compartida): corrige Neptune L5/0 sobre Mercury L1/9 y Uranus L3/5, preserva empates/abstención, Constellation, Red Card, Black Hole y recálculo Mega', () => {
  const known = value => ({ status: 'known', source: 'manual', value });
  const kjynHands = {
    'Straight Flush': { level: 5, chips: 260, mult: 24, played: 0, played_this_round: 0 },
    'Two Pair': { level: 3, chips: 60, mult: 4, played: 5, played_this_round: 0 },
    Pair: { level: 1, chips: 10, mult: 2, played: 9, played_this_round: 0 },
    'High Card': { level: 1, chips: 5, mult: 1, played: 1, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
  };

  // 1) Shared classifier timing (< 0.5 ms) and anti-level-loop rule (maxUses = 9 >= 4).
  const t0 = performance.now();
  const visIntent = classifyVisibleHandIntent({ hands: kjynHands });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 0.5, `Clasificación de intención debe ser < 0.5 ms (fue ${elapsed.toFixed(3)} ms)`);
  assert.equal(visIntent.antiLevelLoopActive, true);
  assert.equal(visIntent.primary, 'two_pair');
  assert.deepEqual(visIntent.backed.map(s => s.handId), ['two_pair', 'pair', 'high_card']);
  assert.ok(!visIntent.backed.some(s => s.handId === 'straight_flush'), 'Straight Flush L5/0 no puede ser candidata respaldada con maxUses >= 4.');
  assert.deepEqual([...buildHandsForRedCard({ hands: kjynHands })].sort(), ['Pair', 'Two Pair']);

  // 2) pickDeterministicPack: [Neptune L5/0, Mercury L1/9, Uranus L3/5] -> Pick 1 = Uranus; Mega Pick 2 = Mercury (NOT Neptune!).
  const kjynPack1 = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 6,
    money: 20,
    hands: kjynHands,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_mystic_summit' }] },
    pack: {
      cards: [
        { set: 'PLANET', key: 'c_neptune', label: 'Neptune' },
        { set: 'PLANET', key: 'c_mercury', label: 'Mercury' },
        { set: 'PLANET', key: 'c_uranus', label: 'Uranus' },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(kjynPack1).params, { card: 2 }, 'Pick 1 debe elegir Uranus (Two Pair L3/5) sobre Neptune (L5/0).');

  const kjynHandsAfterPick1 = {
    ...kjynHands,
    'Two Pair': { level: 4, chips: 80, mult: 5, played: 5, played_this_round: 0 },
  };
  const kjynMegaPick2 = {
    ...kjynPack1,
    hands: kjynHandsAfterPick1,
    pack: {
      cards: [
        { set: 'PLANET', key: 'c_neptune', label: 'Neptune' },
        { set: 'PLANET', key: 'c_mercury', label: 'Mercury' },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(kjynMegaPick2).params, { card: 1 }, 'Mega Pick 2 debe elegir Mercury (Pair L1/9) sobre Neptune (SF L5/0).');

  // 3) Synergies in pickDeterministicPack: Red Card skips [Neptune L5/0, Mars L1/0], Constellation overrides skip, Black Hole always wins.
  const offOnlyRedCard = {
    ...kjynPack1,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_red_card' }] },
    pack: {
      cards: [
        { set: 'PLANET', key: 'c_neptune', label: 'Neptune' },
        { set: 'PLANET', key: 'c_mars', label: 'Mars' },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(offOnlyRedCard).params, { skip: true }, 'Con Red Card sin Constellation, Neptune L5/0 es off-build y debe omitirse.');

  const withConstellation = {
    ...offOnlyRedCard,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_red_card' }, { id: 2, key: 'j_constellation' }] },
  };
  assert.equal(pickDeterministicPack(withConstellation).params.skip, undefined, 'Con Constellation debe tomar planeta en lugar de omitir.');

  const withBlackHole = {
    ...offOnlyRedCard,
    pack: {
      cards: [
        { set: 'PLANET', key: 'c_neptune', label: 'Neptune' },
        { set: 'SPECTRAL', key: 'c_black_hole', label: 'Black Hole' },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(withBlackHole).params, { card: 1 }, 'Black Hole visible siempre tiene prioridad.');

  // 4) Browser comparePackChoices parity on Mega Celestial pack with KJYN9SC3 stats + Mega recalculation + ties/abstention/Constellation/Red Card.
  const baseRun = createNewRun({ runId: 'b12-hand-intent', updatedAt: '2026-12-26T18:00:00Z', deckId: 'blue', profileConfirmed: true });
  assert.equal(baseRun.ok, true);
  const makeCelestialState = ({
    catalogId = 'celestial-mega',
    entries,
    handLevels = {},
    handCounts = {},
    jokers = [],
  }) => {
    const st = structuredClone(baseRun.value);
    st.phase = 'open_pack';
    st.phaseData = {
      packId: known('pack-cel'),
      returnTo: 'shop',
      context: {
        offerId: 'pack-cel',
        shopId: 'shop-6',
        catalogId,
        paid: catalogId.endsWith('mega') ? 8 : 4,
        remainingChoices: catalogId.endsWith('mega') ? 2 : 1,
        contents: known(entries),
        selectedEntryIds: [],
        shopOrigin: known({ ante: 6, kind: 'big' }),
      },
    };
    st.observed.money = known(20);
    st.observed.jokers = known(jokers);
    st.observed.shop = known({ shopId: 'shop-6', cardOffers: [], voucherOffers: [], packOffers: [], ignoredOtherOffers: [] });
    st.observed.nextBlind = known({ ante: 6, kind: 'boss', bossId: known('the_hook'), target: known(40000), reward: known(5) });
    for (const [h, lvl] of Object.entries(handLevels)) {
      for (let k = 1; k < lvl; k++) levelUp(st, h);
    }
    if (st.observed.jokerContext.status === 'known') {
      st.observed.jokerContext.value.handCounts = Object.fromEntries(
        Object.entries(handCounts).map(([h, n]) => [h, known(n)]),
      );
    }
    return st;
  };

  const megaState = makeCelestialState({
    entries: [
      { entryId: 'neptune', kind: 'planet', catalogId: 'c_neptune' },
      { entryId: 'mercury', kind: 'planet', catalogId: 'c_mercury' },
      { entryId: 'uranus', kind: 'planet', catalogId: 'c_uranus' },
      { entryId: 'mars', kind: 'planet', catalogId: 'c_mars' },
      { entryId: 'earth', kind: 'planet', catalogId: 'c_earth' },
    ],
    handLevels: { straight_flush: 5, two_pair: 3, pair: 1 },
    handCounts: { straight_flush: 0, two_pair: 5, pair: 9 },
  });
  assert.equal(classifyHandIntent(megaState).primary, 'two_pair');

  // Pick 1 without declared intent -> chooses Uranus (L3/5), ordering Uranus > Mercury > Neptune.
  const rPick1 = comparePackChoices(megaState);
  assert.equal(rPick1.ok, true);
  assert.equal(rPick1.value.recommendation.kind, 'conditional');
  assert.deepEqual(rPick1.value.recommendation.optionIds, ['entry:uranus']);
  assert.ok(rPick1.value.order.indexOf('entry:uranus') < rPick1.value.order.indexOf('entry:mercury'));
  assert.ok(rPick1.value.order.indexOf('entry:mercury') < rPick1.value.order.indexOf('entry:neptune'));

  // Priority 1: explicit declared intendedHand still overrides observed stats!
  const rDeclared = comparePackChoices(megaState, { intendedHand: 'straight_flush' });
  assert.equal(rDeclared.ok, true);
  assert.deepEqual(rDeclared.value.recommendation.optionIds, ['entry:neptune']);

  // Mega Pick 2: apply Uranus choice and recalculate -> chooses Mercury (L1/9) over Neptune (L5/0)!
  const afterUranus = applyPackAction(structuredClone(megaState), { type: 'choose_pack_item', entryId: 'uranus' }, {
    expectedRevision: megaState.revision,
    updatedAt: megaState.updatedAt,
  });
  assert.equal(afterUranus.ok, true);
  const rPick2 = comparePackChoices(afterUranus.value.state);
  assert.equal(rPick2.ok, true);
  assert.equal(rPick2.value.remainingChoices, 1);
  assert.equal(rPick2.value.recommendation.kind, 'conditional');
  assert.deepEqual(rPick2.value.recommendation.optionIds, ['entry:mercury']);

  // Legitimate tie (same level & same uses) -> kind: 'tie' with both options.
  const tieState = makeCelestialState({
    catalogId: 'celestial-normal',
    entries: [
      { entryId: 'mercury', kind: 'planet', catalogId: 'c_mercury' },
      { entryId: 'uranus', kind: 'planet', catalogId: 'c_uranus' },
      { entryId: 'mars', kind: 'planet', catalogId: 'c_mars' },
    ],
    handLevels: { pair: 3, two_pair: 3 },
    handCounts: { pair: 5, two_pair: 5 },
  });
  const rTie = comparePackChoices(tieState);
  assert.equal(rTie.ok, true);
  assert.equal(rTie.value.recommendation.kind, 'tie');
  assert.deepEqual(rTie.value.recommendation.optionIds.sort(), ['entry:mercury', 'entry:uranus']);

  // Red Card + off-build Neptune L5/0 only -> skip; with Constellation + Red Card -> tradeoff.
  const redCardOnlyOff = makeCelestialState({
    catalogId: 'celestial-normal',
    entries: [
      { entryId: 'neptune', kind: 'planet', catalogId: 'c_neptune' },
      { entryId: 'mars', kind: 'planet', catalogId: 'c_mars' },
      { entryId: 'earth', kind: 'planet', catalogId: 'c_earth' },
    ],
    handLevels: { straight_flush: 5, two_pair: 3, pair: 1 },
    handCounts: { straight_flush: 0, two_pair: 5, pair: 9 },
    jokers: [{ instanceId: 'j-rc', catalogId: 'red_card', counters: { mult: known(6) }, sellValue: known(2), edition: known('base'), stickers: known([]) }],
  });
  const rRedOff = comparePackChoices(redCardOnlyOff);
  assert.equal(rRedOff.ok, true);
  assert.equal(rRedOff.value.recommendation.kind, 'conditional');
  assert.deepEqual(rRedOff.value.recommendation.optionIds, ['skip']);

  const redAndConst = makeCelestialState({
    catalogId: 'celestial-normal',
    entries: [
      { entryId: 'neptune', kind: 'planet', catalogId: 'c_neptune' },
      { entryId: 'mars', kind: 'planet', catalogId: 'c_mars' },
      { entryId: 'earth', kind: 'planet', catalogId: 'c_earth' },
    ],
    handLevels: { straight_flush: 5, two_pair: 3, pair: 1 },
    handCounts: { straight_flush: 0, two_pair: 5, pair: 9 },
    jokers: [
      { instanceId: 'j-rc', catalogId: 'red_card', counters: { mult: known(6) }, sellValue: known(2), edition: known('base'), stickers: known([]) },
      { instanceId: 'j-co', catalogId: 'constellation', counters: { x100: known(120) }, sellValue: known(3), edition: known('base'), stickers: known([]) },
    ],
  });
  const rRedConst = comparePackChoices(redAndConst);
  assert.equal(rRedConst.ok, true);
  assert.equal(rRedConst.value.recommendation.kind, 'tradeoff');
  assert.deepEqual(rRedConst.value.recommendation.optionIds.sort(), ['entry:earth', 'entry:mars', 'entry:neptune', 'skip']);

  // Black Hole in comparePackChoices keeps H2 unsupported abstention.
  const bhState = makeCelestialState({
    catalogId: 'celestial-normal',
    entries: [
      { entryId: 'uranus', kind: 'planet', catalogId: 'c_uranus' },
      { entryId: 'mercury', kind: 'planet', catalogId: 'c_mercury' },
      { entryId: 'hole', kind: 'unsupported', catalogId: 'c_black_hole' },
    ],
    handLevels: { two_pair: 3 },
    handCounts: { two_pair: 5 },
  });
  const rBh = comparePackChoices(bhState);
  assert.equal(rBh.ok, true);
  assert.equal(rBh.value.recommendation.kind, 'abstain');
});
