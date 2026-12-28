import assert from 'node:assert/strict';
import test from 'node:test';
import {
  planInRoundDeckTarotUse,
  planSafeConsumableUse,
  planShopConsumableCleanup,
} from './consumables.mjs';
import { advanceTracker, assertDecision, initialTracker } from './session.mjs';
import {
  consultSweepShop,
  isDirectlyUsableShopConsumable,
  mapAdvisorShopAction,
  pickDeterministicPack,
} from './sweep.mjs';

test('BUG-02: native buy({card, use:true}) bypasses consumables_full on patched bridge and advances tracker counters', async () => {
  const pluto = { id: 3023, set: 'PLANET', key: 'c_pluto', label: 'Pluto', cost: { buy: 3 } };
  const hermit = { id: 3024, set: 'TAROT', key: 'c_hermit', label: 'The Hermit', cost: { buy: 3 } };
  const empress = { id: 3025, set: 'TAROT', key: 'c_empress', label: 'The Empress', cost: { buy: 3 } };
  const vis = {
    state: 'SHOP',
    ante_num: 8,
    round_num: 23,
    money: 24,
    round: { reroll_cost: 5 },
    jokers: { limit: 5, count: 5, cards: [{ id: 1, key: 'j_joker', modifier: {} }] },
    consumables: {
      limit: 2,
      count: 2,
      cards: [
        { id: 10, set: 'TAROT', key: 'c_death', label: 'Death', cost: { sell: 1 } },
        { id: 11, set: 'TAROT', key: 'c_world', label: 'The World', cost: { sell: 1 } },
      ],
    },
    shop: { count: 3, cards: [pluto, hermit, empress] },
  };

  assert.equal(isDirectlyUsableShopConsumable(pluto, vis), true);
  assert.equal(isDirectlyUsableShopConsumable(hermit, vis), true);
  assert.equal(isDirectlyUsableShopConsumable(empress, vis), false);

  const plutoAdvice = { status: 'ready', action: { kind: 'buy_use', method: 'buy', area: 'card', id: 3023 } };
  let calls = 0;
  const advisor = { async consult() { calls++; return plutoAdvice; } };
  const res = await consultSweepShop(advisor, vis, {}, undefined, undefined, {
    bridgeSupportsDirectBuyUse: true,
    bridgeSupportsConsumableSell: true,
    bridgeSupportsNegativeFullSlot: true,
  });
  assert.equal(calls, 1);
  assert.equal(res.blocked, null);
  assert.equal(res.blockedBy, null);

  const mapped = mapAdvisorShopAction(res.advice, vis, { bridgeSupportsDirectBuyUse: true });
  assert.deepEqual(mapped, { method: 'buy', params: { card: 0, use: true }, followUpUse: false });

  // Tracker counts direct buy+use for both Planet (planetsUsed) and Tarot (tarotsUsed).
  const t0 = initialTracker('bug02-test');
  const t1 = advanceTracker(t0, vis, { method: 'buy', params: { card: 0, use: true } });
  assert.deepEqual(t1.planetsUsed, ['c_pluto']);
  const t2 = advanceTracker(t1, vis, { method: 'buy', params: { card: 1, use: true } });
  assert.equal(t2.tarotsUsed, 1);
});

test('BUG-02: planSafeConsumableUse respects Perkeo/Observatory; proactive in-round use & shop cleanup clear stuck tarots', () => {
  // Perkeo keeps last copyable consumable in SHOP
  assert.equal(planSafeConsumableUse({
    state: 'SHOP',
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_perkeo' }] },
    consumables: { limit: 2, cards: [{ id: 10, set: 'PLANET', key: 'c_pluto' }] },
  }), null);

  // Observatory preserves Planets
  assert.equal(planSafeConsumableUse({
    state: 'SHOP',
    used_vouchers: { v_observatory: '' },
    jokers: { limit: 5, cards: [] },
    consumables: { limit: 2, cards: [{ id: 10, set: 'PLANET', key: 'c_pluto' }] },
  }), null);

  // Stuck The Devil in SELECTING_HAND is proactively used on plain low held card
  const devilVis = {
    state: 'SELECTING_HAND',
    ante_num: 3,
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_joker' }] },
    consumables: { limit: 2, count: 2, cards: [{ id: 10, set: 'TAROT', key: 'c_devil' }, { id: 11, set: 'TAROT', key: 'c_justice' }] },
    hand: {
      cards: [
        { id: 1, value: { rank: 'A', suit: 'S' }, modifier: {} },
        { id: 2, value: { rank: '3', suit: 'D' }, modifier: {} },
      ],
    },
  };
  const devilUse = planInRoundDeckTarotUse(devilVis, { method: 'play', params: { cards: [0] }, best: { scoring: ['visible-0'] } });
  assert.deepEqual(devilUse?.params, { consumable: 0, cards: [1] });

  // Shop cleanup sells dead expendable suit tarot with Campfire (and frees full tray)
  const campfireVis = {
    state: 'SHOP',
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_campfire' }] },
    hands: { Flush: { level: 1, played: 0 } },
    consumables: { limit: 2, count: 2, cards: [{ id: 10, set: 'TAROT', key: 'c_world', label: 'The World' }, { id: 11, set: 'TAROT', key: 'c_justice' }] },
  };
  const cleanup = planShopConsumableCleanup(campfireVis, { bridgeSupportsConsumableSell: true });
  assert.deepEqual(cleanup?.params, { consumable: 0 });
  assert.equal(cleanup?.method, 'sell');
});

test('BUG-04: Buffoon Pack at 5/5 picks NEGATIVE directly, sells weak joker for Blackboard x3 (FR26SN2V), and session allows sell in booster', () => {
  // 1) NEGATIVE joker in Buffoon Pack at 5/5 is picked directly without selling.
  const negPackVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    jokers: {
      limit: 5,
      count: 5,
      cards: Array.from({ length: 5 }, (_, i) => ({ id: i + 1, key: 'j_blueprint', cost: { sell: 5 } })),
    },
    pack: {
      cards: [
        { id: 90, set: 'JOKER', key: 'j_joker', modifier: {} },
        { id: 91, set: 'JOKER', key: 'j_abstract', modifier: { edition: 'NEGATIVE' } },
      ],
    },
  };
  assert.deepEqual(pickDeterministicPack(negPackVis).params, { card: 1 });

  // 2) FR26SN2V A5 R11 reproduction: 5/5 with Red Card + Business Card, Buffoon reveals Blackboard (x3) -> sells Business Card first!
  const fr26sn2vVis = {
    state: 'SMODS_BOOSTER_OPENED',
    ante_num: 5,
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 1, key: 'j_business', label: 'Business Card', cost: { sell: 2 }, modifier: {} },
        { id: 2, key: 'j_blue_joker', label: 'Blue Joker', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +100 Chips' } },
        { id: 3, key: 'j_red_card', label: 'Red Card', cost: { sell: 2 }, modifier: {}, value: { effect: 'Currently +30 Mult' } },
        { id: 4, key: 'j_mystic_summit', label: 'Mystic Summit', cost: { sell: 2 }, modifier: {} },
        { id: 5, key: 'j_fortune_teller', label: 'Fortune Teller', cost: { sell: 3 }, modifier: {}, value: { effect: 'Currently +12 Mult' } },
      ],
    },
    pack: {
      cards: [
        { id: 100, set: 'JOKER', key: 'j_blackboard', label: 'Blackboard', modifier: {} },
        { id: 101, set: 'JOKER', key: 'j_greedy_joker', label: 'Greedy Joker', modifier: {} },
      ],
    },
  };
  const step1 = pickDeterministicPack(fr26sn2vVis);
  assert.equal(step1.method, 'sell');
  assert.deepEqual(step1.params, { joker: 0 });
  assertDecision(fr26sn2vVis, step1);

  // Next tick after selling Business Card (4/5): picks Blackboard!
  const afterSell = {
    ...fr26sn2vVis,
    jokers: { limit: 5, count: 4, cards: fr26sn2vVis.jokers.cards.slice(1) },
  };
  const step2 = pickDeterministicPack(afterSell);
  assert.equal(step2.method, 'pack');
  assert.deepEqual(step2.params, { card: 0 });

  // 3) 5/5 with 0 Uncommons: Baseball Card in Buffoon Pack does NOT trigger a swap!
  const baseballPackVis = {
    ...fr26sn2vVis,
    jokers: {
      limit: 5,
      count: 5,
      cards: [
        { id: 1, key: 'j_ice_cream', cost: { sell: 2 }, modifier: {} },
        { id: 2, key: 'j_gros_michel', cost: { sell: 2 }, modifier: {} },
        { id: 3, key: 'j_supernova', cost: { sell: 2 }, modifier: {} },
        { id: 4, key: 'j_photograph', cost: { sell: 2 }, modifier: {} },
        { id: 5, key: 'j_baron', cost: { sell: 4 }, modifier: {} },
      ],
    },
    pack: { cards: [{ id: 102, set: 'JOKER', key: 'j_baseball', label: 'Baseball Card', modifier: {} }] },
  };
  assert.deepEqual(pickDeterministicPack(baseballPackVis).params, { skip: true });
});
