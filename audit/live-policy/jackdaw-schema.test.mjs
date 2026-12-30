/** Test 1: Schema & parsing contract comparison against real BalatroBot journals. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { adaptLiveState, visibleState } from './advice.mjs';
import { syncDeckFromBetweenRoundMultiset } from './deck-tracker.mjs';
import { startJackdawServer } from './jackdaw_server.mjs';
import { openPrivateGame } from './private_game.mjs';
import { extractBalatroBotPublicCounters } from './public-counters-adapter.mjs';
import { advanceTracker, initialTracker } from './session.mjs';

const LIVE_JOURNALS = [
  'c:/Users/Aleja/balatro-advisor-github/audit/competition/runs/lote2-targeted/sweep-03-FR268GA8/journal.jsonl',
  'c:/Users/Aleja/balatro-advisor-github/audit/competition/runs/lote1-check-3/sweep-01-P2NLJM2L/journal.jsonl',
];
const PHASE_A = { arm: 'A2-2b', recoverCounters: true, structuredSwaps: true, shop2B: true };

test('Jackdaw schema, visibleState, adaptLiveState, deckMultiset & counters match live BalatroBot', async () => {
  const port = 12399;
  const server = await startJackdawServer({ port, unlockProfile: 'initially_unlocked' });
  const rpc = openPrivateGame({ readOnly: false, port, backend: 'jackdaw' });
  try {
    for (const jPath of LIVE_JOURNALS) {
      const rows = readFileSync(jPath, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
      const sess = rows.find(r => r.type === 'session');
      const live0 = rows.find(r => r.type === 'applied' && r.id === 0)?.visible;
      await rpc('menu');
      const jd0Raw = await rpc('start', { ...sess.profile, unlock_profile: 'initially_unlocked' });
      const jd0 = visibleState(jd0Raw);

      // Exact top-level keys match
      assert.deepEqual(Object.keys(jd0).sort(), Object.keys(live0).sort(), `top keys mismatch for ${sess.profile.seed}`);
      assert.equal(jd0.state, live0.state);
      assert.equal(jd0.money, live0.money);
      assert.equal(jd0.ante_num, live0.ante_num);
      assert.equal(jd0.round_num, live0.round_num);
      assert.deepEqual(jd0.blinds, live0.blinds, `blinds (incl. effect & tag_effect) mismatch for ${sess.profile.seed}`);
      assert.deepEqual(jd0.deckMultiset, live0.deckMultiset, `deckMultiset mismatch for ${sess.profile.seed}`);

      // visibleState strips hidden engine fields
      assert.equal('seed' in jd0, false);
      assert.equal('cards' in jd0, false);

      // Step first 25 intents verifying schema + adaptLiveState + counters parity
      let jdTracker = initialTracker('schema-' + sess.profile.seed);
      let liveTracker = initialTracker('live-' + sess.profile.seed);
      syncDeckFromBetweenRoundMultiset(jdTracker, jd0);
      syncDeckFromBetweenRoundMultiset(liveTracker, live0);
      let jdVis = jd0;
      let checked = 0;

      for (const row of rows) {
        if (row.type !== 'intent' || row.id > 35) continue;
        const liveAfter = rows.find(r => r.type === 'applied' && r.id === row.id)?.visible;
        if (!liveAfter) continue;
        const jdAfter = visibleState(await rpc(row.decision.method, row.decision.params ?? {}));
        jdTracker = advanceTracker(jdTracker, jdVis, row.decision);
        liveTracker = advanceTracker(liveTracker, row.visible, row.decision);
        syncDeckFromBetweenRoundMultiset(jdTracker, jdAfter);
        syncDeckFromBetweenRoundMultiset(liveTracker, liveAfter);

        assert.equal(jdAfter.state, liveAfter.state, `${sess.profile.seed}#${row.id} state`);
        assert.equal(jdAfter.money, liveAfter.money, `${sess.profile.seed}#${row.id} money`);
        assert.equal(jdAfter.ante_num, liveAfter.ante_num, `${sess.profile.seed}#${row.id} ante`);

        if (['BLIND_SELECT', 'SELECTING_HAND', 'SHOP'].includes(jdAfter.state)) {
          const jdAdapt = adaptLiveState(jdAfter, jdTracker, { phaseA: PHASE_A });
          const liveAdapt = adaptLiveState(liveAfter, liveTracker, { phaseA: PHASE_A });
          assert.equal(jdAdapt.state.phase, liveAdapt.state.phase);
          assert.deepEqual(jdAdapt.state.observed.money, liveAdapt.state.observed.money);
          const jdCounters = extractBalatroBotPublicCounters(jdAfter, jdAdapt.state.observed.jokers?.value ?? []);
          const liveCounters = extractBalatroBotPublicCounters(liveAfter, liveAdapt.state.observed.jokers?.value ?? []);
          assert.equal(jdCounters.length, liveCounters.length, `${sess.profile.seed}#${row.id} counter count`);
          // Compare by catalogId + counterKey + value (instance ids may differ only if created out of order)
          const norm = arr => arr.map(o => `${o.catalogId}:${o.counterKey}=${o.value}`).sort();
          assert.deepEqual(norm(jdCounters), norm(liveCounters), `${sess.profile.seed}#${row.id} counters`);
        }
        jdVis = jdAfter;
        checked++;
      }
      assert.ok(checked >= 25, `expected >=25 checked intents, got ${checked}`);
    }
  } finally {
    await server.stop();
  }
});
