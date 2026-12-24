import test from 'node:test';
import assert from 'node:assert/strict';
import { applyJokerOrderToVisible, planJokerOrder, planPreBlindJokerOrder } from './joker_order.mjs';
import { pickDeterministicPack } from './sweep.mjs';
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
