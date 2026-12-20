import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scoreHand } from '../src/rules/scoring.js';
import type { Consumable } from '../src/rules/full-joker-contract.js';
import { parseState } from '../src/state/validation.js';
import { known, success } from './helpers.js';

const pair = { cardIds: ['AS', 'AH'], discardsRemaining: 3 };
const mercury: Consumable = {
  instanceId: 'mercury-1', catalogId: 'c_mercury', kind: 'planet', edition: 'base', sellValue: 1, handId: 'pair',
};
const pluto: Consumable = { instanceId: 'pluto-1', catalogId: 'c_pluto', kind: 'planet', edition: 'base', sellValue: 1 };
const unknown = { status: 'unknown', reason: 'Inventario sin observar.' } as const;

function fixture(consumables: Consumable[] = [], vouchers = ['v_telescope', 'v_observatory']) {
  const state = success(parseState(readFileSync(new URL('../../examples/shop-purchase.json', import.meta.url), 'utf8')));
  state.observed.outOfScope = known({ vouchers, consumables: [], pendingTags: [], otherModifiers: [] });
  state.observed.jokerContext = known({ consumables: known(consumables) });
  return state;
}

test('Observatorio distingue inventario vacío, otros planetas, Tarot y ausencia del vale', () => {
  const tarot: Consumable = { instanceId: 'hermit', catalogId: 'c_hermit', kind: 'tarot', edition: 'base', sellValue: 1 };
  for (const state of [fixture(), fixture([pluto, tarot]), fixture([mercury], ['v_telescope'])]) {
    assert.equal(success(scoreHand(state, pair)).score, 64);
  }
  const plain = fixture([], []);
  plain.observed.jokerContext = known({ consumables: unknown });
  assert.equal(success(scoreHand(plain, pair)).score, 64);
});

test('Observatorio aplica cada copia base o negativa en orden y conserva los datos de entrada', () => {
  const copy: Consumable = { ...mercury, instanceId: 'mercury-2', edition: 'negative' };
  const state = fixture([mercury, pluto, copy]);
  const before = structuredClone({ state, pair });
  const result = scoreHand(state, pair);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.value.chips, 32);
  assert.equal(result.value.mult, 4.5);
  assert.equal(result.value.score, 144);
  const steps = result.trace.filter(t => t.values.voucher === 'v_observatory');
  assert.deepEqual(steps.map(({ values: v }) => [v.instanceId, v.beforeMult, v.xmult, v.mult]), [
    ['mercury-1', 2, 1.5, 3], ['mercury-2', 3, 1.5, 4.5],
  ]);
  assert.ok(!result.trace.some(t => t.label.includes('efhiii')));
  assert.equal(result.evidence.verifiedAgainstGame, false);
  assert.equal(scoreHand(state, pair, { requireObserved: true }).ok, false);
  assert.deepEqual({ state, pair }, before);
  assert.deepEqual(result.value.stateAfter.observed.outOfScope, before.state.observed.outOfScope);
  assert.deepEqual(result.value.stateAfter.observed.jokerContext, before.state.observed.jokerContext);
  assert.deepEqual(result.value.stateAfter.observed.handBases, before.state.observed.handBases);
});

test('Observatorio identifica la mano exacta por catálogo y conserva fracciones hasta el producto final', () => {
  const high = success(scoreHand(fixture([pluto]), { cardIds: ['2S'], discardsRemaining: 3 }));
  assert.deepEqual([high.chips, high.mult, high.score], [7, 1.5, 10]);
  const jupiter: Consumable = { ...pluto, instanceId: 'jupiter', catalogId: 'jupiter', handId: 'flush' };
  const neptune: Consumable = { ...pluto, instanceId: 'neptune', catalogId: 'c_neptune' };
  const state = fixture([jupiter, neptune]);
  const flush = success(scoreHand(state, { cardIds: ['AS','KS','QS','JS','8S'], discardsRemaining: 3 }));
  assert.deepEqual([flush.hand, flush.mult], ['flush', 6]);
  const straightFlush = success(scoreHand(state, { cardIds: ['AS','KS','QS','JS','10S'], discardsRemaining: 3 }));
  assert.deepEqual([straightFlush.hand, straightFlush.mult], ['straight_flush', 12]);
});

test('Observatorio multiplica después del +4 del comodín y antes del promedio de Plasma', () => {
  const state = fixture([mercury]);
  state.observed.jokers = known([{
    instanceId: 'joker-1', catalogId: 'joker', edition: known('base'), stickers: known([]), sellValue: known(1), counters: {},
  }]);
  assert.equal(success(scoreHand(state, pair)).score, 288); // 32 × ((2 + 4) × 1,5)
  state.observed.deckId = known('plasma');
  state.observed.resources.handsPerRound = known(4);
  state.observed.nextBlind = known({ ante: 1, kind: 'big', bossId: known('none'), target: known(900), reward: known(4) });
  const plasma = success(scoreHand(state, pair));
  assert.deepEqual([plasma.chips, plasma.mult, plasma.score], [20, 20, 400]); // floor((32 + 9) / 2)²
});

test('Una mano anulada por El ojo no activa Observatorio', () => {
  const state = fixture([mercury]);
  state.observed.nextBlind = known({ ante: 3, kind: 'boss', bossId: known('the_eye'), target: known(4000), reward: known(5) });
  const result = scoreHand(state, { ...pair, roundPlayedHands: ['pair'] });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.value.score, 0);
  assert.ok(!result.trace.some(t => t.values.voucher === 'v_observatory'));
});

test('Observatorio rechaza inventarios omitidos o desconocidos sin inferir cero planetas', () => {
  for (const context of [undefined, unknown, known({}), known({ consumables: unknown })]) {
    const state = fixture();
    if (context) state.observed.jokerContext = context;
    else delete state.observed.jokerContext;
    const before = structuredClone(state);
    const result = scoreHand(state, pair);
    assert.equal(result.ok, false);
    assert.equal(result.errors[0]?.code, 'unknown_data');
    assert.match(result.errors[0]!.path, /^\$\.observed\.jokerContext/);
    assert.deepEqual(state, before);
  }
});

test('Observatorio rechaza referencias contradictorias o repetidas y mantiene las demás guardias de H2', () => {
  const blocked = fixture([mercury]);
  blocked.observed.outOfScope = known({
    vouchers: ['v_telescope', 'v_observatory'], consumables: [], pendingTags: ['tag_double'], otherModifiers: [],
  });
  for (const [state, code] of [
    [fixture([{ ...mercury, handId: 'flush' }]), 'incompatible_planet'],
    [fixture([{ ...pluto, catalogId: 'c_unknown' }]), 'incompatible_planet'],
    [fixture([mercury, mercury]), 'duplicate_id'],
    [fixture([], ['v_observatory']), 'unsupported_modifier'],
    [fixture([], ['v_telescope', 'v_observatory', 'v_observatory']), 'unsupported_modifier'],
    [fixture([], ['v_telescope', 'v_observatory', 'v_future']), 'unsupported_modifier'],
    [blocked, 'unsupported_modifier'],
  ] as const) {
    const result = scoreHand(state, pair);
    assert.equal(result.ok, false);
    assert.equal(result.errors[0]?.code, code);
  }
});
