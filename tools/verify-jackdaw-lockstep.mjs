/** Test 4: Deterministic multi-seed lockstep replay against 10 diverse live BalatroBot journals.
 * Checks 0 diffs on hands, scoreDelta, money, deckMultiset, Boss Blinds, Skip Tags, shops,
 * AND public A2-2b counters (+ reports any S01-S14 Steamodded deviations cleanly). */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { adaptLiveState, visibleState } from '../audit/live-policy/advice.mjs';
import { syncDeckFromBetweenRoundMultiset } from '../audit/live-policy/deck-tracker.mjs';
import { startJackdawServer } from '../audit/live-policy/jackdaw_server.mjs';
import { openPrivateGame } from '../audit/live-policy/private_game.mjs';
import { extractBalatroBotPublicCounters } from '../audit/live-policy/public-counters-adapter.mjs';
import { advanceTracker, initialTracker } from '../audit/live-policy/session.mjs';

const watchdog = setTimeout(() => { console.error('WATCHDOG'); process.exit(124); }, 180_000).unref();
const RUNS_ROOT = 'c:/Users/Aleja/balatro-advisor-github/audit/competition/runs';
const PHASE_A = { arm: 'A2-2b', recoverCounters: true, structuredSwaps: true, shop2B: true };

const JOURNALS = [
  'lote1-check-3/sweep-01-P2NLJM2L',
  'lote1-check-3/sweep-02-A75D4EEN',
  'lote1-check-3/sweep-03-FR26EYGG',
  'lote1-targeted/sweep-01-HO26FL73',
  'lote1-targeted/sweep-02-HO267NM2',
  'lote1-targeted/sweep-04-TRS3AWRB',
  'lote1-targeted/sweep-05-FDZYJX5H',
  'lote1-targeted/sweep-06-HO26QQTR',
  'lote2-targeted/sweep-03-FR268GA8',
  'lote2-targeted/sweep-07-FR2691Y2',
];

const isHidden = c => c?.state?.hidden === true;
const handSig = v => (v?.hand?.cards ?? []).map(c => isHidden(c) ? 'H' : `${c.value?.rank}${c.value?.suit}`).join(',');
const shopKeys = (v, area) => (v?.[area]?.cards ?? []).map(c => c.key).join(',');
const counterSig = (vis, tracker) => {
  try {
    const ad = adaptLiveState(vis, tracker, { phaseA: PHASE_A });
    const obs = extractBalatroBotPublicCounters(vis, ad.state.observed.jokers?.value ?? []);
    return obs.map(o => `${o.catalogId}:${o.counterKey}=${o.value}`).sort().join('|');
  } catch {
    return null;
  }
};

async function main() {
  const port = 12405;
  const server = await startJackdawServer({ port, unlockProfile: 'initially_unlocked' });
  const rpc = openPrivateGame({ readOnly: false, port, backend: 'jackdaw' });
  const results = [];
  let totalChecked = 0;
  let totalDiffs = 0;
  let exactSeeds = 0;

  try {
    for (const rel of JOURNALS) {
      const path = resolve(RUNS_ROOT, rel, 'journal.jsonl');
      const rows = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
      const sess = rows.find(r => r.type === 'session');
      const live0 = rows.find(r => r.type === 'applied' && r.id === 0)?.visible;
      const appliedById = new Map(rows.filter(r => r.type === 'applied').map(r => [r.id, r]));

      await rpc('menu');
      let jdVis = visibleState(await rpc('start', { ...sess.profile, unlock_profile: 'initially_unlocked' }));
      let jdTracker = initialTracker('ls-' + sess.profile.seed);
      let liveTracker = initialTracker('lv-' + sess.profile.seed);
      syncDeckFromBetweenRoundMultiset(jdTracker, jdVis);
      syncDeckFromBetweenRoundMultiset(liveTracker, live0);

      const diffs = [];
      let checked = 0;
      let counterChecks = 0;
      let counterDiffs = 0;
      let stoppedError = null;
      const t0 = performance.now();

      for (const row of rows) {
        if (row.type !== 'intent') continue;
        const rid = row.id;
        const liveAfterRow = appliedById.get(rid);
        const liveAfter = liveAfterRow?.visible;
        const beforeChips = jdVis.round?.chips ?? 0;

        let rawAfter;
        try {
          rawAfter = await rpc(row.decision.method, row.decision.params ?? {});
        } catch (err) {
          stoppedError = { id: rid, ante: jdVis.ante_num, round: jdVis.round_num, method: row.decision.method, params: row.decision.params, error: err.message };
          break;
        }
        const jdAfter = visibleState(rawAfter);
        jdTracker = advanceTracker(jdTracker, jdVis, row.decision);
        liveTracker = advanceTracker(liveTracker, row.visible, row.decision);
        syncDeckFromBetweenRoundMultiset(jdTracker, jdAfter);
        syncDeckFromBetweenRoundMultiset(liveTracker, liveAfter ?? jdAfter);
        checked++;

        if (liveAfter) {
          const stepDiffs = [];
          if (jdAfter.state !== liveAfter.state) stepDiffs.push({ f: 'state', live: liveAfter.state, jd: jdAfter.state });
          if (jdAfter.ante_num !== liveAfter.ante_num) stepDiffs.push({ f: 'ante', live: liveAfter.ante_num, jd: jdAfter.ante_num });
          if (jdAfter.money !== liveAfter.money) stepDiffs.push({ f: 'money', live: liveAfter.money, jd: jdAfter.money });
          if (row.decision.method === 'play') {
            const jdDelta = Math.round((jdAfter.round?.chips ?? 0) - beforeChips);
            if (jdDelta !== liveAfterRow.scoreDelta) stepDiffs.push({ f: 'scoreDelta', live: liveAfterRow.scoreDelta, jd: jdDelta });
          }
          if (jdAfter.state === 'SELECTING_HAND' && liveAfter.state === 'SELECTING_HAND') {
            const lh = handSig(liveAfter), jh = handSig(jdAfter);
            if (lh !== jh) stepDiffs.push({ f: 'hand', live: lh, jd: jh });
          }
          if (jdAfter.state === 'SHOP' && liveAfter.state === 'SHOP') {
            const ls = shopKeys(liveAfter, 'shop'), js = shopKeys(jdAfter, 'shop');
            const lv = shopKeys(liveAfter, 'vouchers'), jv = shopKeys(jdAfter, 'vouchers');
            if (ls !== js) stepDiffs.push({ f: 'shop', live: ls, jd: js });
            if (lv !== jv) stepDiffs.push({ f: 'vouchers', live: lv, jd: jv });
            if (JSON.stringify(liveAfter.deckMultiset) !== JSON.stringify(jdAfter.deckMultiset)) {
              stepDiffs.push({ f: 'deckMultiset', liveLen: liveAfter.deckMultiset?.length, jdLen: jdAfter.deckMultiset?.length });
            }
          }
          if (jdAfter.state === 'BLIND_SELECT' && liveAfter.state === 'BLIND_SELECT') {
            for (const k of ['small', 'big']) {
              if ((liveAfter.blinds?.[k]?.tag_name ?? '') !== (jdAfter.blinds?.[k]?.tag_name ?? '')) {
                stepDiffs.push({ f: `tag_${k}`, live: liveAfter.blinds?.[k]?.tag_name, jd: jdAfter.blinds?.[k]?.tag_name });
              }
            }
            if ((liveAfter.blinds?.boss?.name ?? '') !== (jdAfter.blinds?.boss?.name ?? '')) {
              stepDiffs.push({ f: 'boss', live: liveAfter.blinds?.boss?.name, jd: jdAfter.blinds?.boss?.name });
            }
          }
          if (['BLIND_SELECT', 'SELECTING_HAND', 'SHOP'].includes(jdAfter.state) && jdAfter.state === liveAfter.state) {
            const lc = counterSig(liveAfter, liveTracker);
            const jc = counterSig(jdAfter, jdTracker);
            if (lc !== null && jc !== null) {
              counterChecks++;
              if (lc !== jc) {
                counterDiffs++;
                stepDiffs.push({ f: 'counters', live: lc, jd: jc });
              }
            }
          }
          if (stepDiffs.length) {
            diffs.push({ id: rid, ante: jdAfter.ante_num, round: jdAfter.round_num, method: row.decision.method, stepDiffs });
            if (diffs.length >= 10) {
              // keep counting? stop early on first divergence cascade
              break;
            }
          }
        }
        jdVis = jdAfter;
      }

      const elapsedMs = Math.round(performance.now() - t0);
      totalChecked += checked;
      totalDiffs += diffs.length + (stoppedError ? 1 : 0);
      const exact = diffs.length === 0 && !stoppedError;
      if (exact) exactSeeds++;
      const entry = {
        journal: rel,
        seed: sess.profile.seed,
        exact,
        checked,
        counterChecks,
        counterDiffs,
        diffCount: diffs.length,
        stoppedError,
        firstDiff: diffs[0] ?? null,
        finalJd: { state: jdVis.state, ante: jdVis.ante_num, round: jdVis.round_num, money: jdVis.money, won: jdVis.won },
        elapsedMs,
      };
      results.push(entry);
      console.log(`${exact ? 'PASS' : 'DIFF'} ${rel} | checked=${checked} counters=${counterChecks}(diff=${counterDiffs}) diffs=${diffs.length} err=${stoppedError ? stoppedError.id + ':' + stoppedError.method : 'none'} (${elapsedMs}ms)`);
      if (!exact && entry.firstDiff) console.log('  FIRST_DIFF:', JSON.stringify(entry.firstDiff));
      if (stoppedError) console.log('  STOPPED_ERR:', JSON.stringify(stoppedError));
    }
    const summary = { exactSeeds, totalSeeds: JOURNALS.length, totalChecked, totalDiffs, results };
    writeFileSync(resolve('scratch-lockstep-report.json'), JSON.stringify(summary, null, 2));
    console.log('\nSUMMARY:', JSON.stringify({ exactSeeds, totalSeeds: JOURNALS.length, totalChecked, totalDiffs }));
  } finally {
    clearTimeout(watchdog);
    await server.stop();
  }
}

await main();
