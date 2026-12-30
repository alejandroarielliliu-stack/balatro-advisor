import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { adaptLiveState, visibleState } from './advice.mjs';
import { chooseHand, observedMouthLock, pilotEstimateScore } from './choose_hand.mjs';
import { planInRoundScoringConsumable, planSafeConsumableUse } from './consumables.mjs';
import { applyJokerOrderToVisible, planJokerOrder, planPreBlindJokerOrder } from './joker_order.mjs';
import { createPilotEfhiiiEvaluator } from './pilot_efhiii.mjs';
import { assertJournalPort, autoChooseCelestial, buildCheckpointBrief, compactView, isImmediatelyUsableInShop } from './live_step.mjs';
import { openPrivateGame, parsePort, resetToMenu } from './private_game.mjs';
import { runSweep } from './run_sweep.mjs';
import { advanceTracker, initialTracker, readJournal } from './session.mjs';
import { deckTrackingModeOf, syncDeckFromBetweenRoundMultiset } from './deck-tracker.mjs';
import { consultSweepShop, mapAdvisorShopAction, pickDeterministicPack, renderSweepReport, resolveSurplusCompareFallback, summarizeSweepRun } from './sweep.mjs';
import { enrichComparison, renderExAnteTriage } from './triage.mjs';

const p01Journal = 'audit/live-policy/resultados/lote-01/lote01-p01/journal.jsonl';
const p01Compare = 'audit/live-policy/resultados/lote-01/lote01-p01/comparison.json';
const p02Journal = 'audit/live-policy/resultados/lote-01/lote01-p02/journal.jsonl';

test('chooseHand reduce HAND_REVIEW >95% sobre los diarios reales p01 y p02 sin errores de adaptador', () => {
  assert.ok(existsSync(p01Journal) && existsSync(p02Journal));
  for (const [path, maxReviews] of [[p01Journal, 2], [p02Journal, 1]]) {
    const rows = readFileSync(path, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
    const handIntents = rows.filter(r => r.type === 'intent' && r.origin === 'manual' && r.visible?.state === 'SELECTING_HAND');
    assert.ok(handIntents.length >= 60);
    let reviews = 0;
    for (const r of handIntents) {
      const adapted = adaptLiveState(r.visible, r.tracker);
      const ch = chooseHand(r.visible, adapted);
      assert.ok(['play', 'discard'].includes(ch.method));
      assert.ok(ch.params.cards.length >= 1 && ch.params.cards.length <= 5);
      if (ch.needsReview) reviews++;
    }
    assert.ok(reviews <= maxReviews, `${path}: expected <= ${maxReviews} reviews, got ${reviews}`);
  }
});

test('pilotEstimateScore acierta la mano final exacta de Crimson Heart en p01 (502,980 chips)', () => {
  const rows = readFileSync(p01Journal, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
  const row308 = rows.find(r => r.type === 'intent' && r.id === 308);
  const applied308 = rows.find(r => r.type === 'applied' && r.id === 308);
  assert.ok(row308 && applied308);
  const toCard = (c, i) => ({
    instanceId: 'v-' + i,
    rank: c.value.rank === 'T' ? '10' : c.value.rank,
    suit: c.value.suit,
    edition: (c.modifier?.edition ?? 'base').toLowerCase() === 'holo' ? 'holographic' : (c.modifier?.edition ?? 'base').toLowerCase(),
    enhancement: (c.modifier?.enhancement ?? 'none').toLowerCase(),
    seal: (c.modifier?.seal ?? 'none').toLowerCase(),
    extraChips: 0,
    debuff: Boolean(c.state?.debuff),
  });
  const cards = row308.visible.hand.cards.map(toCard);
  const idxs = new Set(row308.decision.params.cards);
  const est = pilotEstimateScore(
    cards.filter((_, i) => idxs.has(i)),
    cards.filter((_, i) => !idxs.has(i)),
    row308.visible,
    'Crimson Heart',
    [],
  );
  assert.equal(est.score, applied308.scoreDelta);
  assert.equal(est.score, 502980);
});

test('chooseHand preserva Blue Seal y evita romper Glass si otra mano ya cierra la ciega', () => {
  const baseHands = {
    'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
    Pair: { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 },
    'Two Pair': { level: 10, chips: 200, mult: 11, played: 20, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };
  const visible = {
    state: 'SELECTING_HAND', ante_num: 4, round_num: 10, won: false, money: 25, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 4, discards_left: 2, chips: 0, hands_played: 0, discards_used: 0 },
    blinds: { small: { status: 'CURRENT', type: 'SMALL', name: 'Small Blind', score: 2000 } },
    hand: {
      highlighted_limit: 5,
      cards: [
        { id: 1, value: { rank: 'K', suit: 'S' }, modifier: { enhancement: 'GLASS' } },
        { id: 2, value: { rank: 'K', suit: 'H' }, modifier: {} },
        { id: 3, value: { rank: '9', suit: 'D' }, modifier: {} },
        { id: 4, value: { rank: '9', suit: 'C' }, modifier: {} },
        { id: 5, value: { rank: '7', suit: 'S' }, modifier: {} },
        { id: 6, value: { rank: '7', suit: 'H' }, modifier: {} },
        { id: 7, value: { rank: '6', suit: 'S' }, modifier: { seal: 'BLUE' } },
      ],
    },
    jokers: { limit: 5, cards: [{ id: 50, key: 'j_space', value: { effect: '1 in 4 chance' }, modifier: {}, state: {} }] },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    hands: baseHands,
  };
  const ch = chooseHand(visible, null);
  assert.equal(ch.method, 'play');
  assert.equal(ch.needsReview, false);
  // Must play 9-9-7-7 (indices 2,3,4,5) instead of risking K[glass] (0) or playing 6S[blue seal] (6).
  assert.ok(!ch.params.cards.includes(0), 'No debe arriesgar Glass si otro Two Pair ya gana.');
  assert.ok(!ch.params.cards.includes(6), 'Debe retener Blue Seal en mano al cerrar.');
});

test('triage.mjs agrupa bucles repetitivos, deduplica limitaciones y separa estrictamente ex-ante de ex-post', () => {
  const report = JSON.parse(readFileSync(p01Compare, 'utf8'));
  const analysis = enrichComparison(report, p01Journal);
  const md = renderExAnteTriage(analysis);

  assert.equal(analysis.sharedLimitations.length, 5);
  assert.equal(analysis.trueDiffs, 53);
  // Collapses 53 true diffs (including 11x Spectral Pack + 9x final shop rerolls) into <= 26 clusters.
  assert.ok(analysis.trueDiffClusters.length <= 26, `Got ${analysis.trueDiffClusters.length} clusters`);
  // Verify Ante 8 R21 Spectral Pack loop (#264..#270) collapsed into 1 single cluster of 7 steps.
  const a8Spectral = analysis.trueDiffClusters.find(c => c.ante === 8 && c.ids.includes(264));
  assert.ok(a8Spectral);
  assert.equal(a8Spectral.count, 7);

  // Triage Markdown must be drastically smaller than old comparison.md + analysis.json (234 KB -> < 28 KB).
  const bytes = Buffer.byteLength(md, 'utf8');
  assert.ok(bytes < 28_000, `triage.md too large: ${bytes} bytes`);

  // Strictly ex-ante check: before the quarantined appendix divider, final outcome ("Desenlace observado: **won**") must not appear.
  const [exAntePart, exPostPart] = md.split('## 5. Apéndice Cuarentenado');
  assert.ok(exAntePart && exPostPart);
  assert.ok(!/Desenlace observado|STATE=WON|\*\*won\*\*/i.test(exAntePart));
  assert.match(exPostPart, /\*\*won\*\*/);
});

test('live_step.mjs helpers: buildCheckpointBrief, compactView slim, autoChooseCelestial e isImmediatelyUsableInShop', () => {
  const brief = buildCheckpointBrief(p01Journal, { plan: 'Two Pair L22 + Steel', stopAnte: 5 });
  assert.ok(Buffer.byteLength(brief, 'utf8') < 2200);
  assert.match(brief, /TELEMETRY:/);
  assert.match(brief, /DECK_MODS:/);
  assert.match(brief, /INHERITED_PLAN: Two Pair L22 \+ Steel/);
  assert.ok(!/advisorAction|advisorReason|run-diagnosis/i.test(brief), 'Checkpoint brief nunca debe filtrar salida del Advisor.');

  // Slim mode omits static effect text for previously owned jokers but keeps dynamic "(Currently ...)"
  const rows = readFileSync(p01Journal, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
  const shopRow = rows.find(r => r.type === 'intent' && r.id === 108);
  const fullText = compactView(shopRow.visible, { slim: false });
  const slimText = compactView(shopRow.visible, { slim: true, prevVisible: shopRow.visible });
  assert.ok(slimText.length < fullText.length, 'slim view debe ser más corta que full view.');
  assert.match(slimText, /\(Currently \+9\)/);
  assert.ok(!slimText.includes('Earn $4 at end of round'));

  // autoChooseCelestial picks Uranus with Telescope
  const celestialVis = {
    state: 'SMODS_BOOSTER_OPENED',
    used_vouchers: { v_telescope: true },
    hands: { 'Two Pair': { level: 5, played: 14 }, Pair: { level: 1, played: 1 } },
    pack: {
      cards: [
        { key: 'c_mercury', label: 'Mercury', set: 'PLANET' },
        { key: 'c_uranus', label: 'Uranus', set: 'PLANET' },
      ],
    },
  };
  const autoPick = autoChooseCelestial(celestialVis);
  assert.deepEqual(autoPick?.params, { card: 1 });
  assert.equal(autoChooseCelestial({ ...celestialVis, used_vouchers: {}, hands: { Pair: { level: 1, played: 1 } } }), null);

  assert.equal(isImmediatelyUsableInShop({ set: 'PLANET', key: 'c_uranus' }), true);
  assert.equal(isImmediatelyUsableInShop({ set: 'TAROT', key: 'c_hermit' }), true);
  assert.equal(isImmediatelyUsableInShop({ set: 'TAROT', key: 'c_chariot' }), false);
});

test('sweep.mjs helpers: mapAdvisorShopAction, pickDeterministicPack y renderSweepReport', () => {
  const shopVis = {
    state: 'SHOP', money: 20, round: { reroll_cost: 5 },
    shop: { cards: [{ id: 10, key: 'c_uranus', cost: { buy: 3 } }, { id: 11, key: 'j_mad', cost: { buy: 4 } }] },
    vouchers: { cards: [{ id: 20, key: 'v_telescope', cost: { buy: 10 } }] },
    packs: { cards: [{ id: 30, key: 'p_arcana_normal_1', cost: { buy: 4 } }] },
    jokers: { limit: 5, cards: [{ id: 40, key: 'j_popcorn', cost: { sell: 2 } }] },
  };
  assert.deepEqual(mapAdvisorShopAction({ status: 'ready', action: { kind: 'buy_use', method: 'buy', area: 'card', id: 10 } }, shopVis),
    { method: 'buy', params: { card: 0 }, followUpUse: true });
  assert.deepEqual(mapAdvisorShopAction({ status: 'ready', action: { kind: 'buy_voucher', method: 'buy', area: 'voucher', id: 20 } }, shopVis),
    { method: 'buy', params: { voucher: 0 }, followUpUse: false });
  assert.deepEqual(mapAdvisorShopAction({ status: 'ready', action: { kind: 'sell_joker', method: 'sell', area: 'joker', id: 40 } }, shopVis),
    { method: 'sell', params: { joker: 0 }, followUpUse: false });
  assert.equal(mapAdvisorShopAction({ status: 'ready', action: { kind: 'compare', method: null } }, shopVis), null);
  assert.equal(mapAdvisorShopAction({ status: 'ready', action: { kind: 'buy_voucher', method: 'buy', area: 'voucher', id: 20 } }, { ...shopVis, money: 5 }), null);

  // Pack picker: Blue Seal in Standard Pack -> take; plain cards -> skip
  const stdBlue = pickDeterministicPack({
    pack: { cards: [{ set: 'DEFAULT', modifier: {} }, { set: 'ENHANCED', modifier: { seal: 'BLUE' } }] },
    hand: { cards: [] },
  });
  assert.deepEqual(stdBlue.params, { card: 1 });
  const stdPlain = pickDeterministicPack({
    pack: { cards: [{ set: 'DEFAULT', modifier: {} }, { set: 'DEFAULT', modifier: {} }] },
    hand: { cards: [] },
  });
  assert.deepEqual(stdPlain.params, { skip: true });

  // Hand-targeting Spectral (c_deja_vu) must pass `targets`, never `cards`.
  const specDejaVu = pickDeterministicPack({
    pack: { cards: [{ set: 'SPECTRAL', key: 'c_deja_vu' }] },
    hand: { cards: [{ value: { rank: 'K', suit: 'S' }, modifier: {} }, { value: { rank: '2', suit: 'H' }, modifier: {} }] },
  });
  assert.deepEqual(specDejaVu.params, { card: 0, targets: [0] });

  // Surplus compare tie-breaker selects affordable joker inside surplus while ignoring credit_card.
  const surplusPick = resolveSurplusCompareFallback(
    { action: { kind: 'compare' }, advice: { shop: { title: 'Aprovecha el excedente sobre el interés' } } },
    {
      money: 43, used_vouchers: {}, round: { reroll_cost: 5 },
      jokers: { limit: 5, cards: [{ key: 'j_shortcut' }] },
      shop: { cards: [{ set: 'JOKER', key: 'j_credit_card', cost: { buy: 1 } }, { set: 'JOKER', key: 'j_abstract', cost: { buy: 4 } }] },
      packs: { cards: [] },
    },
  );
  assert.deepEqual(surplusPick?.params, { card: 1 });

  // Surplus fallback skips Buffoon when full, skips late Spectral when full, and skips flat jokers with Stencil.
  const surplusFullBuf = resolveSurplusCompareFallback(
    { action: { kind: 'compare' }, advice: { shop: { title: 'Aprovecha el excedente sobre el interés' } } },
    {
      ante_num: 7, money: 45, used_vouchers: {}, round: { reroll_cost: 5 },
      jokers: { limit: 5, cards: [{ key: 'j_a' }, { key: 'j_b' }, { key: 'j_c' }, { key: 'j_d' }, { key: 'j_e' }] },
      shop: { cards: [{ set: 'JOKER', key: 'j_jolly', cost: { buy: 3 } }] },
      packs: { cards: [{ key: 'p_buffoon_normal_1', cost: { buy: 4 } }, { key: 'p_spectral_normal_1', cost: { buy: 4 } }] },
    },
  );
  assert.equal(surplusFullBuf?.method, 'reroll');

  const surplusStencil = resolveSurplusCompareFallback(
    { action: { kind: 'compare' }, advice: { shop: { title: 'Aprovecha el excedente sobre el interés' } } },
    {
      ante_num: 3, money: 42, used_vouchers: {}, round: { reroll_cost: 5 },
      jokers: { limit: 5, cards: [{ key: 'j_stencil' }] },
      shop: { cards: [{ set: 'JOKER', key: 'j_jolly', cost: { buy: 3 } }] },
      packs: { cards: [] },
    },
  );
  assert.equal(surplusStencil?.method, 'reroll');

  // Report rendering
  const sum = summarizeSweepRun({
    runId: 'sweep-01', seed: 'LIVE1A01', profile: { deck: 'BLUE', stake: 'WHITE' },
    outcome: 'won', finalAnte: 9, finalRound: 24, finalMoney: 15, finalJokers: ['j_mad'],
    decisions: [{ phase: 'SHOP' }, { phase: 'BLIND_SELECT' }],
    hands: { total: 40, efhiii: 15, heuristic: 25 },
    anomalies: [{ kind: 'excess_cash_hold', step: 50, ante: 4, money: 42, detail: 'hold con $42' }],
    elapsedSec: 12.3,
  });
  const md = renderSweepReport({ startedAt: '2026-12-20T00:00:00Z', deck: 'BLUE', stake: 'WHITE', runs: [sum] });
  assert.match(md, /Victorias: \*\*1\/1\*\*/);
  assert.match(md, /excess_cash_hold/);
});

test('chooseHand descarta cartas ocultas en The House y no bloquea descartes con Banner cuando va por debajo de ritmo', () => {
  const baseHands = {
    'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
    Pair: { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 },
    'Two Pair': { level: 1, chips: 20, mult: 2, played: 0, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };
  const hiddenCards = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, state: { hidden: true } }));
  const theHouse = {
    state: 'SELECTING_HAND', ante_num: 3, round_num: 9, won: false, money: 30, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, hands_played: 0, discards_used: 0 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The House', score: 5600 } },
    hand: { highlighted_limit: 5, cards: hiddenCards },
    jokers: { limit: 5, cards: [] },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    hands: baseHands,
  };
  const chHouse = chooseHand(theHouse, null);
  assert.equal(chHouse.method, 'discard');
  assert.deepEqual(chHouse.params.cards, [0, 1, 2, 3, 4]);
  assert.equal(chHouse.needsReview, false);

  const chHouseNoDiscards = chooseHand({ ...theHouse, round: { ...theHouse.round, discards_left: 0 } }, null);
  assert.equal(chHouseNoDiscards.method, 'play');
  assert.equal(chHouseNoDiscards.needsReview, true);

  // Banner with weak High Card (105 chips vs need 600 / 2 hands = 300 pace) must allow discarding instead of dying.
  const bannerWeak = {
    state: 'SELECTING_HAND', ante_num: 1, round_num: 3, won: false, money: 10, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 2, discards_left: 3, chips: 0, hands_played: 3, discards_used: 0 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Pillar', score: 600 } },
    hand: {
      highlighted_limit: 5,
      cards: [
        { id: 1, value: { rank: 'K', suit: 'S' }, modifier: {} },
        { id: 2, value: { rank: '9', suit: 'S' }, modifier: {} },
        { id: 3, value: { rank: '7', suit: 'S' }, modifier: {} },
        { id: 4, value: { rank: '4', suit: 'S' }, modifier: {} },
        { id: 5, value: { rank: '2', suit: 'H' }, modifier: {} },
        { id: 6, value: { rank: '5', suit: 'C' }, modifier: {} },
        { id: 7, value: { rank: '8', suit: 'D' }, modifier: {} },
        { id: 8, value: { rank: 'J', suit: 'H' }, modifier: {} },
      ],
    },
    jokers: { limit: 5, cards: [{ id: 90, key: 'j_banner', value: { effect: '+30 Chips for each remaining discard' }, modifier: {}, state: {} }] },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    hands: baseHands,
  };
  const chBanner = chooseHand(bannerWeak, null);
  assert.equal(chBanner.method, 'discard');

  // Ride the Bus avoids playing face-card Pair when a non-face play is close enough (preserves +Mult scaling).
  const busHand = {
    ...bannerWeak,
    round: { hands_left: 4, discards_left: 0, chips: 0, hands_played: 1, discards_used: 3 },
    blinds: { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: 1200 } },
    hand: {
      highlighted_limit: 5,
      cards: [
        { id: 1, value: { rank: 'Q', suit: 'S' }, modifier: {} },
        { id: 2, value: { rank: 'Q', suit: 'H' }, modifier: {} },
        { id: 3, value: { rank: '9', suit: 'S' }, modifier: {} },
        { id: 4, value: { rank: '9', suit: 'D' }, modifier: {} },
        { id: 5, value: { rank: '6', suit: 'C' }, modifier: {} },
        { id: 6, value: { rank: '4', suit: 'H' }, modifier: {} },
        { id: 7, value: { rank: '3', suit: 'S' }, modifier: {} },
        { id: 8, value: { rank: '2', suit: 'D' }, modifier: {} },
      ],
    },
    jokers: { limit: 5, cards: [{ id: 91, key: 'j_ride_the_bus', value: { effect: '+1 Mult per consecutive hand without scoring face card (Currently +6 Mult)' }, modifier: {}, state: {} }] },
  };
  const chBus = chooseHand(busHand, null);
  assert.equal(chBus.method, 'play');
  assert.equal(chBus.best.hand, 'pair');
  assert.ok(!chBus.best.scoring.some(id => id.startsWith('Q')), 'No debe puntuar Reinas con Ride the Bus si hay pareja 9-9.');

  // The Mouth Hand 1 (non-lethal Full House vs Two Pair): never locks into unrepeatable Full House.
  const mouthHand = {
    ...bannerWeak,
    round: { hands_left: 5, discards_left: 0, chips: 0, hands_played: 0, discards_used: 3 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Mouth', score: 1600 } },
    hand: {
      highlighted_limit: 5,
      cards: [
        { id: 1, value: { rank: 'K', suit: 'S' }, modifier: {} },
        { id: 2, value: { rank: 'K', suit: 'H' }, modifier: {} },
        { id: 3, value: { rank: 'K', suit: 'D' }, modifier: {} },
        { id: 4, value: { rank: '9', suit: 'S' }, modifier: {} },
        { id: 5, value: { rank: '9', suit: 'C' }, modifier: {} },
        { id: 6, value: { rank: '4', suit: 'H' }, modifier: {} },
        { id: 7, value: { rank: '3', suit: 'S' }, modifier: {} },
        { id: 8, value: { rank: '2', suit: 'D' }, modifier: {} },
      ],
    },
    jokers: { limit: 5, cards: [] },
  };
  const chMouth = chooseHand(mouthHand, null);
  assert.equal(chMouth.method, 'play');
  assert.notEqual(chMouth.best.hand, 'full_house', 'En The Mouth mano 1 sin matar la ciega no debe fijar Full House.');
});

test('Puerto privado validado, diarios históricos y límite de solo lectura', async () => {
  assert.equal(parsePort(), 12346);
  for (const n of [1, 12347, 12348, 65535]) assert.equal(parsePort(String(n)), n);
  for (const bad of [0, -1, 65536, 1.1, '', '1e4', '0x303a', '12347/', '12347 -Action stop', null, false, [12346]]) {
    assert.throws(() => openPrivateGame({ port: bad }), /--port/);
  }
  assertJournalPort({}, 12346);
  assertJournalPort({ port: 12347 }, '12347');
  assert.throws(() => assertJournalPort({}, 12347), /--port 12346/);
  assert.throws(() => assertJournalPort({ port: 12348 }), /--port 12348/);
  // La denegación ocurre antes de cualquier consulta al lanzador o al juego.
  await assert.rejects(openPrivateGame({ port: 12347 })('play'), /fuera del modo/);
  await assert.rejects(openPrivateGame({ port: 12348, readOnly: false })('load'), /fuera del modo/);
});

test('Tres clientes concurrentes aíslan sus RPC, verificaciones de propietario y regreso al menú sin juego real', async t => {
  const checks = [];
  t.mock.method(childProcess, 'execFileSync', (name, args) => {
    assert.equal(name, 'powershell.exe');
    const arg = key => args[args.indexOf(key) + 1];
    checks.push([Number(arg('-Port')), arg('-Action'), args.includes('-Method') && arg('-Method')]);
    return '';
  });
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const { id, method } = JSON.parse(body);
    return { ok: true, json: async () => ({ id, result: { url, method } }) };
  });
  // Actualizar también el import con nombre de private_game.mjs.
  syncBuiltinESMExports();
  try {
    await Promise.all([12346, 12347, 12348].map(async port => {
      const rpc = openPrivateGame(port === 12346 ? {} : { port });
      for (const method of ['health', 'gamestate']) {
        assert.deepEqual(await rpc(method), { url: `http://127.0.0.1:${port}/`, method });
      }
      resetToMenu(port);
      assert.deepEqual(checks.filter(([p]) => p === port), [[port, 'verify', false], [port, 'rpc', 'menu']]);
    }));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('run_sweep propaga un mismo puerto y solo cierra la instancia que inició, incluso tras fallo', () => {
  const base = ['--seeds', 'A,B', '--output', 'simulado'];
  for (const [extra, port] of [[[], 12346], [['--port', '12347'], 12347], [['--port=12348'], 12348]]) {
    const calls = [];
    const args = [...base, ...extra];
    const control = (action, n, owner) => calls.push({ action, n, owner });
    let forwarded;
    assert.throws(() => runSweep(args, control, (_, argv) => {
      forwarded = argv;
      throw Error('interrupción simulada');
    }), /interrupción simulada/);
    assert.deepEqual(forwarded, ['audit/live-policy/sweep.mjs', ...args]);
    assert.deepEqual(calls.map(c => [c.action, c.n]), [['start', port], ['stop', port]]);
    assert.equal(calls[0].owner[0], '-RunId');
    assert.ok(calls[0].owner[1]);
    assert.deepEqual(calls[1].owner, calls[0].owner);
  }
  const actions = [];
  const busy = action => { actions.push(action); throw Error('ocupado'); };
  assert.throws(() => runSweep([...base, '--port', '0'], busy, assert.fail), /--port/);
  assert.throws(() => runSweep([...base, '--port', '12347'], busy, assert.fail), /ocupado/);
  assert.deepEqual(actions, ['start']);
});

const lote04 = n => readJournal(`audit/live-policy/resultados/lote-04/sweep-v3/lote04-p0${n}/journal.jsonl`).rows;
const intent = (rows, id) => rows.find(row => row.type === 'intent' && row.id === id);

test('lote04-p01 reconsulta una sola vez ante los cuatro buy_use con 2/2 sin tocar consumibles propios', async () => {
  const rows = lote04(1);
  for (const id of [75, 89, 126, 134]) {
    const { visible, tracker } = intent(rows, id);
    const original = structuredClone(visible);
    const blocked = rows.find(row => row.type === 'shop_advice' && row.id === id);
    assert.equal(blocked.action.kind, 'buy_use');
    assert.equal(visible.consumables.cards.length, 2);
    assert.equal(mapAdvisorShopAction(blocked, visible), null);
    let calls = 0;
    const advisor = { async consult(v, t) {
      assert.equal(t, tracker);
      if (++calls === 1) return blocked;
      assert.deepEqual(v.consumables, original.consumables);
      assert.equal(v.shop.count, v.shop.cards.length);
      assert.ok(v.shop.cards.every(c => !['PLANET', 'TAROT', 'SPECTRAL'].includes(c.set)));
      return { status: 'ready', action: { kind: 'reroll', method: 'reroll' } };
    } };
    const result = await consultSweepShop(advisor, visible, tracker);
    assert.equal(calls, 2);
    assert.equal(result.blocked, blocked);
    assert.equal(mapAdvisorShopAction(result.advice, visible)?.method, 'reroll');
    assert.deepEqual(visible, original);
  }
});

test('buy_use conserva el índice real de la tienda al filtrar y sigue comprando y usando con 1/2', async () => {
  const shop = { cards: [{ id: 1, set: 'PLANET' }, { id: 2, set: 'DEFAULT' }, { id: 3, set: 'ENHANCED' }] };
  const visible = { shop, money: 15, consumables: { cards: [{ id: 4 }, { id: 5 }], limit: 2 } };
  const offer = { status: 'ready', action: { kind: 'buy_use', method: 'buy', area: 'card', id: 1 } };
  let calls = 0;
  const advisor = { async consult(v) {
    calls++;
    if (v.shop.cards[0].id === 1) return offer;
    assert.deepEqual(v.shop.cards.map(c => c.id), [2, 3]);
    return { status: 'ready', action: { kind: 'buy', method: 'buy', area: 'card', id: 3 } };
  } };
  const full = await consultSweepShop(advisor, visible, {});
  assert.deepEqual(mapAdvisorShopAction(full.advice, visible), { method: 'buy', params: { card: 2 }, followUpUse: false });
  visible.consumables.cards.pop();
  const free = await consultSweepShop(advisor, visible, {});
  assert.equal(free.blocked, null);
  assert.deepEqual(mapAdvisorShopAction(free.advice, visible), { method: 'buy', params: { card: 0 }, followUpUse: true });
  assert.equal(calls, 3);
});

test('lote04-p02 con The Mouth busca escalera antes de fijar el tipo y respeta un cierre visible', () => {
  const rows = lote04(2);
  const { visible, tracker } = intent(rows, 30);
  const draw = chooseHand(visible, adaptLiveState(visible, tracker));
  assert.equal(draw.method, 'discard');
  // 10, 9 y 7 con Crazy Joker y Seltzer. Aún no hay mano fijada.
  assert.deepEqual(draw.params.cards.toSorted((a, b) => a - b), [0, 3, 5, 6, 7]);
  const straight = '56789'.split('').map((rank, i) => ({ id: i + 1, value: { rank, suit: i % 2 ? 'H' : 'D' } }));
  const made = chooseHand({ ...visible, hand: { cards: straight } }, null);
  assert.equal(made.method, 'play');
  assert.equal(made.best.hand, 'straight');
  assert.equal(made.best.score, 1600);
  const last = intent(rows, 33);
  const opening = chooseHand(last.visible, adaptLiveState(last.visible, last.tracker));
  assert.equal(opening.method, 'play');
  assert.equal(opening.best.hand, 'two_pair');
});

test('The Mouth recuerda el primer tipo puntuable tras una mano sin puntos y olvida el bloqueo al cambiar de ronda', () => {
  const rows = lote04(2);
  const first = intent(rows, 34).visible;
  const lock = observedMouthLock(first);
  assert.equal(lock, 'Three of a Kind');
  const cycle = chooseHand(first, null, lock);
  assert.equal(cycle.method, 'play');
  assert.ok(cycle.params.cards.length > 0 && cycle.params.cards.length <= 5);
  assert.ok(cycle.params.cards.every(i => i !== 5 && i !== 6), 'Conservar ambos cincos para el trío.');
  const next = intent(rows, 35).visible;
  next.hands = Object.fromEntries(Object.entries(next.hands).reverse());
  assert.equal(observedMouthLock(next), undefined);
  assert.equal(chooseHand(next, null).needsReview, true);
  assert.equal(observedMouthLock(next, lock), lock);
  assert.equal(chooseHand(next, null, lock).best.hand, 'three_kind');
  assert.equal(observedMouthLock(intent(rows, 30).visible, lock), undefined);
});

test('The Wheel juega la pareja visible ganadora y conserva su evaluación al descartar o arriesgar la oculta', () => {
  const hidden = { state: { hidden: true } };
  for (const field of ['key', 'value', 'modifier']) {
    Object.defineProperty(hidden, field, { get: () => assert.fail('Se consultó una carta boca abajo') });
  }
  const card = (rank, suit) => ({ value: { rank, suit } });
  const visible = {
    state: 'SELECTING_HAND',
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Wheel', score: 1600 } },
    hand: { cards: [card('A', 'S'), card('5', 'S'), hidden, card('5', 'C')] },
    hands: { 'High Card': { chips: 5, mult: 1 }, Pair: { chips: 10, mult: 2 } },
    jokers: { cards: [{ key: 'j_blackboard' }] },
  };
  for (const [chips, discards, method, indices] of [
    [1560, 1, 'play', [1, 3]],
    [1500, 1, 'discard', [2]],
    [1500, 0, 'play', [1, 2, 3]],
  ]) {
    const round = { chips, hands_left: 1, discards_left: discards };
    const decision = chooseHand({ ...visible, round }, null);
    assert.equal(decision.method, method);
    assert.deepEqual(decision.params.cards, indices);
    assert.equal(decision.best.hand, 'pair');
    assert.deepEqual(decision.best.indices, [1, 3]);
    assert.equal(decision.best.score, 40, 'La carta oculta impide garantizar Blackboard.');
  }
});

test('The Mark y The Fish juegan la pareja visible suficiente sin leer el contenido de las cartas ocultas', () => {
  const rows = lote04(3);
  for (const [id, indices] of [[131, [0, 1]], [169, [0, 1]], [173, [4, 5]]]) {
    const { visible } = intent(rows, id);
    const hidden = visible.hand.cards.filter(c => c.state?.hidden);
    for (const card of hidden) {
      for (const field of ['key', 'value', 'modifier']) {
        Object.defineProperty(card, field, { get: () => assert.fail('Se consultó una carta boca abajo') });
      }
    }
    const decision = chooseHand(visible, null);
    assert.equal(decision.method, 'play');
    assert.deepEqual(decision.params.cards, indices);
    assert.equal(decision.best.hand, 'pair');
    assert.ok(decision.best.score * visible.round.hands_left >= decision.need);
    if (id !== 169) {
      assert.ok(hidden.length);
      assert.equal(decision.mode, 'hidden-hand');
      assert.equal(decision.referenceCount, 0);
    }
  }
  const blind = intent(rows, 174).visible;
  const unknown = chooseHand(blind, null);
  assert.equal(unknown.needsReview, true);
  assert.equal(unknown.best, null);
  blind.round.discards_left = 1;
  const discard = chooseHand(blind, null);
  assert.equal(discard.method, 'discard');
  assert.deepEqual(discard.params.cards, [0, 1, 2, 3, 4]);
});

test('consultSweepShop intercepta NEGATIVE con 5/5 huecos (BalatroBot buy.lua:134) y reconsulta una alternativa segura', async () => {
  const visible = {
    state: 'SHOP', money: 39, round: { reroll_cost: 6 },
    jokers: { count: 5, limit: 5, cards: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] },
    consumables: { count: 0, limit: 2, cards: [] },
    shop: {
      count: 2,
      cards: [
        { id: 337, set: 'JOKER', key: 'j_abstract', modifier: { edition: 'NEGATIVE' }, cost: { buy: 9 } },
        { id: 338, set: 'JOKER', key: 'j_raised_fist', modifier: {}, cost: { buy: 5 } },
      ],
    },
  };
  const negAdvice = { status: 'ready', action: { kind: 'buy_joker', method: 'buy', area: 'card', id: 337 } };
  assert.equal(mapAdvisorShopAction(negAdvice, visible), null);
  let calls = 0;
  const advisor = {
    async consult(v) {
      calls++;
      if (calls === 1) return negAdvice;
      assert.deepEqual(v.shop.cards.map(c => c.id), [338]);
      return { status: 'ready', action: { kind: 'reroll', method: 'reroll' } };
    },
  };
  const res = await consultSweepShop(advisor, visible, {});
  assert.equal(calls, 2);
  assert.equal(res.blocked, negAdvice);
  assert.equal(res.blockedBy, 'api_negative_full_slot');
  assert.deepEqual(mapAdvisorShopAction(res.advice, visible), { method: 'reroll', params: {}, followUpUse: false });
});

test('deck-tracker H1 reconstruye cambios deterministas y cae a unknown ante Glass/aleatoriedad/divergencia', () => {
  const baseVis = (extra = {}) => ({
    state: 'SHOP', ante_num: 2, round_num: 4, won: false, money: 20, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, reroll_cost: 5 },
    blinds: { small: { status: 'DEFEATED', score: 800 }, big: { status: 'UPCOMING', score: 1200 }, boss: { status: 'UPCOMING', name: 'The Hook', score: 1600 } },
    jokers: { limit: 5, cards: [] }, consumables: { limit: 2, cards: [] }, used_vouchers: {},
    shop: { cards: [] }, vouchers: { cards: [] }, packs: { cards: [] }, hand: { cards: [] }, pack: { cards: [] },
    hands: {
      'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
      Pair: { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 },
      'Two Pair': { level: 1, chips: 20, mult: 2, played: 0, played_this_round: 0 },
      'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
      Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
      Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
      'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
      'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
      'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
      'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
      'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
      'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
    },
    ...extra,
  });

  let tr = initialTracker('deck-test');
  tr.lastCleared = { ante: 2, kind: 'small' };
  assert.equal(deckTrackingModeOf(tr), 'unmodified_standard');

  // 1. Standard Pack adds a Blue Seal Foil 6S -> 53 cards, incremental_h1.
  tr = advanceTracker(tr, baseVis({
    state: 'SMODS_BOOSTER_OPENED',
    pack: { cards: [{ id: 161, set: 'DEFAULT', value: { rank: '6', suit: 'S' }, modifier: { seal: 'BLUE', edition: 'FOIL' } }] },
  }), { method: 'pack', params: { card: 0 } });
  assert.equal(deckTrackingModeOf(tr), 'incremental_h1');
  assert.equal(tr.deckCards.length, 53);
  assert.ok(tr.deckCards.some(c => c.instanceId === 'api-deck-161' && c.seal === 'blue' && c.edition === 'foil'));

  // 2. The Chariot turns AS into Steel; Hanged Man destroys 2C and 3D -> 51 cards.
  tr = advanceTracker(tr, baseVis({
    state: 'SMODS_BOOSTER_OPENED',
    pack: { cards: [{ id: 201, set: 'TAROT', key: 'c_chariot' }] },
    hand: { cards: [{ id: 1, set: 'DEFAULT', value: { rank: 'A', suit: 'S' }, modifier: {} }] },
  }), { method: 'pack', params: { card: 0, targets: [0] } });
  assert.equal(tr.deckCards.find(c => c.instanceId === 'AS')?.enhancement, 'steel');

  tr = advanceTracker(tr, baseVis({
    state: 'SMODS_BOOSTER_OPENED',
    pack: { cards: [{ id: 202, set: 'TAROT', key: 'c_hanged_man' }] },
    hand: { cards: [
      { id: 2, set: 'DEFAULT', value: { rank: '2', suit: 'C' }, modifier: {} },
      { id: 3, set: 'DEFAULT', value: { rank: '3', suit: 'D' }, modifier: {} },
    ] },
  }), { method: 'pack', params: { card: 0, targets: [0, 1] } });
  assert.equal(tr.deckCards.length, 51);
  assert.equal(tr.deckCards.some(c => c.rank === '2' && c.suit === 'C'), false);

  // 3. Death converts LEFT card (4H) into RIGHT card (AS Steel).
  tr = advanceTracker(tr, baseVis({
    state: 'SELECTING_HAND',
    consumables: { cards: [{ id: 203, set: 'TAROT', key: 'c_death' }] },
    hand: { cards: [
      { id: 4, set: 'DEFAULT', value: { rank: '4', suit: 'H' }, modifier: {} },
      { id: 1, set: 'ENHANCED', value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'STEEL' } },
    ] },
  }), { method: 'use', params: { consumable: 0, cards: [0, 1] } });
  assert.equal(tr.deckCards.filter(c => c.rank === 'A' && c.suit === 'S' && c.enhancement === 'steel').length, 2);

  // 4. SELECTING_HAND with duplicate Steel AS cards aligns heldCardIds to distinct deck instanceIds.
  const inRoundVis = baseVis({
    state: 'SELECTING_HAND',
    blinds: { small: { status: 'DEFEATED', score: 800 }, big: { status: 'CURRENT', score: 1200 }, boss: { status: 'UPCOMING', name: 'The Hook', score: 1600 } },
    hand: { cards: [
      { id: 1, set: 'ENHANCED', value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'STEEL' } },
      { id: 4, set: 'ENHANCED', value: { rank: 'A', suit: 'S' }, modifier: { enhancement: 'STEEL' } },
    ] },
  });
  const adapted = adaptLiveState(inRoundVis, tr);
  assert.equal(adapted.state.observed.deck.status, 'known');
  assert.equal(new Set(adapted.state.phaseData.heldCardIds.value).size, 2);

  // 5. Cryptid adds 2 exact copies -> 53 cards; Justice marks KH as Glass; playing Glass drops honestly to unknown.
  tr = advanceTracker(tr, baseVis({
    state: 'SMODS_BOOSTER_OPENED',
    pack: { cards: [{ id: 204, set: 'SPECTRAL', key: 'c_cryptid' }] },
    hand: { cards: [{ id: 161, set: 'DEFAULT', value: { rank: '6', suit: 'S' }, modifier: { seal: 'BLUE', edition: 'FOIL' } }] },
  }), { method: 'pack', params: { card: 0, targets: [0] } });
  assert.equal(tr.deckCards.length, 53);

  tr = advanceTracker(tr, baseVis({
    state: 'SMODS_BOOSTER_OPENED',
    pack: { cards: [{ id: 205, set: 'TAROT', key: 'c_justice' }] },
    hand: { cards: [{ id: 5, set: 'DEFAULT', value: { rank: 'K', suit: 'H' }, modifier: {} }] },
  }), { method: 'pack', params: { card: 0, targets: [0] } });
  assert.equal(tr.deckCards.find(c => c.rank === 'K' && c.suit === 'H')?.enhancement, 'glass');

  const trAfterGlass = advanceTracker(tr, baseVis({
    state: 'SELECTING_HAND',
    hand: { cards: [{ id: 5, set: 'ENHANCED', value: { rank: 'K', suit: 'H' }, modifier: { enhancement: 'GLASS' } }] },
  }), { method: 'play', params: { cards: [0] } });
  assert.equal(deckTrackingModeOf(trAfterGlass), 'unknown_fallback');
  assert.equal(trAfterGlass.deckUnknownReason, 'glass_card_played');

  // 6. Immolate also drops honestly to unknown.
  const trAfterImmolate = advanceTracker(tr, baseVis({
    state: 'SMODS_BOOSTER_OPENED',
    pack: { cards: [{ id: 206, set: 'SPECTRAL', key: 'c_immolate' }] },
  }), { method: 'pack', params: { card: 0 } });
  assert.equal(deckTrackingModeOf(trAfterImmolate), 'unknown_fallback');
  assert.equal(trAfterImmolate.deckUnknownReason, 'nondeterministic:c_immolate');
});

test('planJokerOrder reordena +Mult -> Poly +Mult -> xMult, Blueprint/Brainstorm, Baseball, y respeta Amber Acorn y Ceremonial Dagger', () => {
  const mkJ = (id, key, edition = 'BASE', effect = '', state = {}) => ({
    id, key, label: key, modifier: { edition }, value: { effect }, state, cost: { sell: 3 },
  });

  // 1. xMult left of +Mult and +Mult Polychrome -> reorders [Stuntman, Gros Michel, Red Card Poly, Cavendish].
  const vis1 = {
    state: 'SELECTING_HAND', money: 25, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(1, 'j_cavendish', 'BASE', 'X3 Mult'),
        mkJ(2, 'j_red_card', 'POLYCHROME', 'Currently +18 Mult'),
        mkJ(3, 'j_gros_michel', 'BASE', '+15 Mult'),
        mkJ(4, 'j_stuntman', 'BASE', '+250 Chips'),
      ],
    },
  };
  const r1 = planJokerOrder(vis1);
  assert.ok(r1);
  assert.equal(r1.method, 'rearrange');
  assert.deepEqual(r1.params.jokers, [3, 2, 1, 0]);
  // Already ordered -> returns null (no gratuitous RPC loop).
  const after1 = applyJokerOrderToVisible(vis1, r1.params.jokers);
  assert.equal(planJokerOrder(after1), null);

  // 2. Blueprint + Brainstorm chain onto Cavendish (3x Cavendish!), never copying Chicot.
  const vis2 = {
    state: 'SELECTING_HAND', money: 25, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(10, 'j_chicot', 'BASE', 'Disables Boss Blind'),
        mkJ(11, 'j_gros_michel', 'BASE', '+15 Mult'),
        mkJ(12, 'j_cavendish', 'BASE', 'X3 Mult'),
        mkJ(13, 'j_blueprint', 'BASE', 'Copies Joker to the right'),
        mkJ(14, 'j_brainstorm', 'BASE', 'Copies leftmost Joker'),
      ],
    },
  };
  const r2 = planJokerOrder(vis2);
  assert.ok(r2);
  const keys2 = applyJokerOrderToVisible(vis2, r2.params.jokers).jokers.cards.map(j => j.key);
  assert.deepEqual(keys2, ['j_blueprint', 'j_cavendish', 'j_chicot', 'j_gros_michel', 'j_brainstorm']);

  // 3. Amber Acorn / hidden joker -> strictly abstains under H1 (returns null).
  const visAmber = {
    state: 'SELECTING_HAND', money: 20, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(20, 'j_cavendish', 'BASE', '', { hidden: true }),
        mkJ(21, 'j_gros_michel', 'BASE', '', { hidden: true }),
      ],
    },
  };
  assert.equal(planJokerOrder(visAmber), null);

  // 4. Ceremonial Dagger ALWAYS stays strictly rightmost so it never eats Cavendish/Brainstorm.
  const visDagger = {
    state: 'SELECTING_HAND', money: 20, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(30, 'j_ceremonial', 'BASE', 'Currently +28 Mult'),
        mkJ(31, 'j_cavendish', 'BASE', 'X3 Mult'),
        mkJ(32, 'j_brainstorm', 'BASE', 'Copies leftmost Joker'),
      ],
    },
  };
  const rDagger = planJokerOrder(visDagger);
  assert.ok(rDagger);
  const keysDagger = applyJokerOrderToVisible(visDagger, rDagger.params.jokers).jokers.cards.map(j => j.key);
  assert.equal(keysDagger.at(-1), 'j_ceremonial', 'Ceremonial Dagger debe quedar siempre a la derecha.');
  assert.equal(keysDagger[0], 'j_cavendish', 'Brainstorm debe copiar Cavendish, nunca Ceremonial Dagger.');

  // 5. Baseball Card places non-+Mult Uncommons (e.g. Bull) after Common +Mult (Gros Michel).
  const visBaseball = {
    state: 'SELECTING_HAND', money: 20, round: { hands_left: 4, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(40, 'j_bull', 'BASE', 'Currently +40 Chips'),
        mkJ(41, 'j_gros_michel', 'BASE', '+15 Mult'),
        mkJ(42, 'j_baseball', 'BASE', 'Uncommon Jokers each give X1.5 Mult'),
      ],
    },
  };
  const rBaseball = planJokerOrder(visBaseball);
  assert.ok(rBaseball);
  const keysBaseball = applyJokerOrderToVisible(visBaseball, rBaseball.params.jokers).jokers.cards.map(j => j.key);
  assert.ok(keysBaseball.indexOf('j_gros_michel') < keysBaseball.indexOf('j_bull'));
});

test('pilot_efhiii acierta Crimson Heart #308 (502,980), scalers (Square 0/Hologram/Constellation/Observatory/Bull+Gold), The Arm y excluye The Flint', () => {
  // 1. Exact match on real Crimson Heart final hand #308 from p01 (502,980 chips).
  const rows = readFileSync(p01Journal, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
  const row308 = rows.find(r => r.type === 'intent' && r.id === 308);
  const applied308 = rows.find(r => r.type === 'applied' && r.id === 308);
  assert.ok(row308 && applied308);
  const toCard = (c, i) => ({
    instanceId: 'v-' + i,
    rank: c.value.rank === 'T' ? '10' : c.value.rank,
    suit: c.value.suit,
    edition: (c.modifier?.edition ?? 'base').toLowerCase() === 'holo' ? 'holographic' : (c.modifier?.edition ?? 'base').toLowerCase(),
    enhancement: (c.modifier?.enhancement ?? 'none').toLowerCase(),
    seal: (c.modifier?.seal ?? 'none').toLowerCase(),
    extraChips: 0,
    debuff: Boolean(c.state?.debuff),
  });
  const cards308 = row308.visible.hand.cards.map(toCard);
  const idxs308 = new Set(row308.decision.params.cards);
  const ev308 = createPilotEfhiiiEvaluator(row308.visible, { boss: 'Crimson Heart' });
  assert.ok(ev308);
  const res308 = ev308.evaluate(cards308.filter((_, i) => idxs308.has(i)), cards308.filter((_, i) => !idxs308.has(i)));
  assert.equal(res308?.score, applied308.scoreDelta);
  assert.equal(res308?.score, 502980);
  assert.equal(res308?.source, 'pilot-efhiii');

  // 2. Square (Currently 0 Chips) + Hologram X2.5 + Constellation X1.4 + Bull + Gold Seal + Observatory (Mercury held) + The Arm (-1 level).
  const hands = {
    'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
    Pair: { level: 3, chips: 40, mult: 4, played: 5, played_this_round: 0 },
    'Two Pair': { level: 1, chips: 20, mult: 2, played: 0, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };
  const vis = {
    state: 'SELECTING_HAND', money: 20, deck: 'BLUE',
    round: { hands_left: 4, discards_left: 3, chips: 0, hands_played: 0, discards_used: 0 },
    used_vouchers: { v_observatory: '' },
    consumables: { limit: 2, cards: [{ key: 'c_mercury', set: 'PLANET', state: {} }] },
    jokers: {
      limit: 5,
      cards: [
        { id: 1, key: 'j_square', modifier: {}, state: {}, cost: { sell: 2 }, value: { effect: 'Gains +4 Chips if played hand has exactly 4 cards (Currently 0 Chips)' } },
        { id: 2, key: 'j_bull', modifier: {}, state: {}, cost: { sell: 3 }, value: { effect: '+2 Chips for each $1 you have (Currently +40 Chips)' } },
        { id: 3, key: 'j_hologram', modifier: {}, state: {}, cost: { sell: 4 }, value: { effect: 'Currently X2.5 Mult' } },
        { id: 4, key: 'j_constellation', modifier: {}, state: {}, cost: { sell: 3 }, value: { effect: 'Currently X1.4 Mult' } },
      ],
    },
    hands,
  };
  const ev = createPilotEfhiiiEvaluator(vis, { boss: 'The Arm' });
  assert.ok(ev);
  // Pair L3 reduced by The Arm -> L2 (25 chips, 3 mult).
  // Played 4 cards (Pair of Aces, 1 with Gold Seal -> +$3 -> Bull gets 2*(20+3)=+46 chips, Square gets +4 chips).
  // Total chips = 25 + 11 + 11 + 4 (Square) + 46 (Bull) = 97.
  // Total mult = 3 * 2.5 (Hologram) * 1.4 (Constellation) * 1.5 (Observatory Mercury) = 15.75.
  // Score = floor(97 * 15.75) = floor(1527.75) = 1527.
  const played = [
    { instanceId: 'c0', rank: 'A', suit: 'H', edition: 'base', enhancement: 'none', seal: 'gold', extraChips: 0, debuff: false },
    { instanceId: 'c1', rank: 'A', suit: 'S', edition: 'base', enhancement: 'none', seal: 'none', extraChips: 0, debuff: false },
    { instanceId: 'c2', rank: '7', suit: 'D', edition: 'base', enhancement: 'none', seal: 'none', extraChips: 0, debuff: false },
    { instanceId: 'c3', rank: '3', suit: 'C', edition: 'base', enhancement: 'none', seal: 'none', extraChips: 0, debuff: false },
  ];
  const scored = ev.evaluate(played, []);
  assert.equal(scored?.hand, 'pair');
  assert.equal(scored?.score, 1527);

  // 3. The Flint cleanly returns null (documented float-rounding discrepancy -> pilotEstimateScore fallback).
  assert.equal(createPilotEfhiiiEvaluator(vis, { boss: 'The Flint' }), null);

  // 4. Bonus Card "+30 extra chips" is NOT double-counted in chooseHand, while true Hiker "+5 extra chips" IS preserved.
  const bonusVis = {
    ...vis,
    used_vouchers: {},
    consumables: { limit: 2, cards: [] },
    blinds: { small: { status: 'CURRENT', type: 'SMALL', name: 'Small Blind', score: 300 } },
    jokers: { limit: 5, cards: [] },
    hand: {
      highlighted_limit: 5,
      cards: [
        { id: 10, value: { rank: 'K', suit: 'S', effect: '+10 chips +30 extra chips' }, modifier: { enhancement: 'BONUS' }, state: {} },
        { id: 11, value: { rank: 'K', suit: 'H', effect: '+10 chips +5 extra chips' }, modifier: {}, state: {} },
      ],
    },
  };
  const chBonus = chooseHand(bonusVis, null);
  assert.equal(chBonus.method, 'play');
  assert.equal(chBonus.mode, 'pilot-efhiii');
  // Pair L3 (40c, 4m) + KS (10 + 30 bonus) + KH (10 + 5 hiker) = 95 * 4 = 380.
  assert.equal(chBonus.best.score, 380);
});

test('Parche 2a: planPreBlindJokerOrder protege Ceremonial Dagger al extremo derecho y evita copia de Blueprint/Brainstorm; en ciega mantiene orden de puntuación', () => {
  const mkJ = (id, key, effect = '', state = {}) => ({
    id, key, label: key, modifier: { edition: 'NONE' }, value: { effect }, state, cost: { sell: 3 },
  });

  // 1. Ceremonial Dagger left of newly bought jokers -> moved strictly rightmost.
  const visShop = {
    state: 'SHOP', money: 20, round: { hands_left: 5, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(1, 'j_zany', '+12 Mult'),
        mkJ(2, 'j_ceremonial', 'Currently +20 Mult'),
        mkJ(3, 'j_ice_cream', '+100 Chips'),
      ],
    },
  };
  const pre1 = planPreBlindJokerOrder(visShop);
  assert.ok(pre1);
  assert.equal(pre1.method, 'rearrange');
  const keys1 = applyJokerOrderToVisible(visShop, pre1.params.jokers).jokers.cards.map(j => j.key);
  assert.equal(keys1.at(-1), 'j_ceremonial');

  // 2. Blueprint + Ceremonial Dagger + non-blueprint joker (Egg): Dagger stays rightmost AND Blueprint is NOT adjacent left of Dagger.
  const visBpEgg = {
    state: 'SHOP', money: 20, round: { hands_left: 5, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(10, 'j_egg', 'Gains $3 sell value'),
        mkJ(11, 'j_blueprint', 'Copies Joker to the right'),
        mkJ(12, 'j_ceremonial', 'Currently +14 Mult'),
      ],
    },
  };
  const pre2 = planPreBlindJokerOrder(visBpEgg);
  assert.ok(pre2);
  const keys2 = applyJokerOrderToVisible(visBpEgg, pre2.params.jokers).jokers.cards.map(j => j.key);
  assert.equal(keys2.at(-1), 'j_ceremonial');
  assert.notEqual(keys2[keys2.indexOf('j_ceremonial') - 1], 'j_blueprint', 'Blueprint no debe quedar justo a la izquierda de Ceremonial Dagger.');

  // 3. Brainstorm + Blueprint + Ceremonial Dagger + Cavendish: pre-blind puts Dagger rightmost and copiers on Cavendish;
  //    inside SELECTING_HAND ({ protectDagger: false }), scaled Dagger (+30 Mult) scores BEFORE Cavendish (X3 Mult).
  const visCombo = {
    state: 'SHOP', money: 20, round: { hands_left: 5, discards_left: 3 },
    jokers: {
      limit: 5,
      cards: [
        mkJ(20, 'j_ceremonial', 'Currently +30 Mult'),
        mkJ(21, 'j_blueprint', 'Copies Joker to the right'),
        mkJ(22, 'j_brainstorm', 'Copies leftmost Joker'),
        mkJ(23, 'j_cavendish', 'X3 Mult'),
      ],
    },
  };
  const pre3 = planPreBlindJokerOrder(visCombo);
  assert.ok(pre3);
  const preKeys3 = applyJokerOrderToVisible(visCombo, pre3.params.jokers).jokers.cards.map(j => j.key);
  assert.equal(preKeys3.at(-1), 'j_ceremonial');
  assert.notEqual(preKeys3[0], 'j_ceremonial');
  assert.notEqual(preKeys3[preKeys3.indexOf('j_ceremonial') - 1], 'j_blueprint');

  const inHandCombo = applyJokerOrderToVisible({ ...visCombo, state: 'SELECTING_HAND' }, pre3.params.jokers);
  const scoringOrder = planJokerOrder(inHandCombo, { protectDagger: false });
  assert.ok(scoringOrder);
  const scoringKeys = applyJokerOrderToVisible(inHandCombo, scoringOrder.params.jokers).jokers.cards.map(j => j.key);
  assert.ok(scoringKeys.indexOf('j_ceremonial') < scoringKeys.indexOf('j_brainstorm'),
    'En SELECTING_HAND, Ceremonial Dagger (+Mult) debe puntuar antes de xMult.');

  // 4. Hidden jokers (Amber Acorn) strictly abstain under H1.
  const visHidden = {
    state: 'SHOP',
    jokers: { limit: 5, cards: [mkJ(30, 'j_ceremonial', '', { hidden: true }), mkJ(31, 'j_zany')] },
  };
  assert.equal(planPreBlindJokerOrder(visHidden), null);
});

test('Parche 2b: chooseHand preserva Steel, Gold, Blue Seal, Baron K, Shoot Q y respeta Half/The Tooth/descartes frente a relleno', () => {
  const baseHands = {
    'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
    Pair: { level: 5, chips: 70, mult: 6, played: 8, played_this_round: 0 },
    'Two Pair': { level: 1, chips: 20, mult: 2, played: 0, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };
  const mkVis = ({ discards = 0, handsLeft = 3, boss = null, jokers = [], handCards }) => ({
    state: 'SELECTING_HAND', ante_num: 3, round_num: 8, won: false, money: 20, deck: 'BLUE', stake: 'WHITE',
    round: { hands_left: handsLeft, discards_left: discards, chips: 0, hands_played: 0, discards_used: 3 - discards },
    blinds: boss
      ? { boss: { status: 'CURRENT', type: 'BOSS', name: boss, score: 10000 } }
      : { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: 10000 } },
    hand: { highlighted_limit: 5, cards: handCards },
    jokers: { limit: 5, cards: jokers },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    hands: baseHands,
  });

  // 1. Out of discards, hands_left=3: Pair of 9s (indices 0,1) + Steel (2) + Blue Seal (3) + Gold (4) + plain 2C (5) + plain 3D (6).
  //    Must keep Steel/Blue Seal/Gold in hand and ONLY add plain expendable cards (5, 6) as filler!
  const mixedCards = [
    { id: 1, value: { rank: '9', suit: 'S' }, modifier: {} },
    { id: 2, value: { rank: '9', suit: 'H' }, modifier: {} },
    { id: 3, value: { rank: '7', suit: 'C' }, modifier: { enhancement: 'STEEL' }, state: { debuff: true } },
    { id: 4, value: { rank: '6', suit: 'D' }, modifier: { seal: 'BLUE' } },
    { id: 5, value: { rank: '5', suit: 'S' }, modifier: { enhancement: 'GOLD' } },
    { id: 6, value: { rank: '2', suit: 'C' }, modifier: {} },
    { id: 7, value: { rank: '3', suit: 'D' }, modifier: {} },
  ];
  const chNoDisc = chooseHand(mkVis({ discards: 0, handsLeft: 3, handCards: mixedCards }), null);
  assert.equal(chNoDisc.method, 'play');
  assert.deepEqual(chNoDisc.params.cards, [0, 1, 5, 6], 'Debe conservar Steel/Blue Seal/Gold y usar solo cartas planas (5,6) como relleno.');

  // 2. With discards_left > 0 (not weak, non-finishing so it plays instead of discarding): NO filler added (plays only Pair [0,1]).
  const onPaceVis = mkVis({ discards: 2, handsLeft: 4, handCards: mixedCards });
  onPaceVis.blinds.big.score = 800; // Pair L5 = (70+18)*6 = 528 >= 800*0.65 (520) and < 800 (non-finishing)
  const chWithDisc = chooseHand(onPaceVis, null);
  assert.equal(chWithDisc.method, 'play');
  assert.deepEqual(chWithDisc.params.cards, [0, 1], 'Con descartes disponibles no debe añadir relleno.');

  // 2b. With Half Joker and discards=0: never adds filler cards that risk breaking <=3 cards.
  const chHalf = chooseHand(mkVis({
    discards: 0, handsLeft: 3, handCards: mixedCards,
    jokers: [{ id: 49, key: 'j_half', modifier: {}, value: { effect: '+20 Mult if played hand contains 3 or fewer cards' }, state: {} }],
  }), null);
  assert.equal(chHalf.method, 'play');
  assert.deepEqual(chHalf.params.cards, [0, 1], 'Con Half Joker no debe añadir cartas de relleno.');

  // 3. Against The Tooth (-$1 per card played), even with discards=0: plays ONLY Pair [0,1].
  const chTooth = chooseHand(mkVis({ discards: 0, handsLeft: 3, boss: 'The Tooth', handCards: mixedCards }), null);
  assert.equal(chTooth.method, 'play');
  assert.deepEqual(chTooth.params.cards, [0, 1], 'En The Tooth no debe jugar cartas de relleno.');

  // 4. Baron preserves held King & Shoot the Moon preserves held Queen even when debuffed/tied.
  const royalCards = [
    { id: 1, value: { rank: '9', suit: 'S' }, modifier: {} },
    { id: 2, value: { rank: '9', suit: 'H' }, modifier: {} },
    { id: 3, value: { rank: 'K', suit: 'C' }, modifier: {}, state: { debuff: true } },
    { id: 4, value: { rank: 'Q', suit: 'D' }, modifier: {}, state: { debuff: true } },
    { id: 5, value: { rank: '4', suit: 'S' }, modifier: {} },
  ];
  const chRoyal = chooseHand(mkVis({
    discards: 0, handsLeft: 3, handCards: royalCards,
    jokers: [
      { id: 50, key: 'j_baron', modifier: {}, value: { effect: 'Each King held in hand gives X1.5 Mult' }, state: {} },
      { id: 51, key: 'j_shoot_the_moon', modifier: {}, value: { effect: 'Each Queen held in hand gives +13 Mult' }, state: {} },
    ],
  }), null);
  assert.equal(chRoyal.method, 'play');
  assert.deepEqual(chRoyal.params.cards, [0, 1, 4], 'Debe proteger K (Baron) y Q (Shoot the Moon) frente a relleno.');
});

test('Parche 3: planSafeConsumableUse (sin Fool) y planInRoundScoringConsumable en SELECTING_HAND', () => {
  // 1. Safe auto-use: Wheel (only with editionless visible joker), Judgement (only with open joker slot),
  //    Emperor/High Priestess (only with open consumable slot), NEVER The Fool.
  assert.equal(planSafeConsumableUse({
    state: 'SHOP',
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_joker', modifier: { edition: 'FOIL' }, state: {} }] },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_fool' }, { set: 'TAROT', key: 'c_wheel_of_fortune' }] },
  }), null, 'No debe auto-usar Fool ni Wheel si todos los comodines tienen edición.');

  const wheelUse = planSafeConsumableUse({
    state: 'SHOP',
    jokers: { limit: 5, cards: [{ id: 1, key: 'j_joker', modifier: { edition: 'NONE' }, state: {} }] },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_fool' }, { set: 'TAROT', key: 'c_wheel_of_fortune' }] },
  });
  assert.deepEqual(wheelUse?.params, { consumable: 1 });

  assert.equal(planSafeConsumableUse({
    state: 'SHOP',
    jokers: { limit: 5, count: 5, cards: Array.from({ length: 5 }, (_, i) => ({ id: i, key: 'j_joker' })) },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_judgement' }] },
  }), null, 'No debe usar Judgement con 5/5 comodines.');

  const judgeUse = planSafeConsumableUse({
    state: 'SELECTING_HAND',
    jokers: { limit: 5, count: 4, cards: Array.from({ length: 4 }, (_, i) => ({ id: i, key: 'j_joker' })) },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_judgement' }] },
  });
  assert.deepEqual(judgeUse?.params, { consumable: 0 });

  assert.equal(planSafeConsumableUse({
    state: 'SHOP',
    jokers: { limit: 5, cards: [] },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_emperor' }, { set: 'TAROT', key: 'c_justice' }] },
  }), null, 'No debe usar Emperor sin hueco libre de consumible (2/2).');

  const priestUse = planSafeConsumableUse({
    state: 'SHOP',
    jokers: { limit: 5, cards: [] },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_high_priestess' }] },
  });
  assert.deepEqual(priestUse?.params, { consumable: 0 });

  // 2. In-round scoring Tarots: Empress targets ONLY scoring cards, prioritizing unenhanced and never overwriting Glass!
  const baseVis = {
    state: 'SELECTING_HAND',
    round: { hands_left: 2, discards_left: 0, chips: 0 },
    blinds: { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: 5000 } },
    jokers: { limit: 5, cards: [] },
    hand: {
      cards: [
        { id: 1, value: { rank: 'K', suit: 'S' }, modifier: { enhancement: 'GLASS' }, state: {} }, // scoring, already Glass -> DO NOT overwrite
        { id: 2, value: { rank: 'K', suit: 'H' }, modifier: {}, state: {} }, // scoring, unenhanced -> target!
        { id: 3, value: { rank: '7', suit: 'D' }, modifier: {}, state: {} }, // held, unenhanced
        { id: 4, value: { rank: '4', suit: 'C' }, modifier: { enhancement: 'STEEL' }, state: {} }, // held, already Steel
      ],
    },
    consumables: {
      limit: 2,
      cards: [{ set: 'TAROT', key: 'c_empress', label: 'The Empress' }],
    },
  };
  const handDecision = {
    method: 'play',
    params: { cards: [0, 1] },
    need: 5000,
    best: { hand: 'pair', score: 1200, indices: [0, 1], scoring: ['visible-0', 'visible-1'] },
  };
  const empUse = planInRoundScoringConsumable(baseVis, handDecision);
  assert.deepEqual(empUse?.params, { consumable: 0, cards: [1] }, 'Empress debe apuntar solo a la carta puntuable sin mejora (1) y nunca sobrescribir Glass (0).');

  // 3. Does NOT fire when comfortably on pace (hands_left=4, score >= pace, non-Needle), OR when already winning, OR on discard.
  const comfyVis = { ...baseVis, round: { hands_left: 4, discards_left: 0, chips: 0 }, blinds: { big: { status: 'CURRENT', type: 'BIG', name: 'Big Blind', score: 4000 } } };
  assert.equal(planInRoundScoringConsumable(comfyVis, { ...handDecision, need: 4000 }), null);
  assert.equal(planInRoundScoringConsumable(baseVis, { ...handDecision, need: 1000 }), null);
  assert.equal(planInRoundScoringConsumable(baseVis, { ...handDecision, method: 'discard' }), null);

  // 4. Fires on The Needle even with high score < need; Justice prioritizes unenhanced scoring card over Glass;
  //    Chariot targets unenhanced held non-played card (2) and never overwrites existing Steel (3).
  const needleVis = {
    ...baseVis,
    round: { hands_left: 1, discards_left: 0, chips: 0 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Needle', score: 5000 } },
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_chariot' }, { set: 'TAROT', key: 'c_justice' }] },
  };
  const justUse = planInRoundScoringConsumable(needleVis, handDecision);
  assert.deepEqual(justUse?.params, { consumable: 1, cards: [1] }, 'Justice tiene prioridad y apunta a la puntuable sin mejora (1).');

  const chariotOnlyVis = {
    ...needleVis,
    consumables: { limit: 2, cards: [{ set: 'TAROT', key: 'c_chariot' }] },
  };
  const charUse = planInRoundScoringConsumable(chariotOnlyVis, handDecision);
  assert.deepEqual(charUse?.params, { consumable: 0, cards: [2] }, 'Chariot debe apuntar a la carta retenida sin mejora (2) y no sobrescribir Steel (3).');
});

test('Paso 0 (deck-tracker H1): preserva mazo ante cartas ocultas sin Glass y rastrea DNA/Trading/Vampire/Midas sin inventar', () => {
  const mkVis = (extra = {}) => ({
    state: 'SELECTING_HAND',
    ante_num: 2,
    round_num: 5,
    won: false,
    money: 20,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, hands_played: 0, discards_used: 0, chips: 0 },
    blinds: { boss: { status: 'CURRENT', type: 'BOSS', name: 'The Wheel', score: 1600 } },
    jokers: { limit: 5, cards: [] },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    hand: {
      cards: [
        { id: 1, set: 'DEFAULT', value: { rank: 'A', suit: 'S' }, modifier: {}, state: {} },
        { id: 2, set: 'DEFAULT', value: { rank: 'A', suit: 'H' }, modifier: {}, state: {} },
        { id: 3, state: { hidden: true } },
      ],
    },
    ...extra,
  });

  // 1. Playing visible cards while a hidden card sits in hand preserves unmodified_standard!
  let tr = initialTracker('hidden-test');
  tr = advanceTracker(tr, mkVis(), { method: 'play', params: { cards: [0, 1] } });
  assert.equal(deckTrackingModeOf(tr), 'unmodified_standard');

  // 2. Playing a face-down card when deck has ZERO Glass cards STILL preserves deck (no Glass can shatter).
  tr = advanceTracker(tr, mkVis(), { method: 'play', params: { cards: [2] } });
  assert.equal(deckTrackingModeOf(tr), 'unmodified_standard');

  // 3. After adding a Glass card via Justice:
  //    - playing visible non-Glass cards while a hidden card remains unplayed STILL preserves deck;
  //    - playing a face-down card now drops honestly to unknown (`hidden_hand_card`).
  let trGlass = advanceTracker(tr, {
    ...mkVis({ state: 'SMODS_BOOSTER_OPENED' }),
    pack: { cards: [{ id: 90, set: 'TAROT', key: 'c_justice' }] },
    hand: { cards: [{ id: 5, set: 'DEFAULT', value: { rank: 'K', suit: 'D' }, modifier: {} }] },
  }, { method: 'pack', params: { card: 0, targets: [0] } });
  assert.equal(deckTrackingModeOf(trGlass), 'incremental_h1');

  trGlass = advanceTracker(trGlass, mkVis(), { method: 'play', params: { cards: [0, 1] } });
  assert.equal(deckTrackingModeOf(trGlass), 'incremental_h1', 'Una carta oculta NO jugada no puede romperse como Glass.');

  const trGlassHiddenPlayed = advanceTracker(trGlass, mkVis(), { method: 'play', params: { cards: [2] } });
  assert.equal(deckTrackingModeOf(trGlassHiddenPlayed), 'unknown_fallback');
  assert.equal(trGlassHiddenPlayed.deckUnknownReason, 'hidden_hand_card');

  // 4. DNA: multi-card play or second hand is no-op; first hand single visible card deterministically adds 1 copy!
  let trDna = initialTracker('dna-test');
  const dnaJoker = { id: 70, key: 'j_dna', modifier: {}, state: {} };
  trDna = advanceTracker(trDna, mkVis({ jokers: { limit: 5, cards: [dnaJoker] } }), { method: 'play', params: { cards: [0, 1] } });
  assert.equal(deckTrackingModeOf(trDna), 'unmodified_standard');
  trDna = advanceTracker(trDna, mkVis({ jokers: { limit: 5, cards: [dnaJoker] }, round: { hands_left: 5, discards_left: 3, hands_played: 0, discards_used: 0 } }), { method: 'play', params: { cards: [0] } });
  assert.equal(deckTrackingModeOf(trDna), 'incremental_h1');
  assert.equal(trDna.deckCards.length, 53);
  assert.equal(trDna.deckCards.filter(c => c.rank === 'A' && c.suit === 'S').length, 2);

  // 5. Trading Card: 2-card discard is no-op; first discard single visible card deterministically removes 1 card!
  let trTrade = initialTracker('trading-test');
  const tradeJoker = { id: 71, key: 'j_trading', modifier: {}, state: {} };
  trTrade = advanceTracker(trTrade, mkVis({ jokers: { limit: 5, cards: [tradeJoker] }, round: { hands_left: 5, discards_left: 3, hands_played: 0, discards_used: 0 } }), { method: 'discard', params: { cards: [0, 1] } });
  assert.equal(deckTrackingModeOf(trTrade), 'unmodified_standard');
  trTrade = advanceTracker(trTrade, mkVis({ jokers: { limit: 5, cards: [tradeJoker] }, round: { hands_left: 5, discards_left: 3, hands_played: 0, discards_used: 0 } }), { method: 'discard', params: { cards: [0] } });
  assert.equal(deckTrackingModeOf(trTrade), 'incremental_h1');
  assert.equal(trTrade.deckCards.length, 51);
  assert.equal(trTrade.deckCards.some(c => c.rank === 'A' && c.suit === 'S'), false);

  // 6. Vampire on unenhanced cards and Midas Mask on non-face cards preserve deck; playing a face card with Midas fails closed.
  let trMidas = initialTracker('midas-test');
  const midasJoker = { id: 72, key: 'j_midas_mask', modifier: {}, state: {} };
  const vampireJoker = { id: 73, key: 'j_vampire', modifier: {}, state: {} };
  trMidas = advanceTracker(trMidas, mkVis({ jokers: { limit: 5, cards: [midasJoker, vampireJoker] } }), { method: 'play', params: { cards: [0, 1] } });
  assert.equal(deckTrackingModeOf(trMidas), 'unmodified_standard');
  const trMidasDrop = advanceTracker(trMidas, mkVis({
    jokers: { limit: 5, cards: [midasJoker] },
    hand: { cards: [{ id: 10, set: 'DEFAULT', value: { rank: 'K', suit: 'S' }, modifier: {}, state: {} }] },
  }), { method: 'play', params: { cards: [0] } });
  assert.equal(deckTrackingModeOf(trMidasDrop), 'unknown_fallback');
  assert.equal(trMidasDrop.deckUnknownReason, 'play_deck_joker');
});

test('H1 multiconjunto entre rondas en live-policy: invarianza ante permutaciones, exclusión en SELECTING_HAND y recuperación tras Glass/Aura/Immolate/Marble/Hiker/Midas/Vampire', () => {
  const baseHands = {
    'High Card': { level: 1, chips: 5, mult: 1, played: 0, played_this_round: 0 },
    Pair: { level: 1, chips: 10, mult: 2, played: 0, played_this_round: 0 },
    'Two Pair': { level: 1, chips: 20, mult: 2, played: 0, played_this_round: 0 },
    'Three of a Kind': { level: 1, chips: 30, mult: 3, played: 0, played_this_round: 0 },
    Straight: { level: 1, chips: 30, mult: 4, played: 0, played_this_round: 0 },
    Flush: { level: 1, chips: 35, mult: 4, played: 0, played_this_round: 0 },
    'Full House': { level: 1, chips: 40, mult: 4, played: 0, played_this_round: 0 },
    'Four of a Kind': { level: 1, chips: 60, mult: 7, played: 0, played_this_round: 0 },
    'Straight Flush': { level: 1, chips: 100, mult: 8, played: 0, played_this_round: 0 },
    'Five of a Kind': { level: 1, chips: 120, mult: 12, played: 0, played_this_round: 0 },
    'Flush House': { level: 1, chips: 140, mult: 14, played: 0, played_this_round: 0 },
    'Flush Five': { level: 1, chips: 160, mult: 16, played: 0, played_this_round: 0 },
  };
  const makeRawCard = (id, sortId, rank, suit, mod = {}, effect = null) => {
    const r = rank === '10' ? 'T' : rank;
    const base = rank === 'A' ? 11 : ['K', 'Q', 'J', '10', 'T'].includes(rank) ? 10 : Number(rank);
    return {
      id,
      sort_id: sortId,
      state: { hidden: true },
      set: mod.enhancement ? 'ENHANCED' : 'DEFAULT',
      key: `${suit}_${r}`,
      label: mod.enhancement ? `${mod.enhancement} Card` : 'Base Card',
      cost: { buy: 1, sell: 1 },
      value: { rank: r, suit, effect: effect ?? `+${base} chips` },
      modifier: Object.keys(mod).length ? mod : [],
    };
  };
  const mkStdRawDeck = () => {
    const suits = ['S', 'H', 'D', 'C'];
    const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
    const out = [];
    let id = 1;
    for (const s of suits) for (const r of ranks) out.push(makeRawCard(id, id * 10, r, s));
    return out;
  };
  const mkRawState = (stateName, deckCards, extra = {}) => ({
    state: stateName,
    seed: 'SECRET_SEED_XYZ',
    ante_num: 4,
    round_num: 10,
    won: false,
    money: 28,
    deck: 'BLUE',
    stake: 'WHITE',
    round: { hands_left: 5, discards_left: 3, chips: 0, hands_played: 0, discards_used: 0, reroll_cost: 5 },
    blinds: {
      small: { status: stateName === 'BLIND_SELECT' ? 'SELECT' : 'DEFEATED', score: 5000, tag_name: 'Economy Tag' },
      big: { status: stateName === 'SELECTING_HAND' ? 'CURRENT' : 'UPCOMING', score: 7500 },
      boss: { status: 'UPCOMING', name: 'The Club', score: 10000 },
    },
    jokers: { limit: 5, cards: [] },
    consumables: { limit: 2, cards: [] },
    used_vouchers: {},
    shop: { cards: [] },
    vouchers: { cards: [] },
    packs: { cards: [] },
    pack: { cards: [] },
    hand: { count: 0, cards: [] },
    cards: { count: deckCards.length, cards: deckCards },
    hands: baseHands,
    ...extra,
  });

  // 1. Permutation + sort_id + seed invariance in visibleState for both SHOP and BLIND_SELECT.
  const modDeckA = mkStdRawDeck();
  modDeckA[0] = makeRawCard(1001, 55, 'A', 'S', { enhancement: 'BONUS' }, '+11 chips +35 extra chips'); // Bonus + Hiker (+5)
  modDeckA[1] = makeRawCard(1002, 77, 'K', 'H', { enhancement: 'GLASS', edition: 'HOLO', seal: 'BLUE' }, '+10 chips X2 Mult 1 in 4 chance to destroy card');
  modDeckA[2] = makeRawCard(1003, 99, '5', 'D', { enhancement: 'STONE' }, '+55 chips no rank or suit'); // Stone + Hiker (+5)
  const modDeckB = [...modDeckA].reverse().map((c, idx) => ({ ...structuredClone(c), id: 8000 + idx, sort_id: 999 - idx }));

  for (const phase of ['SHOP', 'BLIND_SELECT']) {
    const visA = visibleState(mkRawState(phase, modDeckA, { seed: 'SEED_ONE' }));
    const visB = visibleState(mkRawState(phase, modDeckB, { seed: 'SEED_TWO' }));
    assert.equal(JSON.stringify(visA), JSON.stringify(visB), `visibleState debe ser idéntico byte a byte en ${phase}`);
    assert.equal('seed' in visA, false);
    assert.equal('cards' in visA, false);
    assert.equal(visA.deckMultiset.length, 52);
    assert.equal(JSON.stringify(visA.deckMultiset).includes('sort_id'), false);
    assert.equal(JSON.stringify(visA.deckMultiset).includes('8000'), false);
  }

  // 2. SELECTING_HAND and SMODS_BOOSTER_OPENED NEVER expose deckMultiset or cards.
  const handVis = visibleState(mkRawState('SELECTING_HAND', modDeckA.slice(0, 44), {
    hand: { count: 8, cards: modDeckA.slice(44).map(c => ({ ...c, state: {} })) },
  }));
  assert.equal('deckMultiset' in handVis, false);
  assert.equal('cards' in handVis, false);
  const packVis = visibleState(mkRawState('SMODS_BOOSTER_OPENED', modDeckA.slice(0, 44), {
    hand: { count: 8, cards: modDeckA.slice(44).map(c => ({ ...c, state: {} })) },
    pack: { cards: [{ id: 901, set: 'SPECTRAL', key: 'c_immolate' }] },
  }));
  assert.equal('deckMultiset' in packVis, false);
  assert.equal('cards' in packVis, false);

  // 3. Recovery in SHOP/BLIND_SELECT after Glass, Aura, Immolate, Marble, Hiker, Midas Mask, and Vampire.
  let tr = initialTracker('full-h1-recovery');
  tr.lastCleared = { ante: 4, kind: 'small' };

  // 3a. Glass played -> unknown -> SHOP recovers exact 51-card deck.
  const glassShopVis = visibleState(mkRawState('SHOP', modDeckA.slice(0, 51)));
  tr = advanceTracker(tr, {
    ...handVis,
    hand: { count: 1, cards: [{ id: 5, set: 'ENHANCED', value: { rank: 'K', suit: 'H' }, modifier: { enhancement: 'GLASS' }, state: {} }] },
  }, { method: 'play', params: { cards: [0] } });
  assert.equal(deckTrackingModeOf(tr), 'unknown_fallback');
  assert.equal(tr.deckUnknownReason, 'glass_card_played');
  // Without deckMultiset (partial browser), adaptLiveState stays unknown:
  const { deckMultiset: _omitted, ...shopWithoutMultiset } = glassShopVis;
  assert.equal(adaptLiveState(shopWithoutMultiset, tr).state.observed.deck.status, 'unknown');
  // With deckMultiset, both syncDeckFromBetweenRoundMultiset and adaptLiveState recover cleanly:
  assert.equal(syncDeckFromBetweenRoundMultiset(tr, glassShopVis), true);
  assert.equal(deckTrackingModeOf(tr), 'between_round_multiset_h1');
  assert.equal(tr.deckCards.length, 51);
  assert.equal(adaptLiveState(glassShopVis, tr).state.observed.deck.status, 'known');

  // 3b. c_aura & c_immolate -> unknown in booster -> SHOP recovers exact remaining deck.
  for (const specKey of ['c_aura', 'c_immolate']) {
    const trDrop = advanceTracker(tr, {
      ...packVis,
      pack: { cards: [{ id: 910, set: 'SPECTRAL', key: specKey }] },
    }, { method: 'pack', params: { card: 0 } });
    assert.equal(deckTrackingModeOf(trDrop), 'unknown_fallback');
    const afterDeck = mkStdRawDeck().slice(0, specKey === 'c_immolate' ? 47 : 52);
    if (specKey === 'c_aura') afterDeck[0] = makeRawCard(2001, 1, '2', 'S', { edition: 'POLYCHROME' });
    const afterShop = visibleState(mkRawState('SHOP', afterDeck));
    assert.equal(syncDeckFromBetweenRoundMultiset(trDrop, afterShop), true);
    assert.equal(deckTrackingModeOf(trDrop), 'between_round_multiset_h1');
    assert.equal(trDrop.deckCards.length, afterDeck.length);
    if (specKey === 'c_aura') assert.ok(trDrop.deckCards.some(c => c.rank === '2' && c.suit === 'S' && c.edition === 'polychrome'));
  }

  // 3c. j_marble / j_certificate on select -> unknown in blind -> SHOP recovers with Stone/Seal card.
  for (const jokerKey of ['j_marble', 'j_certificate']) {
    const trEnter = advanceTracker(tr, visibleState(mkRawState('BLIND_SELECT', mkStdRawDeck(), {
      jokers: { limit: 5, cards: [{ id: 80, key: jokerKey, modifier: {}, state: {} }] },
    })), { method: 'select', params: {} });
    assert.equal(deckTrackingModeOf(trEnter), 'unknown_fallback');
    assert.equal(trEnter.deckUnknownReason, 'enter_deck_joker');
    const addedDeck = [...mkStdRawDeck(), makeRawCard(3000, 300, '7', 'C', jokerKey === 'j_marble' ? { enhancement: 'STONE' } : { seal: 'PURPLE' }, jokerKey === 'j_marble' ? '+50 chips no rank or suit' : '+7 chips')];
    const shopAfter = visibleState(mkRawState('SHOP', addedDeck));
    assert.equal(syncDeckFromBetweenRoundMultiset(trEnter, shopAfter), true);
    assert.equal(trEnter.deckCards.length, 53);
  }

  // 3d. j_hiker / j_midas_mask / j_vampire on play -> unknown -> SHOP recovers exact extraChips & enhancements,
  //     and subsequent SELECTING_HAND matches both normal and debuffed Hiker cards without hand_divergence!
  const trHiker = advanceTracker(tr, {
    ...handVis,
    jokers: { limit: 5, cards: [{ id: 81, key: 'j_hiker', modifier: {}, state: {} }, { id: 82, key: 'j_midas_mask', modifier: {}, state: {} }, { id: 83, key: 'j_vampire', modifier: {}, state: {} }] },
    hand: { count: 1, cards: [{ id: 10, set: 'DEFAULT', value: { rank: 'K', suit: 'S', effect: '+10 chips' }, modifier: {}, state: {} }] },
  }, { method: 'play', params: { cards: [0] } });
  assert.equal(deckTrackingModeOf(trHiker), 'unknown_fallback');
  const hikerDeck = mkStdRawDeck();
  const ksIdx = hikerDeck.findIndex(c => c.value.rank === 'K' && c.value.suit === 'S');
  const asIdx = hikerDeck.findIndex(c => c.value.rank === 'A' && c.value.suit === 'S');
  hikerDeck[ksIdx] = makeRawCard(4001, 1, 'K', 'S', { enhancement: 'GOLD' }, '+10 chips $3 if this card is held in hand at end of round +5 extra chips');
  hikerDeck[asIdx] = makeRawCard(4002, 2, 'A', 'S', {}, '+11 chips +10 extra chips');
  const shopPostHiker = visibleState(mkRawState('SHOP', hikerDeck));
  assert.equal(syncDeckFromBetweenRoundMultiset(trHiker, shopPostHiker), true);
  assert.equal(trHiker.deckCards.find(c => c.rank === 'K' && c.suit === 'S')?.extraChips, 5);
  assert.equal(trHiker.deckCards.find(c => c.rank === 'K' && c.suit === 'S')?.enhancement, 'gold');
  assert.equal(trHiker.deckCards.find(c => c.rank === 'A' && c.suit === 'S')?.extraChips, 10);

  // Next blind SELECTING_HAND (NO deckMultiset): normal Hiker KS and debuffed Hiker AS (no tooltip chips) both match cleanly!
  const nextBlindHand = visibleState(mkRawState('SELECTING_HAND', hikerDeck.slice(2), {
    hand: {
      count: 2,
      cards: [
        { id: 4001, set: 'ENHANCED', value: { rank: 'K', suit: 'S', effect: '+10 chips $3 if this card is held in hand at end of round +5 extra chips' }, modifier: { enhancement: 'GOLD' }, state: {} },
        { id: 4002, set: 'DEFAULT', value: { rank: 'A', suit: 'S', effect: 'Scores no chips and all abilities are disabled' }, modifier: {}, state: { debuff: true } },
      ],
    },
  }));
  assert.equal('deckMultiset' in nextBlindHand, false);
  const adaptedNextHand = adaptLiveState(nextBlindHand, trHiker);
  assert.equal(adaptedNextHand.state.observed.deck.status, 'known');
  assert.deepEqual(adaptedNextHand.state.phaseData.heldCardIds.value, ['KS', 'AS']);
});

test('Exp 6A Lote 2 (EXP6A-BUG-03): guarda j_stencil en Buffoon, Arcana Judgement y consumible en mano', () => {
  const stencil4 = {
    limit: 5,
    count: 4,
    cards: [
      { id: 1, key: 'j_ice_cream', set: 'JOKER', modifier: {}, state: {} },
      { id: 2, key: 'j_wrathful_joker', set: 'JOKER', modifier: { edition: 'FOIL' }, state: {} },
      { id: 3, key: 'j_fortune_teller', set: 'JOKER', modifier: {}, state: {} },
      { id: 4, key: 'j_stencil', set: 'JOKER', modifier: {}, state: {} },
    ],
  };

  // (a) #24 H226ZHVW: Stencil 4/5 without Red Card skips j_wily / j_hologram in Buffoon,
  //     but picks j_cavendish, j_stencil, or a NEGATIVE joker.
  const bufBad = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 4, jokers: stencil4,
    pack: { cards: [{ set: 'JOKER', key: 'j_wily', modifier: {} }, { set: 'JOKER', key: 'j_hologram', modifier: {} }] },
  };
  assert.deepEqual(pickDeterministicPack(bufBad).params, { skip: true });

  const bufCav = {
    ...bufBad,
    pack: { cards: [{ set: 'JOKER', key: 'j_wily', modifier: {} }, { set: 'JOKER', key: 'j_cavendish', modifier: {} }] },
  };
  assert.deepEqual(pickDeterministicPack(bufCav).params, { card: 1 });

  const bufStencilDup = {
    ...bufBad,
    pack: { cards: [{ set: 'JOKER', key: 'j_wily', modifier: {} }, { set: 'JOKER', key: 'j_stencil', modifier: {} }] },
  };
  assert.deepEqual(pickDeterministicPack(bufStencilDup).params, { card: 1 });

  const bufNeg = {
    ...bufBad,
    pack: { cards: [{ set: 'JOKER', key: 'j_wily', modifier: {} }, { set: 'JOKER', key: 'j_sly', modifier: { edition: 'NEGATIVE' } }] },
  };
  assert.deepEqual(pickDeterministicPack(bufNeg).params, { card: 1 });

  // (b) Solo Stencil (1/5, X5): Buffoon offering j_gros_michel -> picks it.
  const stencil1 = { limit: 5, count: 1, cards: [{ id: 4, key: 'j_stencil', set: 'JOKER', modifier: {}, state: {} }] };
  const bufSolo = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 2, jokers: stencil1,
    pack: { cards: [{ set: 'JOKER', key: 'j_gros_michel', modifier: {} }] },
  };
  assert.deepEqual(pickDeterministicPack(bufSolo).params, { card: 0 });

  // (c) Arcana pack offering c_judgement at 4/5 with j_stencil -> skips c_judgement;
  //     at 1/5 with solo j_stencil -> picks c_judgement.
  const arcJudge = {
    state: 'SMODS_BOOSTER_OPENED', ante_num: 5, jokers: stencil4,
    pack: { cards: [{ set: 'TAROT', key: 'c_judgement', modifier: {} }] },
    hand: { cards: [] },
  };
  assert.deepEqual(pickDeterministicPack(arcJudge).params, { skip: true });
  assert.deepEqual(pickDeterministicPack({ ...arcJudge, jokers: stencil1 }).params, { card: 0 });

  // (d) In-round SELECTING_HAND consumable tray: never auto-uses c_judgement (or Fool->Judgement)
  //     when Stencil is active with >= 2 jokers.
  const handJudge = {
    state: 'SELECTING_HAND',
    jokers: stencil4,
    consumables: { limit: 2, count: 1, cards: [{ set: 'TAROT', key: 'c_judgement', label: 'Judgement' }] },
    used_vouchers: {},
  };
  assert.equal(planSafeConsumableUse(handJudge), null);
  const handFoolJudge = {
    ...handJudge,
    consumables: { limit: 2, count: 1, cards: [{ set: 'TAROT', key: 'c_fool', label: 'The Fool' }] },
  };
  assert.equal(planSafeConsumableUse(handFoolJudge, { lastTarotPlanet: 'c_judgement' }), null);
});
