/** Common Random Numbers (CRN) isolated stream factory for Shadow 2.2 multi-round simulation.
 *
 * Every random domain is keyed strictly by `(worldKey, ante, round, domain, subIndex)` so
 * counterfactual branches (e.g. doing an extra shop reroll, opening a pack, or playing an extra
 * hand) NEVER shift the draw order of the next blind, future shop offers, or upcoming bosses. */
import { createPoolStream } from '../../../dist/src/advisor/shadow22/pool.js';

export const CRN_VERSION = 'shadow22-crn-1';

/** Strict RNG namespace separation across teacher rollouts, d=1/d=2 search, and independent evaluation. */
export const CRN_SCOPES = Object.freeze({
  TEACHER_CRN: 'shadow22-teacher-crn-1',
  SEARCH_D1: 'shadow22-search-d1-1',
  EVAL_INDEP: 'shadow22-eval-indep-1',
});

export const CRN_DOMAINS = Object.freeze({
  BLIND_DRAW: 'blind_draw',
  SHOP_OFFERS: 'shop_offers',
  PACK_OPEN: 'pack_open',
  BOSS_ROLL: 'boss_roll',
  EFFECT_RNG: 'effect_rng',
  SKIP_TAG: 'skip_tag',
});

/** Create an isolated deterministic PRNG stream for `(rngScope, worldKey, ante, round, domain, subIndex)`. */
export function createCrnStream(
  worldKey,
  ante,
  round,
  domain,
  subIndex = 0,
  rngScope = CRN_SCOPES.TEACHER_CRN,
) {
  const safeScope = String(rngScope || CRN_SCOPES.TEACHER_CRN);
  const safeWorld = String(worldKey ?? 'w0');
  const safeAnte = Number.isFinite(ante) ? Math.trunc(ante) : 0;
  const safeRound = Number.isFinite(round) ? Math.trunc(round) : 0;
  const safeDomain = String(domain ?? 'generic');
  const safeSub = Number.isFinite(subIndex) ? Math.trunc(subIndex) : 0;
  return createPoolStream(safeScope, `${safeWorld}|a${safeAnte}|r${safeRound}`, safeDomain, safeSub);
}

/** Deterministic Fisher-Yates shuffle returning a new array without mutating input. */
export function crnShuffle(items, stream) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = stream.nextInt(i + 1);
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/** Draw `k` distinct elements without replacement using `stream` (returns `{ picked, rest }`). */
export function crnDrawWithoutReplacement(items, k, stream) {
  const shuffled = crnShuffle(items, stream);
  const take = Math.max(0, Math.min(k, shuffled.length));
  return {
    picked: shuffled.slice(0, take),
    rest: shuffled.slice(take),
  };
}
