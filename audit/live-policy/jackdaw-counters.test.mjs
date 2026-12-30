/** Test 2: A2-2b public counters recovery for all scalable/dynamic jokers + H1 anti-leak. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adaptLiveState, visibleState } from './advice.mjs';
import { startJackdawServer } from './jackdaw_server.mjs';
import { openPrivateGame } from './private_game.mjs';
import { extractBalatroBotPublicCounters, parseBalatroBotJokerTooltip } from './public-counters-adapter.mjs';
import { initialTracker } from './session.mjs';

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
    if (body.error) throw new Error(`${method}: ${body.error.message} (${body.error.code})`);
    return body.result;
  };
}

function getCounterMap(rawState) {
  const map = new Map();
  for (const j of rawState.jokers?.cards ?? []) {
    const obs = parseBalatroBotJokerTooltip(j, `api-joker-${j.id}`, j.key);
    for (const o of obs) map.set(`${o.catalogId}.${o.counterKey}`, o.value);
  }
  return map;
}

test('A2-2b recovers exact counters across all supported dynamic jokers after real mutations', async () => {
  const port = 12400;
  const server = await startJackdawServer({ port, debug: true });
  const rpc = makeDebugRpc(port);
  try {
    // 1. Discard/play scalers: Ramen, Green Joker, Yorick, Ice Cream, Castle, Mail, Ancient, Idol
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    for (const k of ['j_ramen', 'j_green_joker', 'j_yorick', 'j_ice_cream', 'j_castle', 'j_mail', 'j_ancient', 'j_idol', 'j_todo_list', 'j_selzer']) {
      await rpc('add', { key: k });
    }
    let st = await rpc('select');
    let m = getCounterMap(st);
    assert.equal(m.get('ramen.x100'), 200);
    assert.equal(m.get('green_joker.greenMult'), 0);
    assert.equal(m.get('yorick.remaining'), 23);
    assert.equal(m.get('yorick.x100'), 100);
    assert.equal(m.get('ice_cream.chips'), 100);
    assert.equal(m.has('castle.suit'), true);
    assert.equal(m.has('mail.rank'), true);
    assert.equal(m.has('ancient.suit'), true);
    assert.equal(m.has('idol.rank'), true);
    assert.equal(m.has('idol.suit'), true);
    assert.equal(m.has('todo_list.handIndex'), true);
    assert.equal(m.get('selzer.hands'), 10);

    st = await rpc('discard', { cards: [0, 1, 2] });
    m = getCounterMap(st);
    assert.equal(m.get('ramen.x100'), 197);
    assert.equal(m.get('yorick.remaining'), 20);
    assert.equal(m.get('green_joker.greenMult'), 0);

    st = await rpc('play', { cards: [0, 1, 2, 3] });
    m = getCounterMap(st);
    assert.equal(m.get('green_joker.greenMult'), 1);
    assert.equal(m.get('ice_cream.chips'), 95);
    assert.equal(m.get('selzer.hands'), 9);

    // 2. Hand scalers: Square, Obelisk, Loyalty Card (5 -> 4 -> ... -> 0 => active!)
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    for (const k of ['j_square', 'j_obelisk', 'j_loyalty_card', 'j_ride_the_bus', 'j_runner', 'j_wee', 'j_trousers']) {
      await rpc('add', { key: k });
    }
    st = await rpc('select');
    assert.equal(getCounterMap(st).get('loyalty_card.hands'), 0); // 5 remaining => hands=0
    assert.equal(getCounterMap(st).get('square.chips'), 0);
    assert.equal(getCounterMap(st).get('obelisk.x100'), 100);
    st = await rpc('play', { cards: [0, 1, 2, 3] });
    assert.equal(getCounterMap(st).get('square.chips'), 4);
    assert.equal(getCounterMap(st).get('loyalty_card.hands'), 1); // 4 remaining => hands=1
    // Play 4 more hands (keeping round alive with debug hands/chips) to reach loyalty active (0 remaining => hands=5)
    await rpc('set', { hands: 10, chips: 0 });
    for (let i = 0; i < 4; i++) {
      await rpc('set', { chips: 0 });
      st = await rpc('play', { cards: [0] });
    }
    assert.equal(getCounterMap(st).get('loyalty_card.hands'), 5, 'loyalty_remaining=0 must emit active (hands=5)');

    // 3. Shop scalers: Campfire, Flash, Red Card, Constellation + Rocket/Popcorn/Turtle Bean/Invisible/Madness/Ceremonial
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    for (const k of ['j_campfire', 'j_flash', 'j_red_card', 'j_constellation', 'j_joker', 'j_popcorn', 'j_turtle_bean', 'j_invisible', 'j_rocket']) {
      await rpc('add', { key: k });
    }
    await rpc('select');
    await rpc('set', { chips: 300 });
    st = await rpc('play', { cards: [0] });
    m = getCounterMap(st);
    assert.equal(m.get('popcorn.mult'), 16);
    assert.equal(m.get('turtle_bean.hSize'), 4);
    assert.equal(m.get('invisible.rounds'), 1);
    assert.equal(m.get('rocket.dollars'), 1);

    st = await rpc('cash_out');
    await rpc('set', { money: 100 });
    st = await rpc('sell', { joker: 4 }); // sell j_joker -> campfire +0.25
    assert.equal(getCounterMap(st).get('campfire.x100'), 125);
    st = await rpc('reroll');
    assert.equal(getCounterMap(st).get('flash.mult'), 2);
    st = await rpc('buy', { pack: 0 });
    st = await rpc('pack', { skip: true });
    assert.equal(getCounterMap(st).get('red_card.mult'), 3);
    await rpc('add', { key: 'c_pluto' });
    st = await rpc('use', { consumable: 0 });
    assert.equal(getCounterMap(st).get('constellation.x100'), 110);

    // 4. Madness & Rocket boss escalation & Vampire/Lucky Cat/Glass/Caino/Hit the Road/Hologram tooltip parsing
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_madness' });
    st = await rpc('select');
    assert.equal(getCounterMap(st).get('madness.x100'), 150);

    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_rocket' });
    await rpc('add', { key: 'j_hologram' });
    await rpc('add', { key: 'j_vampire' });
    await rpc('add', { key: 'j_lucky_cat' });
    await rpc('add', { key: 'j_glass' });
    await rpc('add', { key: 'j_caino' });
    await rpc('add', { key: 'j_hit_the_road' });
    st = await rpc('select');
    m = getCounterMap(st);
    assert.equal(m.get('rocket.dollars'), 1);
    assert.equal(m.get('hologram.x100'), 100);
    assert.equal(m.get('vampire.x100'), 100);
    assert.equal(m.get('lucky_cat.x100'), 100);
    assert.equal(m.get('glass.x100'), 100);
    assert.equal(m.get('caino.x100'), 100);
    assert.equal(m.get('hit_the_road.x100'), 100);

    // 4b. round-adapter tooltip scalers: Fortune Teller, Erosion, Driver's License
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_fortune_teller' });
    await rpc('add', { key: 'j_erosion' });
    await rpc('add', { key: 'j_drivers_license' });
    await rpc('select');
    await rpc('add', { key: 'c_hermit' });
    st = await rpc('use', { consumable: 0 });
    const ftCard = st.jokers.cards.find(j => j.key === 'j_fortune_teller');
    const erCard = st.jokers.cards.find(j => j.key === 'j_erosion');
    const dlCard = st.jokers.cards.find(j => j.key === 'j_drivers_license');
    assert.equal(ftCard.value.effect, '+1 Mult per Tarot card used this run (Currently +1)');
    assert.equal(erCard.value.effect, '+4 Mult for each card below 52 in your full deck (Currently +0 Mult)');
    assert.equal(dlCard.value.effect, 'X3 Mult if you have at least 16 Enhanced cards in your full deck (Currently 0)');

    // 5. Hiker permanent chip bonus survives visibleState -> projectBetweenRoundDeckMultiset
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_hiker' });
    await rpc('select');
    await rpc('play', { cards: [0] });
    await rpc('set', { chips: 300 });
    await rpc('play', { cards: [0] });
    const shopVis = visibleState(await rpc('cash_out'));
    assert.ok(Array.isArray(shopVis.deckMultiset), 'deckMultiset must be present in SHOP');
    assert.ok(shopVis.deckMultiset.some(c => c.bonus >= 5), 'Hiker perma_bonus must propagate into deckMultiset');

    // 6. Strict H1 anti-leak checks
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_campfire' });
    await rpc('add', { key: 'j_green_joker' });
    await rpc('set', { boss: 'bl_final_acorn' });
    await rpc('skip');
    await rpc('skip');
    const acornVis = visibleState(await rpc('select'));
    assert.equal('seed' in acornVis, false);
    assert.equal('cards' in acornVis, false);
    assert.equal('deckMultiset' in acornVis, false, 'deckMultiset must NOT exist during SELECTING_HAND');
    assert.ok(acornVis.jokers.cards.every(j => j.state?.hidden === true && !('key' in j) && !('value' in j)));
    const acornObs = extractBalatroBotPublicCounters(acornVis, []);
    assert.equal(acornObs.length, 0);

    // Crimson Heart debuffed joker emits "All abilities are disabled" and zero counters
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_campfire' });
    await rpc('add', { key: 'j_green_joker' });
    await rpc('set', { boss: 'bl_final_heart' });
    await rpc('skip');
    await rpc('skip');
    const heartVis = visibleState(await rpc('select'));
    const debuffed = heartVis.jokers.cards.filter(j => j.state?.debuff);
    assert.ok(debuffed.length >= 1, 'Crimson Heart should debuff at least 1 joker');
    for (const dj of debuffed) {
      assert.equal(dj.value?.effect, 'All abilities are disabled');
      assert.equal(parseBalatroBotJokerTooltip(dj, `api-joker-${dj.id}`, dj.key).length, 0);
    }

    // Face-down hand cards under The Wheel must NOT expose value/rank/suit/effect
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('set', { boss: 'bl_house' });
    await rpc('skip');
    await rpc('skip');
    const houseVis = visibleState(await rpc('select'));
    assert.ok(houseVis.hand.cards.every(c => c.state?.hidden === true && !('value' in c)));

    // Verify adaptLiveState succeeds with recoverCounters:true on a real active state
    await rpc('menu');
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await rpc('add', { key: 'j_green_joker' });
    const selVis = visibleState(await rpc('select'));
    const adapted = adaptLiveState(selVis, initialTracker('anti-leak'), { phaseA: { arm: 'A2-2b', recoverCounters: true, structuredSwaps: true, shop2B: true } });
    assert.equal(adapted.state.observed.jokers.value[0].counters.greenMult.value, 0);
  } finally {
    await server.stop();
  }
});

test('Non-debug Jackdaw server rejects debug add/set endpoints', async () => {
  const port = 12401;
  const server = await startJackdawServer({ port, debug: false });
  const rpc = makeDebugRpc(port);
  try {
    await rpc('start', { deck: 'BLUE', stake: 'WHITE', seed: 'FR268GA8' });
    await assert.rejects(rpc('add', { key: 'j_joker' }), /not found|-32601/i);
    await assert.rejects(rpc('set', { money: 999 }), /not found|-32601/i);
    // Also verify readOnly openPrivateGame rejects mutations
    const ro = openPrivateGame({ readOnly: true, port, backend: 'jackdaw' });
    assert.equal((await ro('health')).status, 'ok');
    await assert.rejects(ro('start', {}), /fuera del modo/);
  } finally {
    await server.stop();
  }
});
