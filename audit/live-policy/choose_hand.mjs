// Pilot-only blind decision facade (P1 deterministic round-engine).
// Preserves the public signatures of P0 without duplicating policy logic,
// makes zero game requests, and never feeds heuristic estimates into Advisor H1/H2 state.
import {
  chooseHandViaP1,
  observedMouthLock as observedMouthLockAdapter,
  pilotEstimateScoreCompat,
} from './round-adapter.mjs';

export function observedMouthLock(visible, previous) {
  return observedMouthLockAdapter(visible, previous);
}

/** Visible-only heuristic hand scorer compatibility facade. */
export function pilotEstimateScore(selected, held, visible, boss, roster, mouthLock) {
  return pilotEstimateScoreCompat(selected, held, visible, boss, roster, mouthLock);
}

/** Select one legal in-round RPC command (`play` or `discard`) via P1 round-engine. */
export function chooseHand(visible, adapted, previousMouthLock, drawBelief, jokerBelief) {
  return chooseHandViaP1(visible, adapted, previousMouthLock, drawBelief, jokerBelief);
}
