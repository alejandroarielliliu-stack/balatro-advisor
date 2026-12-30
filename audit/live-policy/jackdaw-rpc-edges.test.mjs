/** Test 3: RPC mechanics & edge cases parity with BalatroBot v1.5.2-advisor.1. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startJackdawServer } from './jackdaw_server.mjs';
import { openPrivateGame } from './private_game.mjs';

function makeDebugRpc(port) {
  let id = 0;
  return async (method, params = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    if (body.error) {
      const e = new Error(`${method}: ${body.error.message} (${body.error.code})`);
      e.code = body.error.code;
      throw e;
    }
    return body.result;
  };
}

test('buy({use:true}) works with 0/2 AND 2/2 full consumable tray', async () => {
  const port = 12402;
  const server = await startJackdawServer({ port, debug: true });
  const rpc = makeDebugRpc(port);
  try {
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('select');
    await rpc('set', { chips: 300 });
    await rpc('play', { cards: [0] });
    let st = await rpc('cash_out');
    await rpc('set', { money: 200 });

    // Case A: 0/2 tray — find a Planet/Hermit/Temperance and buy+use immediately
    let idx = -1;
    for (let i = 0; i < 15; i++) {
      idx = (st.shop?.cards ?? []).findIndex(c => c.set === 'PLANET' || ['c_hermit', 'c_temperance'].includes(c.key));
      if (idx >= 0) break;
      st = await rpc('reroll');
    }
    assert.ok(idx >= 0, 'Expected to roll a directly usable consumable');
    const cardA = st.shop.cards[idx];
    const moneyBeforeA = st.money;
    st = await rpc('buy', { card: idx, use: true });
    assert.equal(st.consumables.cards.length, 0, `buy+use ${cardA.key} must NOT occupy tray slot`);
    if (cardA.key === 'c_hermit') {
      assert.equal(st.money, moneyBeforeA - cardA.cost.buy + 20);
    }

    // Case B: 2/2 FULL tray — buy+use must STILL succeed without freeing a slot!
    await rpc('add', { key: 'c_venus' });
    st = await rpc('add', { key: 'c_mars' });
    assert.equal(st.consumables.cards.length, 2);
    let idxB = -1;
    for (let i = 0; i < 15; i++) {
      idxB = (st.shop?.cards ?? []).findIndex(c => c.set === 'PLANET');
      if (idxB >= 0) break;
      st = await rpc('reroll');
    }
    assert.ok(idxB >= 0, 'Expected to roll a Planet with 2/2 tray');
    const moneyBeforeB = st.money;
    const planetCost = st.shop.cards[idxB].cost.buy;
    st = await rpc('buy', { card: idxB, use: true });
    assert.equal(st.consumables.cards.length, 2, 'buy+use Planet at 2/2 must keep tray at 2/2');
    assert.equal(st.money, moneyBeforeB - planetCost);

    // Also test sell consumable
    st = await rpc('sell', { consumable: 0 });
    assert.equal(st.consumables.cards.length, 1);
  } finally {
    await server.stop();
  }
});

test('sell inside SMODS_BOOSTER_OPENED (5/5 swap), Negative buy at full slots, rearrange & errors', async () => {
  const port = 12403;
  const server = await startJackdawServer({ port, debug: true });
  const rpc = makeDebugRpc(port);
  try {
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    for (let i = 0; i < 5; i++) await rpc('add', { key: 'j_joker' });
    await rpc('select');
    await rpc('set', { chips: 300 });
    await rpc('play', { cards: [0] });
    await rpc('cash_out');
    await rpc('set', { money: 100 });

    // Open Buffoon Pack (index 0 on FR268GA8 shop 1)
    let st = await rpc('buy', { pack: 0 });
    assert.equal(st.state, 'SMODS_BOOSTER_OPENED');
    assert.equal(st.jokers.cards.length, 5);
    // Sell weakest joker inside booster pack
    st = await rpc('sell', { joker: 0 });
    assert.equal(st.state, 'SMODS_BOOSTER_OPENED');
    assert.equal(st.jokers.cards.length, 4);
    // Pick joker from pack now that slot is free
    st = await rpc('pack', { card: 0 });
    assert.equal(st.state, 'SHOP');
    assert.equal(st.jokers.cards.length, 5);

    // Rearrange valid + invalid
    const idsBefore = st.jokers.cards.map(j => j.id);
    st = await rpc('rearrange', { jokers: [4, 3, 2, 1, 0] });
    assert.deepEqual(st.jokers.cards.map(j => j.id), [...idsBefore].reverse());
    await assert.rejects(rpc('rearrange', { jokers: [0, 0, 1, 2, 3] }), /Invalid permutation/);

    // Eternal joker cannot be sold
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_joker', eternal: true });
    await rpc('select');
    await assert.rejects(rpc('sell', { joker: 0 }), /eternal|-32001/i);

    // Sell in SELECTING_HAND works for non-eternal
    await rpc('add', { key: 'j_banner' });
    st = await rpc('sell', { joker: 1 });
    assert.equal(st.jokers.cards.length, 1);

    // Skip Tag booster pack (Standard Tag / Buffoon Tag) returns cleanly to BLIND_SELECT
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    // Ante 3 small blind has Standard Tag; verify skip returns cleanly without hang
    await rpc('skip'); // Investment Tag -> Big Blind
    assert.equal((await rpc('gamestate')).state, 'BLIND_SELECT');

    // Verify use({ consumable }) in SELECTING_HAND + boss blind effect populated
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('select');
    await rpc('add', { key: 'c_hermit' });
    st = await rpc('use', { consumable: 0 });
    assert.equal(st.money, 8);
    assert.ok(st.blinds?.boss?.effect?.length > 10);

    // Verify all vouchers & unlock_profile=full_collection works
    const normalRpc = openPrivateGame({ readOnly: false, port, backend: 'jackdaw' });
    await normalRpc('menu');
    const fc = await normalRpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8', unlock_profile: 'full_collection' });
    assert.equal(fc.state, 'BLIND_SELECT');
    await normalRpc('select');
    await rpc('set', { chips: 300 });
    await normalRpc('play', { cards: [0] });
    const fcShop = await normalRpc('cash_out');
    assert.equal(fcShop.shop.cards[0].key, 'j_satellite', 'full_collection must allow j_satellite');
  } finally {
    await server.stop();
  }
});

test('Problematic Boss Blinds return exact effects and states', async () => {
  const port = 12404;
  const server = await startJackdawServer({ port, debug: true });
  const rpc = makeDebugRpc(port);
  try {
    const cases = [
      ['bl_hook', 'The Hook', 'Discards 2 random cards per hand played'],
      ['bl_psychic', 'The Psychic', 'Must play 5 cards'],
      ['bl_mouth', 'The Mouth', 'Play only 1 hand type this round'],
      ['bl_flint', 'The Flint', 'Base Chips and Mult are halved'],
      ['bl_wheel', 'The Wheel', '1 in 7 cards get drawn face down'],
      ['bl_final_bell', 'Cerulean Bell', 'Forces 1 card to always be selected'],
      ['bl_final_leaf', 'Verdant Leaf', 'All cards debuffed until 1 Joker sold'],
      ['bl_final_heart', 'Crimson Heart', 'One random Joker disabled every hand'],
      ['bl_final_acorn', 'Amber Acorn', 'Flips and shuffles all Joker cards'],
    ];
    for (const [bossKey, name, effect] of cases) {
      await rpc('menu');
      await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
      await rpc('add', { key: 'j_joker' });
      await rpc('add', { key: 'j_banner' });
      const st = await rpc('set', { boss: bossKey });
      assert.equal(st.blinds.boss.name, name);
      assert.equal(st.blinds.boss.effect, effect);
      await rpc('skip');
      await rpc('skip');
      const inBoss = await rpc('select');
      assert.equal(inBoss.state, 'SELECTING_HAND');
      assert.equal(inBoss.blinds.boss.status, 'CURRENT');
    }
  } finally {
    await server.stop();
  }
});
