/** Offline deterministic replay of P1 over the 66 decisions of the 8 Block B fatal blinds
 * in `audit/competition/runs/val50-fullh1-2.1-mc/` (strictly read-only, H1-clean, zero future leakage). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adaptLiveState } from './advice.mjs';
import { chooseHand, observedMouthLock } from './choose_hand.mjs';
import { chooseHandWithExternalTiming } from './round-adapter.mjs';
import { createRoundBeliefTracker } from './round-belief.mjs';

const REPO = resolve(new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const VAL_ROOT = resolve(REPO, 'audit/competition/runs/val50-fullh1-2.1-mc');

export const BLOCK_B_CASES = [
  { dir: 'p2/sweep-11-VL5A1M3H', seed: 'VL5A1M3H', minId: 13, maxId: 20, highlight: '14–16 Tréboles vs QQ (15: K♣ empata a 60)' },
  { dir: 'p1/sweep-03-VL5AH84C', seed: 'VL5AH84C', minId: 17, maxId: 24, highlight: '17 conservar K♣ retenido por Baron' },
  { dir: 'p1/sweep-13-VL5A3GTZ', seed: 'VL5A3GTZ', minId: 197, maxId: 205, highlight: '197–199 K♠/K♦, coste Ramen y The Tooth con Bull' },
  { dir: 'p2/sweep-10-VL5A737W', seed: 'VL5A737W', minId: 105, maxId: 112, highlight: '109 QQ44=696 vs QQQ44=584 y repetición Card Sharp' },
  { dir: 'p1/sweep-16-VL5AHZJQ', seed: 'VL5AHZJQ', minId: 101, maxId: 108, highlight: '102–104 jugar sobre cuota (1.940/1.840/1.740 vs 1.367)' },
  { dir: 'p2/sweep-03-VL5AH29L', seed: 'VL5AH29L', minId: 108, maxId: 115, highlight: '108–109 ocultas; 110 A♣ y Q♣ + coste Ramen' },
  { dir: 'p1/sweep-09-VL5AE2M5', seed: 'VL5AE2M5', minId: 160, maxId: 168, highlight: '163 jugar 7.310 vs 6.454,4; 165 conservar A♥' },
  { dir: 'p3/sweep-10-VL5AT77G', seed: 'VL5AT77G', minId: 234, maxId: 241, highlight: '235–237 distinguir 4433=12.030 de 333=3.845 + Ramen/Blue' },
];

function fmtCards(visible, indices) {
  const hand = visible.hand?.cards ?? [];
  return indices.map(i => {
    const c = hand[i];
    if (!c) return `${i}:?`;
    if (c.state?.hidden) return `${i}:HID`;
    return `${i}:${c.value.rank}${c.value.suit}${c.state?.debuff ? '[D]' : ''}`;
  }).join(',');
}

function sameAction(p0, p1) {
  if (p0.method !== p1.method) return false;
  const a = [...(p0.params?.cards ?? [])].sort((x, y) => x - y);
  const b = [...(p1.params?.cards ?? [])].sort((x, y) => x - y);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function assertLegalDecision(visible, decision) {
  assert.ok(decision.method === 'play' || decision.method === 'discard', 'Método ilegal');
  const cards = decision.params?.cards;
  const handLen = visible.hand?.cards?.length ?? 0;
  const limit = Math.min(5, visible.hand?.highlighted_limit ?? 5, handLen);
  assert.ok(Array.isArray(cards) && cards.length >= 1 && cards.length <= limit, `Longitud ilegal: ${JSON.stringify(cards)}`);
  assert.equal(new Set(cards).size, cards.length, 'Índices duplicados');
  for (const idx of cards) {
    assert.ok(Number.isSafeInteger(idx) && idx >= 0 && idx < handLen, `Índice fuera de rango: ${idx}`);
  }
  if (decision.method === 'discard') {
    assert.ok((visible.round?.discards_left ?? 0) > 0, 'Descarte ilegal sin descartes restantes');
  }
  // Strict H1: no deckMultiset in SELECTING_HAND
  assert.equal(Object.hasOwn(visible, 'deckMultiset'), false, 'Fuga H1: deckMultiset presente en SELECTING_HAND');
}

export function runBlockBReplay() {
  const results = [];
  let totalDecisions = 0;
  let changedMethod = 0;
  let changedCards = 0;
  let missedGuaranteedFinishes = 0;
  const coreTimes = [];
  const totalTimes = [];
  const mustFlipPlay = new Map([
    ['VL5AHZJQ:102', false],
    ['VL5AHZJQ:103', false],
    ['VL5AHZJQ:104', false],
    ['VL5AE2M5:163', false],
  ]);

  for (const spec of BLOCK_B_CASES) {
    const journalPath = resolve(VAL_ROOT, spec.dir, 'journal.jsonl');
    const rows = readFileSync(journalPath, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
    const appliedById = new Map(rows.filter(r => r.type === 'applied').map(r => [r.id, r]));

    // Build observable prefix strictly up to each intent in the fatal blind (never reading future rows).
    const belief = createRoundBeliefTracker();
    const initialApplied = appliedById.get(0);
    if (initialApplied) belief.observeBetweenRound(initialApplied.visible, initialApplied.tracker);

    let mouthLock;
    const caseDecisions = [];
    let firstDivergence = null;

    for (const row of rows) {
      if (row.type !== 'intent') continue;
      if (row.id > spec.maxId) break;
      const afterRow = appliedById.get(row.id);

      // Consult P1 strictly BEFORE applying the historical action for target blind decisions.
      if (row.id >= spec.minId && row.id <= spec.maxId && row.visible?.state === 'SELECTING_HAND'
        && (row.decision?.method === 'play' || row.decision?.method === 'discard')) {
        totalDecisions++;
        const vis = row.visible;
        let adapted = null;
        try { adapted = adaptLiveState(vis, row.tracker); } catch { /* clean fallback */ }
        mouthLock = observedMouthLock(vis, mouthLock);
        const drawBelief = belief.getDrawBelief();
        const jokerBelief = belief.getJokerBelief();

        // Check reproducibility: two pure calls produce identical JSON.
        const pure1 = chooseHand(vis, adapted, mouthLock, drawBelief, jokerBelief);
        const pure2 = chooseHand(vis, adapted, mouthLock, drawBelief, jokerBelief);
        assert.equal(JSON.stringify(pure1.decision), JSON.stringify(pure2.decision), `No determinista en ${spec.seed}#${row.id}`);

        const { result: p1, timing } = chooseHandWithExternalTiming(vis, adapted, mouthLock, drawBelief, jokerBelief);
        assertLegalDecision(vis, p1);
        assert.equal(p1.telemetry.scoreHandCalls, 0, 'scoreHandCalls debe ser 0 en vivo');
        assert.equal(p1.telemetry.stageBEvaluations, 0, 'stageBEvaluations debe ser 0');
        assert.ok(p1.telemetry.stageCReevaluations <= 15, 'stageCReevaluations debe ser <= 15');
        assert.equal(p1.decision.projection.samples, 0);
        assert.equal(p1.decision.projection.survivalProbability, null);

        coreTimes.push(timing.coreMs);
        totalTimes.push(timing.totalMs);

        // Verify no missed guaranteed finish: if bestVisiblePlay is exact/floor and >= need, action MUST be play.
        if (p1.decision.bestVisiblePlay
          && (p1.decision.bestVisiblePlay.scoreKind === 'exact' || p1.decision.bestVisiblePlay.scoreKind === 'floor')
          && p1.decision.bestVisiblePlay.score >= p1.decision.projection.scoreRemaining
          && p1.method !== 'play') {
          missedGuaranteedFinishes++;
        }

        const key = `${spec.seed}:${row.id}`;
        if (mustFlipPlay.has(key) && p1.method === 'play') {
          mustFlipPlay.set(key, true);
        }

        const p0 = row.decision;
        const identical = sameAction(p0, p1);
        if (!identical) {
          if (p0.method !== p1.method) changedMethod++;
          else changedCards++;
          if (!firstDivergence) firstDivergence = row.id;
        }

        // External-only comparison: if P1 chose exact same play as historical P0, check observed scoreDelta.
        const observedScoreMatch = (identical && p1.method === 'play' && afterRow && Number.isFinite(afterRow.scoreDelta))
          ? { observed: afterRow.scoreDelta, predicted: p1.best?.score ?? null, exact: afterRow.scoreDelta === p1.best?.score }
          : null;

        caseDecisions.push({
          id: row.id,
          handsLeft: vis.round?.hands_left,
          discardsLeft: vis.round?.discards_left,
          need: p1.need,
          pace: Number(p1.decision.projection.pace.toFixed(1)),
          beliefKind: drawBelief.kind,
          beliefDrawCount: drawBelief.drawCount,
          p0: { method: p0.method, cards: p0.params?.cards ?? [], cardsText: fmtCards(vis, p0.params?.cards ?? []), best: p0.best ? `${p0.best.hand}:${p0.best.score}` : 'null' },
          p1: {
            method: p1.method,
            cards: p1.params.cards,
            cardsText: fmtCards(vis, p1.params.cards),
            best: p1.best ? `${p1.best.hand}:${p1.best.score}(${p1.best.scoreKind})` : 'null',
            reasonCode: p1.decision.primaryReason.reasonCode,
            reason: p1.decision.primaryReason.message,
            secondary: p1.decision.secondaryReasons.map(r => `${r.reasonCode}:${r.message}`),
            evaluation: p1.decision.evaluation,
            rootRows: p1.telemetry.rootRows,
            stageCReevals: p1.telemetry.stageCReevaluations,
            coreMs: timing.coreMs,
          },
          identical,
          observedScoreMatch,
        });
      }

      // Advance round belief strictly with the historical confirmed action.
      if (afterRow) {
        if (row.visible?.state === 'SHOP' || row.visible?.state === 'BLIND_SELECT') {
          belief.observeBetweenRound(row.visible, row.tracker);
        }
        belief.confirmAction({
          actionId: row.id,
          beforeVisible: row.visible,
          decision: row.decision,
          afterVisible: afterRow.visible,
          tracker: afterRow.tracker,
        });
        if (afterRow.visible?.state === 'SELECTING_HAND') {
          mouthLock = observedMouthLock(afterRow.visible, mouthLock);
        } else {
          mouthLock = undefined;
        }
      }
    }

    results.push({
      seed: spec.seed,
      dir: spec.dir,
      highlight: spec.highlight,
      count: caseDecisions.length,
      firstDivergence,
      changedCount: caseDecisions.filter(d => !d.identical).length,
      decisions: caseDecisions,
    });
  }

  assert.equal(totalDecisions, 66, `Se esperaban 66 decisiones del Bloque B, obtenidas ${totalDecisions}`);
  assert.equal(missedGuaranteedFinishes, 0, 'No se puede omitir ningún cierre garantizado');
  for (const [k, ok] of mustFlipPlay.entries()) {
    assert.equal(ok, true, `Decisión sobre cuota obligatoria no cambió a play: ${k}`);
  }

  coreTimes.sort((a, b) => a - b);
  totalTimes.sort((a, b) => a - b);
  const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1))] ?? 0;

  return {
    totalDecisions,
    changedMethod,
    changedCards,
    unchanged: totalDecisions - changedMethod - changedCards,
    missedGuaranteedFinishes,
    mustFlipPlay: Object.fromEntries(mustFlipPlay),
    timing: {
      coreP50: pct(coreTimes, 50),
      coreP95: pct(coreTimes, 95),
      coreMax: coreTimes.at(-1) ?? 0,
      totalP50: pct(totalTimes, 50),
      totalP95: pct(totalTimes, 95),
      totalMax: totalTimes.at(-1) ?? 0,
    },
    cases: results,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const summary = runBlockBReplay();
  console.log(`=== REPLAY P1 BLOQUE B: ${summary.totalDecisions}/66 decisiones legales y reproducibles ===`);
  console.log(`Cambios: ${summary.changedMethod} método (play/discard) + ${summary.changedCards} selección de cartas | Sin cambio: ${summary.unchanged}`);
  console.log(`4 sobre cuota HZJQ/E2M5 -> play: ${JSON.stringify(summary.mustFlipPlay)} | Cierres garantizados omitidos: ${summary.missedGuaranteedFinishes}`);
  console.log(`Latencia núcleo: P50=${summary.timing.coreP50}ms P95=${summary.timing.coreP95}ms max=${summary.timing.coreMax}ms | Total: P50=${summary.timing.totalP50}ms P95=${summary.timing.totalP95}ms max=${summary.timing.totalMax}ms`);
  for (const c of summary.cases) {
    console.log(`\n--- ${c.seed} (${c.count} decs, ${c.changedCount} cambios, 1ª div=#${c.firstDivergence ?? 'ninguna'}) · ${c.highlight} ---`);
    for (const d of c.decisions) {
      const marker = d.identical ? 'SAME' : d.p0.method !== d.p1.method ? 'FLIP' : 'DIFF';
      console.log(`  #${d.id} [${marker}] H=${d.handsLeft} D=${d.discardsLeft} need=${d.need} pace=${d.pace} belief=${d.beliefKind}(${d.beliefDrawCount}) rows=${d.p1.rootRows} reev=${d.p1.stageCReevals} ${d.p1.coreMs}ms`);
      console.log(`     P0: ${d.p0.method} [${d.p0.cardsText}] (best=${d.p0.best})`);
      console.log(`     P1: ${d.p1.method} [${d.p1.cardsText}] (best=${d.p1.best}) [${d.p1.reasonCode}] ${d.p1.reason}`);
      if (d.p1.secondary.length) console.log(`         sec: ${d.p1.secondary.join(' | ')}`);
      if (d.observedScoreMatch) console.log(`         scoreCheck: pred=${d.observedScoreMatch.predicted} obs=${d.observedScoreMatch.observed} exact=${d.observedScoreMatch.exact}`);
    }
  }
}
