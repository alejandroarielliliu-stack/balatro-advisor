import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_CONTRACT_VERSION,
  EX_POST_FORBIDDEN_KEYS,
  FEATURE_SCHEMA_VERSION,
  findDecisionCaseLeaks,
} from '../src/advisor/decision-contract.js';

test('decision-contract expone versiones congeladas y detecta fugas ex-post y de semilla', () => {
  assert.equal(DECISION_CONTRACT_VERSION, 'decision-contract-1');
  assert.equal(FEATURE_SCHEMA_VERSION, 'features-1');
  assert.ok(EX_POST_FORBIDDEN_KEYS.includes('seed'));
  assert.ok(EX_POST_FORBIDDEN_KEYS.includes('finalAnte'));
  assert.ok(EX_POST_FORBIDDEN_KEYS.includes('clearedNextBlind'));

  const clean = {
    contractVersion: DECISION_CONTRACT_VERSION,
    caseId: 'case-0001',
    runId: 'run-0123456789ab',
    phase: 'shop',
    state: {
      runId: 'run-0123456789ab',
      observed: { shop: { status: 'known', value: { shopId: 'api-shop-run-0123456789ab-3' } } },
    },
  };
  assert.deepEqual(findDecisionCaseLeaks(clean, ['WHITE5A1', 'DV2A11AA']), []);

  const leaky = {
    ...clean,
    finalOutcome: 'won',
    nested: { shopId: 'api-shop-sweep-01-WHITE5A1-3' },
  };
  const leaks = findDecisionCaseLeaks(leaky, ['WHITE5A1']);
  assert.ok(leaks.includes('forbidden_key:$.finalOutcome'));
  assert.ok(leaks.some(entry => entry.includes('seed_token:$.nested.shopId:WHITE5A1')));
});
