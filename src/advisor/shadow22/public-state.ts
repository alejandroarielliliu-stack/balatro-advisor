import { counterSpecs, JOKER_COUNTERS } from '../../catalog/joker-counters.js';
import { jokerResourceDelta } from '../../catalog/joker-resources.js';
import { voucherResources } from '../../catalog/vouchers.js';
import { valueFact } from '../../rules/core.js';
import type { Fact, GameStateV02, JokerInstance } from '../../state/model.js';
import {
  normalizeCanonicalJokerId,
  type CounterConflictRecord,
  type CounterMetadata,
  type CounterProvenance,
  type CounterRejectionRecord,
  type CounterUnit,
  type PublicCounterObservation,
  type PublicCounterRecoveryReport,
} from './contract.js';

const factVal = <T>(fact: Fact<T> | undefined): T | undefined => (fact?.status === 'known' ? fact.value : undefined);

const KEY_UNIT_MAP: Readonly<Record<string, CounterUnit>> = Object.freeze({
  chips: 'chips',
  mult: 'mult',
  greenMult: 'mult',
  x100: 'x100',
  suit: 'suit_index',
  rank: 'rank_value',
  hands: 'hands',
  rounds: 'rounds',
  dollars: 'dollars',
  hSize: 'hand_size',
  handIndex: 'hand_index',
  remaining: 'cards_remaining',
});

/** Canonical counter metadata (unit, min, max, initial) derived directly from Balatro 1.0.1o JOKER_COUNTERS.
 * Strictly UI/frontend reusable and completely decoupled from BalatroBot tooltip parsing. */
export function getCounterMetadata(rawCatalogId: string, counterKey: string): CounterMetadata | null {
  const catalogId = normalizeCanonicalJokerId(rawCatalogId);
  if (catalogId === 'green_joker' && counterKey === 'greenMult') {
    return { unit: 'mult', min: 0, max: null, initial: 0 };
  }
  const spec = counterSpecs(catalogId)[counterKey];
  if (!spec) return null;
  const unit = KEY_UNIT_MAP[counterKey];
  if (!unit) return null;
  return {
    unit,
    min: spec.min,
    max: spec.max ?? null,
    initial: spec.initial,
  };
}

/** Return all canonical counter keys registered for a joker catalogId (including green_joker.greenMult). */
export function canonicalCounterKeys(rawCatalogId: string): readonly string[] {
  const catalogId = normalizeCanonicalJokerId(rawCatalogId);
  const keys = Object.keys(counterSpecs(catalogId));
  if (catalogId === 'green_joker' && !keys.includes('greenMult')) keys.push('greenMult');
  return keys;
}

/** Validate and construct a canonical PublicCounterObservation, preserving units, bounds, and provenance.
 * Rejects non-integers, NaN, out-of-range values, or unregistered keys without ever inventing defaults. */
export function buildPublicCounterObservation(input: {
  instanceId: string;
  catalogId: string;
  counterKey: string;
  value: number;
  provenance: CounterProvenance;
}): { ok: true; observation: PublicCounterObservation } | { ok: false; rejection: CounterRejectionRecord } {
  const catalogId = normalizeCanonicalJokerId(input.catalogId);
  const meta = getCounterMetadata(catalogId, input.counterKey);
  if (!meta) {
    return {
      ok: false,
      rejection: {
        instanceId: input.instanceId,
        catalogId,
        counterKey: input.counterKey,
        rawValue: input.value,
        reason: `Contador no registrado en catálogo para ${catalogId}: ${input.counterKey}.`,
      },
    };
  }
  if (typeof input.value !== 'number' || !Number.isSafeInteger(input.value)) {
    return {
      ok: false,
      rejection: {
        instanceId: input.instanceId,
        catalogId,
        counterKey: input.counterKey,
        rawValue: input.value,
        reason: `Valor no entero o inválido para ${catalogId}.${input.counterKey}.`,
      },
    };
  }
  if (input.value < meta.min || (meta.max !== null && input.value > meta.max)) {
    return {
      ok: false,
      rejection: {
        instanceId: input.instanceId,
        catalogId,
        counterKey: input.counterKey,
        rawValue: input.value,
        reason: `Valor ${input.value} fuera de rango [${meta.min}, ${meta.max ?? '∞'}] para ${catalogId}.${input.counterKey}.`,
      },
    };
  }
  return {
    ok: true,
    observation: {
      instanceId: input.instanceId,
      catalogId,
      counterKey: input.counterKey,
      value: input.value,
      unit: meta.unit,
      min: meta.min,
      max: meta.max,
      provenance: input.provenance,
    },
  };
}

/** Reconcile canonical public counter observations onto a cloned GameStateV02 (H1-strict, side-effect free).
 * Rules:
 * - Never mutates caller `state`.
 * - Never invents missing counters (unknowns remain `{ status: 'unknown', reason }`).
 * - Never overwrites confirmed observations (`manual` / `confirmed_tracker`); logs conflicts explicitly.
 * - Rejects conflicting duplicate tooltip observations for the same instance/key (keeps unknown).
 * - Preserves full counter metadata & recovery report for diagnostics and offline auditing. */
export function reconcilePublicCounters(
  state: GameStateV02,
  observations: readonly PublicCounterObservation[],
  options: { reconcileTurtleBeanHandSize?: boolean } = {},
): { state: GameStateV02; report: PublicCounterRecoveryReport } {
  const next = structuredClone(state);
  const recovered: PublicCounterObservation[] = [];
  const preservedConfirmed: PublicCounterObservation[] = [];
  const conflicts: CounterConflictRecord[] = [];
  const rejected: CounterRejectionRecord[] = [];

  if (next.observed.jokers.status !== 'known') {
    return {
      state: next,
      report: {
        recovered,
        preservedConfirmed,
        conflicts,
        rejected,
        stillUnknown: [],
        handSizeReconciled: false,
      },
    };
  }

  const jokersById = new Map<string, JokerInstance>(
    next.observed.jokers.value.map(j => [j.instanceId, j]),
  );

  // Detect ambiguous duplicate observations for the same (instanceId, counterKey) first.
  const grouped = new Map<string, PublicCounterObservation[]>();
  for (const rawObs of observations) {
    const validated = buildPublicCounterObservation(rawObs);
    if (!validated.ok) {
      rejected.push(validated.rejection);
      continue;
    }
    const obs = validated.observation;
    const joker = jokersById.get(obs.instanceId);
    if (!joker) {
      rejected.push({
        instanceId: obs.instanceId,
        catalogId: obs.catalogId,
        counterKey: obs.counterKey,
        rawValue: obs.value,
        reason: 'Instancia de comodín no presente en observed.jokers.',
      });
      continue;
    }
    if (normalizeCanonicalJokerId(joker.catalogId) !== obs.catalogId) {
      rejected.push({
        instanceId: obs.instanceId,
        catalogId: obs.catalogId,
        counterKey: obs.counterKey,
        rawValue: obs.value,
        reason: `Identificador de comodín inconsistente (${obs.catalogId} vs ${joker.catalogId}).`,
      });
      continue;
    }
    const gKey = `${obs.instanceId}::${obs.counterKey}`;
    const arr = grouped.get(gKey) ?? [];
    arr.push(obs);
    grouped.set(gKey, arr);
  }

  for (const [, group] of grouped) {
    const first = group[0]!;
    const joker = jokersById.get(first.instanceId)!;
    const distinctValues = new Set(group.map(g => g.value));
    const existing = joker.counters[first.counterKey];

    if (distinctValues.size > 1) {
      // Ambiguous observations for the same counter: never overwrite confirmed; otherwise keep unknown.
      conflicts.push({
        instanceId: first.instanceId,
        catalogId: first.catalogId,
        counterKey: first.counterKey,
        existingValue: existing?.status === 'known' ? existing.value : first.value,
        existingSource: existing?.status === 'known' ? existing.source : first.provenance,
        observedValue: group.find(g => g.value !== first.value)!.value,
        observedProvenance: group.find(g => g.value !== first.value)!.provenance,
        resolution: existing?.status === 'known' ? 'preserved_confirmed' : 'kept_unknown_ambiguous',
      });
      continue;
    }

    if (existing?.status === 'known') {
      if (existing.value === first.value) {
        preservedConfirmed.push(first);
      } else {
        conflicts.push({
          instanceId: first.instanceId,
          catalogId: first.catalogId,
          counterKey: first.counterKey,
          existingValue: existing.value,
          existingSource: existing.source,
          observedValue: first.value,
          observedProvenance: first.provenance,
          resolution: 'preserved_confirmed',
        });
      }
      continue;
    }

    // Apply validated public counter while preserving exact GameStateV02 Fact contract.
    if (Object.hasOwn(joker.counters, first.counterKey) || canonicalCounterKeys(joker.catalogId).includes(first.counterKey)) {
      joker.counters[first.counterKey] = valueFact(first.value);
      recovered.push(first);
    }
  }

  // Optional Turtle Bean handSize reconciliation: only if handSize is currently unknown solely
  // due to missing Turtle Bean hSize and every owned Turtle Bean now has a known hSize.
  let handSizeReconciled = false;
  if (
    options.reconcileTurtleBeanHandSize !== false
    && next.observed.resources.handSize.status === 'unknown'
    && next.observed.deckId.status === 'known'
    && next.observed.outOfScope.status === 'known'
  ) {
    const owned = next.observed.jokers.value;
    const beans = owned.filter(j => normalizeCanonicalJokerId(j.catalogId) === 'turtle_bean');
    if (beans.length > 0 && beans.every(b => b.counters.hSize?.status === 'known')) {
      const base = voucherResources(next.observed.deckId.value, next.observed.outOfScope.value.vouchers);
      const delta = jokerResourceDelta(owned.map(j => j.catalogId));
      const beanBonus = beans.reduce((sum, b) => sum + (factVal(b.counters.hSize) ?? 0), 0);
      const computed = base.handSize + delta.handSize + beanBonus;
      if (Number.isSafeInteger(computed) && computed >= 1) {
        next.observed.resources.handSize = valueFact(computed);
        handSizeReconciled = true;
      }
    }
  }

  const stillUnknown: string[] = [];
  for (const joker of next.observed.jokers.value) {
    for (const [key, fact] of Object.entries(joker.counters)) {
      if (fact.status === 'unknown') {
        stillUnknown.push(`${normalizeCanonicalJokerId(joker.catalogId)}.${key}`);
      }
    }
  }

  return {
    state: next,
    report: {
      recovered,
      preservedConfirmed,
      conflicts,
      rejected,
      stillUnknown,
      handSizeReconciled,
    },
  };
}

/** Enumerate all supported counter keys across the catalog for documentation and tests. */
export function listAllCatalogCounterSpecs(): readonly { catalogId: string; counterKey: string; meta: CounterMetadata }[] {
  const out: { catalogId: string; counterKey: string; meta: CounterMetadata }[] = [];
  for (const catalogId of Object.keys(JOKER_COUNTERS)) {
    for (const counterKey of Object.keys(JOKER_COUNTERS[catalogId]!)) {
      const meta = getCounterMetadata(catalogId, counterKey);
      if (meta) out.push({ catalogId, counterKey, meta });
    }
  }
  const greenMeta = getCounterMetadata('green_joker', 'greenMult');
  if (greenMeta) out.push({ catalogId: 'green_joker', counterKey: 'greenMult', meta: greenMeta });
  return out;
}
