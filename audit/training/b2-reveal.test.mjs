import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateRevealSamples,
  buildShopRevealTableArtifact,
  serializeShopRevealTableTs,
} from './build-shop-reveal-b2.mjs';
import { SHOP_REVEAL_TABLE_B2 } from '../../dist/src/advisor/models/shop-reveal-b2.js';

test('PR B2.5 compilador de tabla de revelaciones: agregación jerárquica, corte n>=30, compuerta >=90% y hash determinista', () => {
  // Build 32 seeds for bucket A (meets n>=30) and 10 seeds for bucket B (filtered out <30)
  const records = [];
  for (let s = 0; s < 32; s++) {
    const seedKey = `train-seed-${s}`;
    // Two states in same seed must average within seed FIRST (no seed overweighting!)
    records.push({
      seedKey,
      keys: [
        'reroll:2|blue:white:initially_unlocked|A1-3|small|coreA',
        'reroll:2|blue:white:initially_unlocked|*|small|coreA',
        'reroll:2|blue:white:initially_unlocked|*|*|coreA',
      ],
      meanDeltaF: { deltaProxyLogScore: s === 0 ? 1.0 : 0.2 },
      meanDeltaJ: s === 0 ? 0.5 : 0.1,
    });
    if (s === 0) {
      // Extra 9 duplicate states for seed 0: seed 0 still counts as 1/32, NOT 10/41!
      for (let extra = 0; extra < 9; extra++) {
        records.push({
          seedKey,
          keys: [
            'reroll:2|blue:white:initially_unlocked|A1-3|small|coreA',
            'reroll:2|blue:white:initially_unlocked|*|small|coreA',
            'reroll:2|blue:white:initially_unlocked|*|*|coreA',
          ],
          meanDeltaF: { deltaProxyLogScore: 1.0 },
          meanDeltaJ: 0.5,
        });
      }
    }
  }
  for (let s = 0; s < 10; s++) {
    records.push({
      seedKey: `rare-seed-${s}`,
      keys: [
        'pack:spectral:mega:2|blue:white:initially_unlocked|A7-8|boss|coreB',
        'pack:spectral:mega:2|blue:white:initially_unlocked|*|boss|coreB',
        'pack:spectral:mega:2|blue:white:initially_unlocked|*|*|coreB',
      ],
      meanDeltaF: { deltaProxyLogScore: 0.4 },
      meanDeltaJ: 0,
    });
  }

  const entries = aggregateRevealSamples(records, 30);
  const keyA = 'reroll:2|blue:white:initially_unlocked|A1-3|small|coreA';
  const keyB = 'pack:spectral:mega:2|blue:white:initially_unlocked|*|*|coreB';
  assert.ok(entries[keyA], 'bucket con 32 semillas debe conservarse');
  assert.equal(entries[keyB], undefined, 'bucket con 10 semillas (<30) debe omitirse');
  assert.equal(entries[keyA].seedCount, 32);
  assert.equal(entries[keyA].stateCount, 41);
  // Seed-averaged deltaProxyLogScore = (1.0 + 31 * 0.2) / 32 = 0.225 (NOT (10*1.0 + 31*0.2)/41 = 0.395!)
  assert.ok(Math.abs(entries[keyA].meanDeltaF.deltaProxyLogScore - 0.225) < 1e-5);
  assert.ok(entries[keyA].standardErrorJ > 0);

  // Coverage & regret promotion gates
  const lowCov = buildShopRevealTableArtifact({
    entries,
    coveragePct: 89.5,
    tableRegretVsRef: 0.05,
    b24RegretVsRef: 0.20,
    trainSeedCount: 32,
    corpusHash: 'abc',
  });
  assert.equal(lowCov.promoted, false, 'cobertura < 90% mantiene tabla en sombra');

  const badRegret = buildShopRevealTableArtifact({
    entries,
    coveragePct: 95,
    tableRegretVsRef: 0.25,
    b24RegretVsRef: 0.20,
    trainSeedCount: 32,
    corpusHash: 'abc',
  });
  assert.equal(badRegret.promoted, false, 'regret mayor que B2.4 bloquea promoción');

  const okPromoted = buildShopRevealTableArtifact({
    entries,
    coveragePct: 92,
    tableRegretVsRef: 0.12,
    b24RegretVsRef: 0.20,
    trainSeedCount: 32,
    corpusHash: 'abc',
  });
  assert.equal(okPromoted.promoted, true);
  assert.equal(okPromoted.tableHash, lowCov.tableHash, 'tableHash determinista respecto a entries');

  const serialized = serializeShopRevealTableTs(okPromoted);
  assert.match(serialized, /export const SHOP_REVEAL_TABLE_B2/);
  assert.match(serialized, new RegExp(okPromoted.tableHash));

  // Verify preloaded production table artifact schema
  assert.equal(SHOP_REVEAL_TABLE_B2.tableVersion, 'shop-reveal-b2-1');
  assert.equal(SHOP_REVEAL_TABLE_B2.minSeeds, 30);
  assert.ok(typeof SHOP_REVEAL_TABLE_B2.tableHash === 'string' && SHOP_REVEAL_TABLE_B2.tableHash.length > 0);
});
