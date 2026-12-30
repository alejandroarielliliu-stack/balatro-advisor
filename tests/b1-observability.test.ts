import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assessShopWithSelectiveSim, runSelectiveShopSimulation } from '../src/advisor/selective-sim.js';
import { assessShopShadow, buildSpanishReason } from '../src/advisor/utility-policy.js';
import type { SimulationSignal } from '../src/advisor/strategic-features.js';
import type { GameStateV02 } from '../src/state/model.js';

const fixtures = JSON.parse(readFileSync(new URL('../../tests/fixtures/pr2a-boss-states.json', import.meta.url), 'utf8')) as {
  needle: { state: GameStateV02 };
  vessel: { state: GameStateV02 };
};

function makeNeedleShopState(): GameStateV02 {
  const s = structuredClone(fixtures.needle.state);
  s.phase = 'shop';
  s.observed.shop = structuredClone(fixtures.vessel.state.observed.shop);
  return s;
}

test('selective-sim records scenario/target, quantiles, relativeDeficit, and simulated/inherited provenance', () => {
  const state = makeNeedleShopState();
  const res = assessShopWithSelectiveSim(state, {
    shop2B: true,
    calibrated: true,
    mcRegime: true,
    selectiveSim: { engine: 'fast-mc', samples: 8, maxCandidates: 1, uncertaintyThreshold: 0, budgetMs: 60, now: () => 0 },
  });

  const sim = res.selectiveSim;
  assert.equal(sim.triggered, true);
  assert.equal(sim.provenance, 'simulated');
  assert.equal(sim.samples, 8);
  assert.ok(sim.scenario !== null);
  assert.equal(sim.scenario.blindKind, 'boss');
  assert.equal(sim.scenario.bossName, 'the_needle');
  assert.ok(typeof sim.scenario.ante === 'number' && sim.scenario.ante >= 1);
  assert.ok(typeof sim.scenario.targetChips === 'number' && sim.scenario.targetChips > 0);
  assert.ok(sim.baseQuantiles !== null);
  assert.ok(sim.baseQuantiles.p10 <= sim.baseQuantiles.p50 && sim.baseQuantiles.p50 <= sim.baseQuantiles.p90);
  assert.ok(typeof sim.baseRelativeDeficit === 'number' && Number.isFinite(sim.baseRelativeDeficit));

  const map = sim.simByActionId;
  assert.ok(map !== undefined);
  assert.equal(map.get('hold')?.provenance, 'simulated');
  for (const id of sim.simulatedActionIds) {
    assert.equal(map.get(id)?.provenance, 'simulated');
  }
  const skippedIds = new Set(sim.skippedCandidates.map(s => s.actionId));
  assert.ok(skippedIds.size > 0);
  for (const skipped of sim.skippedCandidates) {
    assert.equal(map.get(skipped.actionId)?.provenance, 'inherited');
  }
  // At least one reveal (reroll/pack) or cutoff candidate must be recorded
  assert.ok(sim.skippedCandidates.some(s => s.reason === 'reveal' || s.reason === 'cutoff'));
});

test('selective-sim marks unavailable provenance when deck is unknown or selectiveSim is disabled', () => {
  const state = makeNeedleShopState();
  const disabled = assessShopWithSelectiveSim(state, { selectiveSim: false });
  assert.equal(disabled.selectiveSim.triggered, false);
  assert.equal(disabled.selectiveSim.provenance, 'unavailable');
  assert.equal(disabled.selectiveSim.samples, 0);
  assert.deepEqual(disabled.selectiveSim.skippedCandidates, []);

  const unknownDeck = makeNeedleShopState();
  unknownDeck.observed.deck = { status: 'unknown', reason: 'test_unknown_deck' };
  const noDeck = assessShopWithSelectiveSim(unknownDeck, {
    selectiveSim: { engine: 'fast-mc', samples: 8, uncertaintyThreshold: 0 },
  });
  assert.equal(noDeck.selectiveSim.triggered, false);
  assert.equal(noDeck.selectiveSim.provenance, 'unavailable');
});

test('selective-sim records budget exhaustion and error skippedCandidates cleanly', () => {
  const state = structuredClone(fixtures.vessel.state);
  const initial = assessShopShadow(state);

  // 1) Simulate budget exhaustion on candidate evaluations after base succeeds
  let callCount = 0;
  const budgetRes = runSelectiveShopSimulation(state, initial, {
    uncertaintyThreshold: 0,
    budgetMs: 8,
    maxCandidates: 3,
    samples: 8,
    estimate: () => {
      callCount++;
      if (callCount === 1) {
        // Busy-wait slightly past the 8 ms deadline so all subsequent candidates hit budget
        const end = performance.now() + 12;
        while (performance.now() < end) { /* wait */ }
        return {
          status: 'estimated',
          sampleCount: 8,
          reachedCount: 4,
          target: 10000,
          medianScore: 9500,
          minScore: 7000,
          maxScore: 12000,
          reason: 'mock',
        } as never;
      }
      return { status: 'unavailable', reason: 'budget_expired' } as never;
    },
  });
  assert.equal(budgetRes.triggered, true);
  assert.equal(budgetRes.budgetExhausted, true);
  assert.ok(budgetRes.skippedCandidates.some(s => s.reason === 'budget'));

  // 2) Simulate non-budget error on candidate evaluations
  let errCalls = 0;
  const errorRes = runSelectiveShopSimulation(state, initial, {
    uncertaintyThreshold: 0,
    budgetMs: 500,
    maxCandidates: 2,
    samples: 8,
    estimate: () => {
      errCalls++;
      if (errCalls === 1) {
        return {
          status: 'estimated',
          sampleCount: 8,
          reachedCount: 3,
          target: 10000,
          medianScore: 8000,
          minScore: 6000,
          maxScore: 11000,
          reason: 'mock',
        } as never;
      }
      return { status: 'unavailable', reason: 'mock_eval_error' } as never;
    },
  });
  assert.equal(errorRes.budgetExhausted, false);
  assert.ok(errorRes.skippedCandidates.some(s => s.reason === 'error'));
});

test('buildSpanishReason reports truthful 0-of-N MC warning, suppresses reassuring proxy text, and preserves save/unknown notes', () => {
  const state = makeNeedleShopState();
  const baseAssessment = assessShopShadow(state);
  const holdEntry = baseAssessment.ranked.find(r => r.candidate.action.kind === 'hold')!;
  const revealEntry = baseAssessment.ranked.find(r => r.candidate.action.revealsHiddenInfo)!;
  assert.ok(holdEntry && revealEntry);

  const zeroSim: SimulationSignal = {
    baseWinRate: 0,
    candidateWinRate: 0,
    candidateSpareHandRate: 0,
    samples: 16,
    winCount: 0,
    provenance: 'simulated',
    scenario: { blindKind: 'boss', ante: 5, bossName: 'the_needle', targetChips: 25000 },
  };
  const optimisticProxy = { ...baseAssessment.baseProxy, logScoreToNextBlind: 0.45 };

  // 1) Hold with optimistic proxy + MC = 0 must suppress "mantiene margen" and report 0 de 16 + scenario
  const holdReason = buildSpanishReason(holdEntry, 'survival', optimisticProxy, zeroSim);
  assert.match(holdReason, /0 de 16 simulaciones superadas/);
  assert.match(holdReason, /Ante 5, jefe the_needle, meta 25000/);
  assert.doesNotMatch(holdReason, /mantiene margen estimado/);

  // 2) Reveal action with MC = 0 preserves unknown-data note ("Contenido oculto")
  const revealReason = buildSpanishReason(revealEntry, 'survival', optimisticProxy, zeroSim);
  assert.match(revealReason, /0 de 16 simulaciones superadas/);
  assert.match(revealReason, /Contenido oculto \(EV de catálogo H1\)/);

  // 3) Explicit save objective preserves save-plan note alongside MC = 0 warning
  const simMap = new Map<string, SimulationSignal>([['hold', zeroSim]]);
  const saved = assessShopShadow(state, {
    objective: { kind: 'shop_plan', need: 'save', purchaseReserve: 25, targetLabel: 'ahorro' } as never,
    simByActionId: simMap,
  });
  assert.equal(saved.selectedAction.kind, 'hold');
  assert.match(saved.shop.reason, /Plan activo de ahorro/);
  assert.match(saved.shop.reason, /0 de 16 simulaciones superadas/);
});
