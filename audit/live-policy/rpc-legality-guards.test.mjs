import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDeterministicPack, isDirectlyUsableShopConsumable } from './sweep.mjs';
import { planInRoundDeckTarotUse, planInRoundScoringConsumable } from './consumables.mjs';

test('T57TB5ZH: Aura skips Foil H_K at index 0 and selects plain S_Q at index 1', () => {
  const vis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    money: 107,
    jokers: { count: 5, limit: 5, cards: [{ id: 1, key: 'j_bull' }] },
    consumables: { count: 1, limit: 2, cards: [{ id: 157, key: 'c_magician', set: 'TAROT' }] },
    hand: {
      count: 8,
      limit: 8,
      cards: [
        { id: 37, key: 'H_K', set: 'DEFAULT', value: { suit: 'H', rank: 'K' }, modifier: { edition: 'FOIL' }, state: [] },
        { id: 51, key: 'S_Q', set: 'DEFAULT', value: { suit: 'S', rank: 'Q' }, modifier: [], state: [] },
        { id: 38, key: 'H_Q', set: 'DEFAULT', value: { suit: 'H', rank: 'Q' }, modifier: [], state: [] },
        { id: 10, key: 'C_J', set: 'ENHANCED', value: { suit: 'C', rank: 'J' }, modifier: { enhancement: 'LUCKY' }, state: [] },
      ],
    },
    pack: {
      count: 4,
      limit: 4,
      cards: [
        { id: 163, key: 'c_aura', set: 'SPECTRAL', label: 'Aura', state: [] },
        { id: 164, key: 'c_cryptid', set: 'SPECTRAL', label: 'Cryptid', state: [] },
        { id: 165, key: 'c_ectoplasm', set: 'SPECTRAL', label: 'Ectoplasm', state: [] },
        { id: 166, key: 'c_familiar', set: 'SPECTRAL', label: 'Familiar', state: [] },
      ],
    },
  };

  const decision = pickDeterministicPack(vis);
  assert.equal(decision.method, 'pack');
  assert.equal(decision.params.card, 0);
  assert.deepEqual(decision.params.targets, [1]);
});

test('Aura skips cleanly when every visible hand card already has an edition', () => {
  const vis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    money: 20,
    jokers: { count: 1, limit: 5, cards: [{ id: 1, key: 'j_joker' }] },
    consumables: { count: 0, limit: 2, cards: [] },
    hand: {
      count: 2,
      limit: 8,
      cards: [
        { id: 1, key: 'H_K', value: { suit: 'H', rank: 'K' }, modifier: { edition: 'FOIL' }, state: [] },
        { id: 2, key: 'S_Q', value: { suit: 'S', rank: 'Q' }, modifier: { edition: 'POLYCHROME' }, state: [] },
      ],
    },
    pack: {
      count: 1,
      limit: 1,
      cards: [{ id: 10, key: 'c_aura', set: 'SPECTRAL', label: 'Aura', state: [] }],
    },
  };

  const decision = pickDeterministicPack(vis);
  assert.deepEqual(decision.params, { skip: true });
});

test('Wheel of Fortune skips cleanly when all jokers already have editions, fires with 1 editionless joker', () => {
  const base = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 4,
    money: 20,
    consumables: { count: 0, limit: 2, cards: [] },
    hand: { count: 1, limit: 8, cards: [{ id: 1, value: { suit: 'S', rank: 'A' }, modifier: {}, state: [] }] },
    pack: { count: 1, limit: 1, cards: [{ id: 9, key: 'c_wheel_of_fortune', set: 'TAROT', label: 'The Wheel of Fortune', state: [] }] },
  };

  const allEditioned = {
    ...base,
    jokers: {
      count: 2,
      limit: 5,
      cards: [
        { id: 1, key: 'j_joker', modifier: { edition: 'FOIL' }, state: [] },
        { id: 2, key: 'j_bull', modifier: { edition: 'HOLO' }, state: [] },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(allEditioned).params, { skip: true });
  assert.equal(isDirectlyUsableShopConsumable({ key: 'c_wheel_of_fortune', set: 'TAROT', state: [] }, allEditioned), false);

  const onePlain = {
    ...base,
    jokers: {
      count: 2,
      limit: 5,
      cards: [
        { id: 1, key: 'j_joker', modifier: { edition: 'FOIL' }, state: [] },
        { id: 2, key: 'j_bull', modifier: {}, state: [] },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(onePlain).params, { card: 0 });
  assert.equal(isDirectlyUsableShopConsumable({ key: 'c_wheel_of_fortune', set: 'TAROT', state: [] }, onePlain), true);
  assert.equal(isDirectlyUsableShopConsumable({ key: 'c_wheel_of_fortune', set: 'TAROT', state: ['HIDDEN'] }, onePlain), false);
});

test('Immolate skips cleanly when hand is empty (normal and Red Card)', () => {
  const base = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 4,
    money: 20,
    consumables: { count: 0, limit: 2, cards: [] },
    hand: { count: 0, limit: 8, cards: [] },
    pack: { count: 1, limit: 1, cards: [{ id: 9, key: 'c_immolate', set: 'SPECTRAL', label: 'Immolate', state: [] }] },
  };
  assert.deepEqual(pickDeterministicPack({ ...base, jokers: { count: 1, limit: 5, cards: [{ id: 1, key: 'j_joker' }] } }).params, { skip: true });
  assert.deepEqual(pickDeterministicPack({ ...base, jokers: { count: 1, limit: 5, cards: [{ id: 1, key: 'j_red_card' }] } }).params, { skip: true });
});

test('S71871JD: Cerulean Bell + c_hanged_man returns null instead of emitting [6,7] without forced [3]', () => {
  const vis = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 23,
    money: 181,
    blinds: {
      boss: { type: 'BOSS', status: 'CURRENT', name: 'Cerulean Bell', score: 100000 },
    },
    round: { hands_left: 5, discards_left: 3, chips: 0 },
    jokers: { count: 1, limit: 5, cards: [{ id: 1, key: 'j_bull', state: [] }] },
    consumables: {
      count: 2,
      limit: 2,
      cards: [
        { id: 153, key: 'c_lovers', set: 'TAROT', state: [] },
        { id: 249, key: 'c_hanged_man', set: 'TAROT', state: [] },
      ],
    },
    hand: {
      count: 8,
      limit: 8,
      cards: [
        { id: 35, key: 'H_A', value: { suit: 'H', rank: 'A' }, modifier: [], state: [] },
        { id: 37, key: 'H_K', value: { suit: 'H', rank: 'K' }, modifier: [], state: [] },
        { id: 23, key: 'D_J', value: { suit: 'D', rank: 'J' }, modifier: [], state: [] },
        { id: 32, key: 'S_7', value: { suit: 'S', rank: '7' }, modifier: [], state: { highlight: true } },
        { id: 30, key: 'S_5', value: { suit: 'S', rank: '5' }, modifier: [], state: [] },
        { id: 28, key: 'H_3', value: { suit: 'H', rank: '3' }, modifier: { enhancement: 'STEEL' }, state: [] },
        { id: 2, key: 'C_3', value: { suit: 'C', rank: '3' }, modifier: [], state: [] },
        { id: 14, key: 'D_2', value: { suit: 'D', rank: '2' }, modifier: [], state: [] },
      ],
    },
  };
  const handDecision = {
    method: 'play',
    params: { cards: [0, 1, 2, 3, 4] },
    best: { score: 1000, scoring: ['visible-0', 'visible-1', 'visible-2', 'visible-3', 'visible-4'] },
    need: 100000,
  };
  assert.equal(planInRoundDeckTarotUse(vis, handDecision), null);
});

test('3HZZ7XSB: Cerulean Bell + c_heirophant includes forced [6] D_3 and keeps length <= 2', () => {
  const vis = {
    state: 'SELECTING_HAND',
    ante_num: 8,
    round_num: 24,
    money: 9,
    blinds: {
      boss: { type: 'BOSS', status: 'CURRENT', name: 'Cerulean Bell', score: 100000 },
    },
    round: { hands_left: 5, discards_left: 3, chips: 0 },
    jokers: { count: 1, limit: 5, cards: [{ id: 1, key: 'j_abstract', state: [] }] },
    consumables: {
      count: 2,
      limit: 2,
      cards: [
        { id: 308, key: 'c_heirophant', set: 'TAROT', state: [] },
        { id: 309, key: 'c_high_priestess', set: 'TAROT', state: [] },
      ],
    },
    hand: {
      count: 8,
      limit: 8,
      cards: [
        { id: 37, key: 'C_K', value: { suit: 'C', rank: 'K' }, modifier: { enhancement: 'BONUS' }, state: [] },
        { id: 34, key: 'H_9', value: { suit: 'H', rank: '9' }, modifier: [], state: [] },
        { id: 31, key: 'H_6', value: { suit: 'H', rank: '6' }, modifier: [], state: [] },
        { id: 5, key: 'C_6', value: { suit: 'C', rank: '6' }, modifier: [], state: [] },
        { id: 4, key: 'C_5', value: { suit: 'C', rank: '5' }, modifier: [], state: [] },
        { id: 2, key: 'C_3', value: { suit: 'C', rank: '3' }, modifier: { enhancement: 'GOLD' }, state: [] },
        { id: 15, key: 'D_3', value: { suit: 'D', rank: '3' }, modifier: [], state: { highlight: true } },
        { id: 40, key: 'S_2', value: { suit: 'S', rank: '2' }, modifier: [], state: [] },
      ],
    },
  };
  const handDecision = {
    method: 'play',
    params: { cards: [2, 3] },
    best: { score: 5000, scoring: ['visible-2', 'visible-3'] },
    need: 100000,
  };
  const decision = planInRoundDeckTarotUse(vis, handDecision);
  assert.ok(decision);
  assert.equal(decision.params.consumable, 0);
  assert.deepEqual(decision.params.cards, [2, 6]);
});

test('Cerulean Bell guards planInRoundScoringConsumable for Justice, Chariot, Empress, and Hierophant', () => {
  const makeVis = (consKey, handCards) => ({
    state: 'SELECTING_HAND',
    ante_num: 8,
    blinds: { boss: { type: 'BOSS', status: 'CURRENT', name: 'Cerulean Bell', score: 100000 } },
    round: { hands_left: 2, discards_left: 0, chips: 0 },
    jokers: { count: 1, limit: 5, cards: [{ id: 1, key: 'j_joker', state: [] }] },
    consumables: { count: 1, limit: 2, cards: [{ id: 9, key: consKey, set: 'TAROT', state: [] }] },
    hand: { count: handCards.length, limit: 8, cards: handCards },
  });
  const baseHand = [
    { id: 1, value: { suit: 'S', rank: 'A' }, modifier: {}, state: [] },
    { id: 2, value: { suit: 'H', rank: 'A' }, modifier: {}, state: [] },
    { id: 3, value: { suit: 'D', rank: '4' }, modifier: {}, state: { highlight: true } },
    { id: 4, value: { suit: 'C', rank: '2' }, modifier: {}, state: [] },
  ];
  const playPair = {
    method: 'play',
    params: { cards: [0, 1] },
    best: { score: 1000, scoring: ['visible-0', 'visible-1'] },
    need: 100000,
  };

  // Justice (max 1): forced [2] is NOT scoring -> null.
  assert.equal(planInRoundScoringConsumable(makeVis('c_justice', baseHand), playPair), null);

  // Justice (max 1): forced [0] IS scoring -> targets [0].
  const forcedScoringHand = baseHand.map((c, i) => ({ ...c, state: i === 0 ? { highlight: true } : [] }));
  const jRes = planInRoundScoringConsumable(makeVis('c_justice', forcedScoringHand), playPair);
  assert.deepEqual(jRes?.params, { consumable: 0, cards: [0] });

  // Chariot (max 1, held): forced [0] IS played -> null.
  assert.equal(planInRoundScoringConsumable(makeVis('c_chariot', forcedScoringHand), playPair), null);

  // Chariot (max 1, held): forced [2] IS held -> targets [2].
  const cRes = planInRoundScoringConsumable(makeVis('c_chariot', baseHand), playPair);
  assert.deepEqual(cRes?.params, { consumable: 0, cards: [2] });

  // Empress / Hierophant (max 2): forced [2] plain -> includes [2] and best scoring [0].
  const eRes = planInRoundScoringConsumable(makeVis('c_empress', baseHand), playPair);
  assert.deepEqual(eRes?.params, { consumable: 0, cards: [0, 2] });
  const hRes = planInRoundScoringConsumable(makeVis('c_heirophant', baseHand), playPair);
  assert.deepEqual(hRes?.params, { consumable: 0, cards: [0, 2] });

  // Empress / Hierophant when forced [2] is STEEL/GLASS -> null (never overwrite).
  const steelForcedHand = baseHand.map((c, i) => i === 2 ? { ...c, modifier: { enhancement: 'STEEL' } } : c);
  assert.equal(planInRoundScoringConsumable(makeVis('c_empress', steelForcedHand), playPair), null);
  assert.equal(planInRoundScoringConsumable(makeVis('c_heirophant', steelForcedHand), playPair), null);
});

test('Cerulean Bell guards c_devil, c_death, c_strength, and c_world in planInRoundDeckTarotUse', () => {
  const mk = (consKey, handCards, extra = {}) => ({
    state: 'SELECTING_HAND',
    ante_num: 8,
    blinds: { boss: { type: 'BOSS', status: 'CURRENT', name: 'Cerulean Bell', score: 100000 } },
    round: { hands_left: 4, discards_left: 2, chips: 0 },
    jokers: { count: 1, limit: 5, cards: extra.jokers ?? [{ id: 1, key: 'j_lusty_joker', state: [] }] },
    consumables: {
      count: extra.full ? 2 : 1,
      limit: 2,
      cards: extra.full
        ? [{ id: 1, key: consKey, set: 'TAROT', state: [] }, { id: 2, key: 'c_high_priestess', set: 'TAROT', state: [] }]
        : [{ id: 1, key: consKey, set: 'TAROT', state: [] }],
    },
    hand: { count: handCards.length, limit: 8, cards: handCards },
  });
  const play01 = { method: 'play', params: { cards: [0, 1] }, best: { score: 1000, scoring: ['visible-0', 'visible-1'] }, need: 100000 };

  // Devil: forced held [2] -> targets [2]; forced played [0] -> null.
  const devilHandHeld = [
    { id: 1, value: { suit: 'S', rank: 'A' }, modifier: {}, state: [] },
    { id: 2, value: { suit: 'S', rank: 'K' }, modifier: {}, state: [] },
    { id: 3, value: { suit: 'D', rank: '7' }, modifier: {}, state: { highlight: true } },
    { id: 4, value: { suit: 'C', rank: '2' }, modifier: {}, state: [] },
  ];
  assert.deepEqual(planInRoundDeckTarotUse(mk('c_devil', devilHandHeld), play01)?.params, { consumable: 0, cards: [2] });
  const devilHandPlayed = devilHandHeld.map((c, i) => ({ ...c, state: i === 0 ? { highlight: true } : [] }));
  assert.equal(planInRoundDeckTarotUse(mk('c_devil', devilHandPlayed), play01), null);

  // Death: forced [1] plain and [2] Glass+Blue Seal -> [1,2]; forced [0] not matching best pair -> must include [0].
  const deathHand = [
    { id: 1, value: { suit: 'S', rank: 'A' }, modifier: {}, state: [] },
    { id: 2, value: { suit: 'S', rank: '9' }, modifier: {}, state: { highlight: true } },
    { id: 3, value: { suit: 'C', rank: '4' }, modifier: { enhancement: 'GLASS', seal: 'BLUE' }, state: [] },
  ];
  const dRes = planInRoundDeckTarotUse(mk('c_death', deathHand), play01);
  assert.deepEqual(dRes?.params, { consumable: 0, cards: [1, 2] });
  const deathNoMatch = deathHand.map((c, i) => ({ ...c, state: i === 0 ? { highlight: true } : [] }));
  const dRes2 = planInRoundDeckTarotUse(mk('c_death', deathNoMatch), play01);
  assert.deepEqual(dRes2?.params, { consumable: 0, cards: [0, 2] });

  // Strength (full tray, max 2): forced [2] held eligible -> includes [2], len <= 2.
  const sRes = planInRoundDeckTarotUse(mk('c_strength', devilHandHeld, { full: true }), play01);
  assert.ok(sRes);
  assert.ok(sRes.params.cards.includes(2));
  assert.ok(sRes.params.cards.length <= 2);

  // Strength with forced [3] = '2' and Wee Joker active -> null (protects 2).
  const weeHand = devilHandHeld.map((c, i) => ({ ...c, state: i === 3 ? { highlight: true } : [] }));
  assert.equal(planInRoundDeckTarotUse(mk('c_strength', weeHand, { full: true, jokers: [{ id: 1, key: 'j_wee', state: [] }] }), play01), null);

  // World (max 3, suit S, Lusty Joker is H so use Sun for H): forced [2] D_7 -> includes [2], len <= 3.
  const wRes = planInRoundDeckTarotUse(mk('c_sun', devilHandHeld), play01);
  assert.ok(wRes);
  assert.ok(wRes.params.cards.includes(2));
  assert.ok(wRes.params.cards.length <= 3);

  // Sun when forced [2] is already H -> null.
  const alreadyH = devilHandHeld.map((c, i) => i === 2 ? { ...c, value: { suit: 'H', rank: '7' } } : c);
  assert.equal(planInRoundDeckTarotUse(mk('c_sun', alreadyH), play01), null);
});
