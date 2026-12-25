import { bossScenario } from '../../dist/src/advisor/boss-scenario.js';
import { estimateFastBlindMc } from '../../dist/src/advisor/fast-blind-mc.js';

export function planTacticalLuchador(visible, state) {
 if (!state || visible.state !== 'SELECTING_HAND' || visible.round?.hands_played !== 0
   || visible.blinds?.boss?.status !== 'CURRENT') return null;
 const cards = visible.jokers?.cards ?? [];
 const index = cards.findIndex(j => j.key === 'j_luchador' && !j.state?.hidden && !j.state?.eternal
   && !j.modifier?.eternal && !j.state?.includes?.('HIDDEN') && !j.state?.includes?.('ETERNAL')
   && !j.stickers?.includes('eternal'));
 if (index < 0 || cards.some(j => j.key === 'j_chicot')) return null;
 const disabled = bossScenario(state, true);
 if (!disabled) return null;
 const opts = { shop2B: true, samples: 8, strictObservedCounters: true };
 const active = estimateFastBlindMc(state, opts);
 if (active.status !== 'estimated' || active.winProb >= 0.875) return null;
 const rescued = estimateFastBlindMc(disabled, { ...opts, clearBossCardDebuffs: true });
 if (rescued.status !== 'estimated') return null;
 const materialGain = rescued.winProb - active.winProb >= 0.25;
 const lethalRestriction = active.winCount === 0 && rescued.meanRelativeDeficit + 0.25 < active.meanRelativeDeficit;
 if (!materialGain && !lethalRestriction) return null;
 return { method: 'sell', params: { joker: index }, reason: 'Vende Luchador para desactivar ' + visible.blinds.boss.name + '.' };
}
