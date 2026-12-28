/** Token-optimized live-play harness wrapping audit/live-policy/{session,choose_hand,advice,compare,private_game,triage}.mjs.
 * Never consults Advisor during play; compare/triage run strictly offline after the run ends. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { adaptLiveState, visibleState } from './advice.mjs';
import { chooseHand, observedMouthLock } from './choose_hand.mjs';
import { planJokerOrder } from './joker_order.mjs';
import { openPrivateGame, parsePort, resetToMenu } from './private_game.mjs';
import { syncDeckFromBetweenRoundMultiset } from './deck-tracker.mjs';
import { createRoundBeliefTracker } from './round-belief.mjs';
import {
  BossEntryDesyncError,
  bossTagRerollExpectedFrom,
  detectBossEntryDesync,
  settleVisibleWithMeta,
} from './rpc-settle.mjs';
import { advanceTracker, assertDecision, initialTracker, readJournal } from './session.mjs';
import { runTriage } from './triage.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = v => createHash('sha256').update(v).digest('hex');
const currentBlind = v => Object.entries(v.blinds ?? {}).find(([, b]) => ['SELECT', 'CURRENT'].includes(b.status));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PLANET_TO_HAND = {
  c_pluto: 'High Card',
  c_mercury: 'Pair',
  c_uranus: 'Two Pair',
  c_venus: 'Three of a Kind',
  c_saturn: 'Straight',
  c_jupiter: 'Flush',
  c_earth: 'Full House',
  c_mars: 'Four of a Kind',
  c_neptune: 'Straight Flush',
  c_planet_x: 'Five of a Kind',
  c_ceres: 'Flush House',
  c_eris: 'Flush Five',
};

const INSTANT_SHOP_TAROTS = new Set([
  'c_fool', 'c_high_priestess', 'c_emperor', 'c_hermit',
  'c_wheel_of_fortune', 'c_temperance', 'c_judgement',
]);

function versionManifest() {
  const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', windowsHide: true });
  const patch = git('diff', 'HEAD', '--', 'src/advisor', 'src/rules', 'src/run', 'src/state', 'src/catalog');
  const paths = [
    'dist/src/advisor/run-diagnosis.js',
    'dist/src/advisor/blind-guidance.js',
    'dist/src/reference/efhiii-scoring.js',
    'tools/reference/efhiii/provenance.json',
  ];
  return {
    git: git('rev-parse', 'HEAD').trim(),
    workerHashes: Object.fromEntries(paths.map(p => [p, sha(readFileSync(resolve(REPO, p)))])),
    localPatch: patch,
  };
}

function logger(path, firstId = 1) {
  let id = firstId;
  return {
    nextId: () => id++,
    write: row => appendFileSync(path, JSON.stringify({ ...row, recordedAt: new Date().toISOString() }) + '\n'),
  };
}

function fmtMod(m, st) {
  const parts = [];
  if (m?.edition && m.edition !== 'NONE' && m.edition !== 'BASE') parts.push(m.edition.toLowerCase());
  if (m?.enhancement && m.enhancement !== 'NONE') parts.push(m.enhancement.toLowerCase());
  if (m?.seal && m.seal !== 'NONE') parts.push('seal:' + m.seal.toLowerCase());
  if (m?.eternal) parts.push('eternal');
  if (m?.perishable) parts.push('perishable');
  if (m?.rental) parts.push('rental');
  if (st?.debuff) parts.push('DEBUFF');
  if (st?.hidden) parts.push('HIDDEN');
  return parts.length ? `[${parts.join(',')}]` : '';
}

function extractDynamicEffect(effect) {
  const s = String(effect ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/All abilities are disabled/i.test(s)) return 'DISABLED';
  const cur = /\(Currently [^)]+\)/i.exec(s);
  if (cur) return cur[0];
  const lead = /^([+X]\d+(?:\.\d+)?\s+(?:Chips|Mult))/i.exec(s);
  if (lead && /loses|per round|remaining/i.test(s)) return lead[1];
  return '';
}

function fmtCard(c, i, { slimEffect = false } = {}) {
  if (c.state?.hidden) return `${i}:[HIDDEN]`;
  const mod = fmtMod(c.modifier, c.state);
  const price = c.cost?.buy !== undefined ? ` $${c.cost.buy}` : '';
  const sell = c.cost?.sell !== undefined ? ` (sell$${c.cost.sell})` : '';
  const rawEff = c.value?.effect ? String(c.value.effect).replace(/\s+/g, ' ').trim() : '';
  const effText = slimEffect
    ? extractDynamicEffect(rawEff)
    : rawEff.length <= 92
      ? rawEff
      : rawEff.slice(0, 72) + (extractDynamicEffect(rawEff) ? ' ' + extractDynamicEffect(rawEff) : '…');
  const eff = effText ? ` {${effText}}` : '';
  const rankSuit = c.value?.rank && c.value?.suit ? `${c.value.rank}${c.value.suit}` : '';
  const name = rankSuit || c.label || c.key;
  const keyTag = rankSuit ? '' : `(${c.key})`;
  return `${i}:${name}${keyTag}${mod}${price}${sell}${eff}`;
}

export function compactView(v, extra = {}) {
  const slim = Boolean(extra.slim);
  const prev = extra.prevVisible ?? null;
  const prevJokerIds = new Set((prev?.jokers?.cards ?? []).map(j => j.id));
  const blind = currentBlind(v);
  const lines = [];
  const status = v.won ? 'WON' : v.state;
  const r = v.round ?? {};
  lines.push(
    `STATE=${status} Ante=${v.ante_num} Round=${v.round_num} $${v.money} ` +
    `H=${r.hands_left ?? '-'} D=${r.discards_left ?? '-'} Reroll=$${r.reroll_cost ?? '-'}`
  );
  if (blind) {
    const [kind, b] = blind;
    const tag = b.tag_name ? ` tag=${b.tag_name}(${b.tag_effect ?? ''})` : '';
    lines.push(`BLIND=${kind} "${b.name}" target=${b.score} chips=${r.chips ?? 0}${tag}`);
  }
  const sameShopBoss = slim && prev?.state === 'SHOP' && v.state === 'SHOP'
    && prev?.blinds?.boss?.name === v.blinds?.boss?.name;
  if (v.blinds?.boss && !sameShopBoss) {
    const boss = v.blinds.boss;
    lines.push(`BOSS="${boss.name}" target=${boss.score} (${boss.effect ?? ''})`);
  }
  const jokers = v.jokers?.cards ?? [];
  lines.push(`JOKERS(${jokers.length}/${v.jokers?.limit ?? '?'}): ${
    jokers.length
      ? jokers.map((j, i) => fmtCard(j, i, { slimEffect: slim && prevJokerIds.has(j.id) })).join(' | ')
      : 'none'
  }`);
  const cons = v.consumables?.cards ?? [];
  if (cons.length) lines.push(`CONS(${cons.length}/${v.consumables?.limit ?? '?'}): ${cons.map((c, i) => fmtCard(c, i)).join(' | ')}`);
  const usedV = Object.keys(v.used_vouchers ?? {});
  const prevV = Object.keys(prev?.used_vouchers ?? {});
  if (usedV.length && !(slim && prev?.state === 'SHOP' && v.state === 'SHOP' && usedV.join(',') === prevV.join(','))) {
    lines.push(`OWNED_VOUCHERS: ${usedV.join(', ')}`);
  }
  const lvlHands = Object.entries(v.hands ?? {})
    .filter(([, h]) => h.level > 1 || h.played > 0)
    .sort((a, b) => (b[1].level - a[1].level) || (b[1].played - a[1].played))
    .slice(0, 6)
    .map(([n, h]) => `${n}:L${h.level}(${h.chips}x${h.mult},p${h.played})`);
  const prevHandsLine = prev
    ? Object.entries(prev.hands ?? {})
      .filter(([, h]) => h.level > 1 || h.played > 0)
      .sort((a, b) => (b[1].level - a[1].level) || (b[1].played - a[1].played))
      .slice(0, 6)
      .map(([n, h]) => `${n}:L${h.level}(${h.chips}x${h.mult},p${h.played})`).join(', ')
    : null;
  if (lvlHands.length && !(slim && prev?.state === 'SHOP' && v.state === 'SHOP' && lvlHands.join(', ') === prevHandsLine)) {
    lines.push(`HANDS: ${lvlHands.join(', ')}`);
  }
  if (v.state === 'SHOP') {
    const shop = v.shop?.cards ?? [];
    const vouchers = v.vouchers?.cards ?? [];
    const packs = v.packs?.cards ?? [];
    lines.push(`SHOP_CARDS: ${shop.length ? shop.map((c, i) => fmtCard(c, i)).join(' | ') : 'empty'}`);
    lines.push(`SHOP_VOUCHERS: ${vouchers.length ? vouchers.map((c, i) => fmtCard(c, i)).join(' | ') : 'none'}`);
    lines.push(`SHOP_PACKS: ${packs.length ? packs.map((c, i) => fmtCard(c, i)).join(' | ') : 'none'}`);
  }
  if (v.state === 'SMODS_BOOSTER_OPENED') {
    const rev = v.pack?.cards ?? [];
    lines.push(`PACK_CARDS: ${rev.length ? rev.map((c, i) => fmtCard(c, i)).join(' | ') : 'empty'}`);
    const hand = v.hand?.cards ?? [];
    if (hand.length) lines.push(`HAND(${hand.length}): ${hand.map((c, i) => fmtCard(c, i)).join(' | ')}`);
  }
  if (v.state === 'SELECTING_HAND') {
    const hand = v.hand?.cards ?? [];
    lines.push(`HAND(${hand.length}): ${hand.map((c, i) => fmtCard(c, i)).join(' | ')}`);
  }
  if (extra.autoSummary?.length) lines.push(`AUTO: ${extra.autoSummary.join('; ')}`);
  if (extra.batchStopped) lines.push(`BATCH_STOPPED: ${extra.batchStopped}`);
  if (extra.handForReview) {
    const h = extra.handForReview;
    lines.push(`HAND_REVIEW mode=${h.mode} need=${h.need} why="${h.reviewReason ?? 'strict'}" fallback=${h.method}(${JSON.stringify(h.params)}) best=${h.best?.score ?? 'none'}`);
  }
  if (extra.checkpointReached) {
    lines.push(`CHECKPOINT_REACHED ante=${v.ante_num} phase=${v.state} — Detén este tramo y devuelve una nota de plan (<=250 chars) para el siguiente subagente.`);
  }
  return lines.join('\n');
}

/** Auto-pick an unambiguous Planet inside a Celestial Pack (outside Advisor scope). */
export function autoChooseCelestial(visible) {
  if (visible?.state !== 'SMODS_BOOSTER_OPENED') return null;
  const packCards = visible.pack?.cards ?? [];
  if (!packCards.length || !packCards.every(c => c.set === 'PLANET')) return null;

  // BalatroBot serializa los vales adquiridos como { v_telescope: "" }.
  const hasTelescope = Object.hasOwn(visible.used_vouchers ?? {}, 'v_telescope');
  const rankedHands = Object.entries(visible.hands ?? {})
    .filter(([, h]) => h.level > 1 || h.played > 0)
    .sort((a, b) => (b[1].played - a[1].played) || (b[1].level - a[1].level));

  if (!rankedHands.length) return null;
  const [topName, topStats] = rankedHands[0];
  const secondStats = rankedHands[1]?.[1] ?? { level: 1, played: 0 };
  // Telescope garantiza presencia, pero no resuelve un empate de uso.
  const clearLead = (hasTelescope && topStats.played > secondStats.played)
    || ((topStats.level >= 3 || topStats.played >= 5)
      && (topStats.played >= secondStats.played + 2 || topStats.level >= secondStats.level + 1));

  if (!clearLead) return null;
  const matchIdx = packCards.findIndex(c => PLANET_TO_HAND[c.key] === topName);
  if (matchIdx < 0) return null;
  const planet = packCards[matchIdx];
  return {
    method: 'pack',
    params: { card: matchIdx },
    reason: `Celestial auto: ${planet.label || planet.key} para mano principal ${topName} (L${topStats.level}, p${topStats.played}).`,
  };
}

/** Build a compact deterministic checkpoint brief (~400 tokens) from journal.jsonl to restart a fresh subagent. */
export function buildCheckpointBrief(journalPath, { plan = null, stopAnte = null } = {}) {
  const { rows, start, last } = readJournal(resolve(journalPath));
  assert.ok(start && last, 'El diario no tiene inicio ni estado aplicado.');
  const settled = rows.findLast(r => r.type === 'async_settle' && r.afterId === last.id);
  const vis = settled?.visible ?? last.visible;
  const tracker = last.tracker;

  // Reconstruct visible deck modification summary & last Tarot/Planet used (for The Fool).
  const modCounts = {};
  let lastFoolTarget = null;
  const bump = (k, n = 1) => { modCounts[k] = (modCounts[k] ?? 0) + n; };
  const applied = new Set(rows.filter(r => r.type === 'applied').map(r => r.id));
  for (const row of rows) {
    if (row.type !== 'intent' || !applied.has(row.id)) continue;
    const { method, params = {} } = row.decision ?? {};
    const v = row.visible;
    const item = method === 'pack' && Number.isSafeInteger(params.card)
      ? v?.pack?.cards?.[params.card]
      : method === 'use' && Number.isSafeInteger(params.consumable)
        ? v?.consumables?.cards?.[params.consumable]
        : null;
    if (!item) continue;
    if ((item.set === 'TAROT' && item.key !== 'c_fool') || item.set === 'PLANET') {
      lastFoolTarget = `${item.label || item.key}(${item.key})`;
    }
    const targetCount = Array.isArray(params.cards) ? params.cards.length
      : Array.isArray(params.targets) ? params.targets.length : 1;
    if (item.key === 'c_chariot') bump('steel', 1);
    else if (item.key === 'c_justice') bump('glass', 1);
    else if (item.key === 'c_empress') bump('mult', Math.max(1, targetCount));
    else if (item.key === 'c_heirophant' || item.key === 'c_hierophant') bump('bonus', Math.max(1, targetCount));
    else if (item.key === 'c_magician') bump('lucky', Math.max(1, targetCount));
    else if (item.key === 'c_devil') bump('gold', 1);
    else if (item.key === 'c_tower') bump('stone', 1);
    else if (item.key === 'c_lovers') bump('wild', 1);
    else if (item.key === 'c_hanged_man') bump('destroyed', Math.max(1, targetCount));
    else if (item.key === 'c_immolate') bump('destroyed', 5);
    else if (item.key === 'c_deja_vu') bump('seal_red', 1);
    else if (item.key === 'c_trance') bump('seal_blue', 1);
    else if (item.key === 'c_medium') bump('seal_purple', 1);
    else if (item.key === 'c_talisman') bump('seal_gold', 1);
    else if (['DEFAULT', 'ENHANCED'].includes(item.set)) {
      bump('added_cards', 1);
      if (item.modifier?.seal && item.modifier.seal !== 'NONE') bump(`seal_${item.modifier.seal.toLowerCase()}`, 1);
      if (item.modifier?.enhancement && item.modifier.enhancement !== 'NONE') bump(item.modifier.enhancement.toLowerCase(), 1);
    }
  }

  const modsLine = Object.entries(modCounts).map(([k, n]) => `${k}:${n}`).join(', ') || 'ninguna';
  const lines = [
    // El nombre del diario también puede contener la semilla.
    `=== CHECKPOINT (deck=${start.profile?.deck}, stake=${start.profile?.stake}) ===`,
    compactView(vis, { slim: false }),
    `TELEMETRY: tarotsUsed=${tracker.tarotsUsed ?? 0} planetsUsed=${tracker.planetsUsed?.length ?? 0} skips=${tracker.skips ?? 0} deckUnmodified=${tracker.knownDeckUnmodified} lastFool=${lastFoolTarget ?? 'none'}`,
    `DECK_MODS: ${modsLine}`,
  ];
  if (plan) lines.push(`INHERITED_PLAN: ${String(plan).replace(/\s+/g, ' ').trim().slice(0, 250)}`);
  lines.push(
    `PROTOCOL: Ciego al Advisor. Agrupa en 1 array todas las acciones deterministas de tienda (usa method="buy_and_use" para Planetas/Tarots instantáneos). ` +
    `Motivo pre-comprometido <=140 chars ("objetivo | coste/interés | alt").` +
    (stopAnte ? ` Detente al recibir CHECKPOINT_REACHED (Ante ${stopAnte}) y devuelve 1 línea de plan.` : '')
  );
  return lines.join('\n');
}

async function applyOne(rpc, log, tracker, visible, decision, origin, roundBelief = null) {
  assertDecision(visible, decision);
  const next = advanceTracker(tracker, visible, decision);
  const id = log.nextId();
  log.write({ type: 'intent', id, origin, visible, tracker, decision });
  const bossTagFrom = bossTagRerollExpectedFrom(visible, decision);
  let raw;
  try {
    // Upstream BalatroBot v1.5.2 pack.lua waits for G.STATE == SHOP when closing a booster,
    // which never fires on Skip Tag packs that return directly to BLIND_SELECT.
    const rpcOpts = decision.method === 'pack' ? { timeoutMs: 8000 } : {};
    raw = await rpc(decision.method, decision.params ?? {}, rpcOpts);
  } catch (error) {
    if (decision.method === 'pack' && error?.name === 'TimeoutError') {
      const beforePackSig = (visible.pack?.cards ?? []).map(c => c.id ?? c.key).join(',');
      await sleep(300);
      raw = await rpc('gamestate');
      const afterPackSig = (raw?.pack?.cards ?? []).map(c => c.id ?? c.key).join(',');
      if (raw?.state === 'SMODS_BOOSTER_OPENED' && afterPackSig === beforePackSig) throw error;
    } else {
      if (/^Error: \w+: .* \(-\d+\)$/.test(String(error))) log.write({ type: 'rejected', id, error: String(error) });
      throw error;
    }
  }
  const needsSettle = ['buy', 'sell', 'pack', 'select', 'play', 'discard', 'use', 'cash_out', 'skip'].includes(decision.method);
  const settled = needsSettle
    ? await settleVisibleWithMeta(rpc, raw, { expectBossChangeFrom: bossTagFrom })
    : { visible: visibleState(raw), bossRerollTimedOut: false };
  const after = settled.visible;
  if (settled.bossRerollTimedOut) {
    log.write({
      type: 'boss_tag_reroll_timeout',
      id,
      bossBefore: settled.bossBefore,
      bossAfter: settled.bossAfter,
      elapsedMs: settled.elapsedMs,
      polls: settled.polls,
    });
  }
  syncDeckFromBetweenRoundMultiset(next, after);
  roundBelief?.confirmAction({ actionId: id, beforeVisible: visible, decision, afterVisible: after, tracker: next });
  const scoreDelta = decision.method === 'play' && Number.isFinite(after.round?.chips)
    && Number.isFinite(visible.round?.chips) ? after.round.chips - visible.round.chips : null;
  log.write({ type: 'applied', id, visible: after, tracker: next, scoreDelta });
  const desync = detectBossEntryDesync(visible, decision, after);
  if (desync) {
    log.write({ type: 'boss_desync', id, ...desync });
    throw new BossEntryDesyncError(desync);
  }
  return { visible: after, tracker: next, scoreDelta };
}

/** Check if a newly bought consumable can be safely used immediately in SHOP without selecting hand cards. */
export function isImmediatelyUsableInShop(card) {
  if (!card) return false;
  if (card.set === 'PLANET') return true;
  if (card.set === 'TAROT' && INSTANT_SHOP_TAROTS.has(card.key)) return true;
  return false;
}

async function applyDecisionOrMacro(rpc, log, tracker, visible, decision, origin, roundBelief = null) {
  if (decision.method !== 'buy_and_use') {
    return applyOne(rpc, log, tracker, visible, decision, origin, roundBelief);
  }
  assert.equal(visible.state, 'SHOP', 'buy_and_use solo es válido en SHOP.');
  assert.ok(Number.isSafeInteger(decision.params?.card), 'buy_and_use requiere params.card.');
  const targetCard = visible.shop?.cards?.[decision.params.card];
  // Patched BalatroBot v1.5.2-advisor.1 supports native buy({ card, use: true }) without needing a free consumable slot.
  if (isImmediatelyUsableInShop(targetCard)) {
    const directBuyUse = {
      method: 'buy',
      params: { card: decision.params.card, use: true },
      reason: decision.reason,
      ...(decision.alternatives ? { alternatives: decision.alternatives } : {}),
    };
    return applyOne(rpc, log, tracker, visible, directBuyUse, origin, roundBelief);
  }
  const beforeIds = new Set((visible.consumables?.cards ?? []).map(c => c.id));
  const buyDecision = {
    method: 'buy',
    params: { card: decision.params.card },
    reason: decision.reason,
    ...(decision.alternatives ? { alternatives: decision.alternatives } : {}),
  };
  const bought = await applyOne(rpc, log, tracker, visible, buyDecision, origin, roundBelief);
  const afterCons = bought.visible.consumables?.cards ?? [];
  const newIndex = afterCons.findIndex(c => !beforeIds.has(c.id));
  if (newIndex < 0 || !isImmediatelyUsableInShop(afterCons[newIndex])) {
    return bought;
  }
  const newCard = afterCons[newIndex];
  const useDecision = {
    method: 'use',
    params: { consumable: newIndex },
    reason: `Uso inmediato tras compra: ${newCard.label || newCard.key}.`,
  };
  return applyOne(rpc, log, bought.tracker, bought.visible, useDecision, origin, roundBelief);
}

async function autoAdvance(rpc, log, tracker, visible, { strictHands = false, autoCelestial = true, stopAnte = null, mouthLock, roundBelief = null } = {}) {
  let cur = { tracker, visible };
  const belief = roundBelief ?? createRoundBeliefTracker();
  if (!roundBelief) belief.observeBetweenRound(visible, tracker);
  const autoSummary = [];
  let handsPlayed = 0, discardsUsed = 0, efhiiiHands = 0, heuristicHands = 0, totalScore = 0;
  let lastRearrangeSig = '';

  for (let step = 0; step < 80; step++) {
    const { visible: before, tracker: seen } = cur;
    if (before.won || before.state === 'GAME_OVER') break;

    if (stopAnte !== null && before.ante_num >= stopAnte && ['BLIND_SELECT', 'SHOP'].includes(before.state)) {
      if (handsPlayed || discardsUsed) autoSummary.push(`in_blind(h=${handsPlayed},d=${discardsUsed},pts=${totalScore})`);
      return { ...cur, autoSummary, checkpointReached: true };
    }

    if (before.state === 'BLIND_SELECT') {
      const blind = currentBlind(before);
      if (blind?.[0] === 'boss') {
        const b = blind[1];
        const jNames = (before.jokers?.cards ?? []).map(j => j.key).join(',') || 'ninguno';
        const bossDecision = {
          method: 'select',
          params: {},
          reason: `Ciega jefe obligatoria (${b.name}, meta ${b.score}): única acción legal; entro con $${before.money} y [${jNames}].`,
          alternatives: [],
        };
        cur = await applyOne(rpc, log, seen, before, bossDecision, 'mandatory_blind', belief);
        autoSummary.push(`boss_selected(${b.name})`);
        continue;
      }
      break;
    }

    if (before.state === 'SMODS_BOOSTER_OPENED' && autoCelestial) {
      const pick = autoChooseCelestial(before);
      if (!pick) break;
      cur = await applyOne(rpc, log, seen, before, pick, 'pack_tool', belief);
      autoSummary.push(`celestial_auto(${before.pack?.cards?.[pick.params.card]?.label ?? pick.params.card})`);
      continue;
    }

    if (before.state === 'SELECTING_HAND') {
      const reorder = planJokerOrder(before);
      const jSig = `${before.ante_num}:${before.round_num}:${(before.jokers?.cards ?? []).map(j => `${j.id ?? j.key}:${j.state?.hidden ? 'H' : 'V'}`).join(',')}`;
      if (reorder && lastRearrangeSig !== jSig) {
        lastRearrangeSig = jSig;
        cur = await applyOne(rpc, log, seen, before, reorder, 'joker_order', belief);
        autoSummary.push(`rearrange(${reorder.params.jokers.join(',')})`);
        continue;
      }
      let adapted = null;
      let adaptError = null;
      try { adapted = adaptLiveState(before, seen); }
      catch (err) { adaptError = String(err?.message ?? err); }
      mouthLock = observedMouthLock(before, mouthLock);
      const decision = chooseHand(before, adapted, mouthLock, belief.getDrawBelief(), belief.getJokerBelief());
      if (adaptError) decision.limitations = [...(decision.limitations ?? []), `adaptLiveState: ${adaptError}`];
      const shouldStop = strictHands ? decision.mode !== 'visible-score' : Boolean(decision.needsReview);
      if (shouldStop) {
        if (handsPlayed || discardsUsed) {
          autoSummary.push(`played=${handsPlayed}(efhiii=${efhiiiHands},heur=${heuristicHands},pts=${totalScore}),discards=${discardsUsed}`);
        }
        return { ...cur, autoSummary, handForReview: decision };
      }
      cur = await applyOne(rpc, log, seen, before, decision, 'hand_tool', belief);
      if (decision.method === 'play') {
        handsPlayed++;
        if (decision.referenceCount > 0) efhiiiHands++;
        else if (decision.mode === 'pilot-heuristic') heuristicHands++;
        if (Number.isFinite(cur.scoreDelta)) totalScore += cur.scoreDelta;
      } else if (decision.method === 'discard') {
        discardsUsed++;
      }
      continue;
    }

    if (before.state === 'ROUND_EVAL') {
      const moneyBefore = before.money;
      cur = await applyOne(rpc, log, seen, before, { method: 'cash_out', reason: 'Cobro automático de la ciega superada.' }, 'hand_tool', belief);
      const delta = cur.visible.money - moneyBefore;
      autoSummary.push(`cleared(h=${handsPlayed},d=${discardsUsed},efhiii=${efhiiiHands},heur=${heuristicHands},+$${delta}->$${cur.visible.money})`);
      handsPlayed = 0; discardsUsed = 0; efhiiiHands = 0; heuristicHands = 0; totalScore = 0;
      continue;
    }
    break;
  }
  if (handsPlayed || discardsUsed) autoSummary.push(`in_blind(h=${handsPlayed},d=${discardsUsed},pts=${totalScore})`);
  return { ...cur, autoSummary };
}

export function assertJournalPort(session, port) {
  const expected = parsePort(session.port); // Los diarios históricos usaban siempre 12346.
  assert.equal(parsePort(port), expected, `El diario pertenece a otro puerto. Usa --port ${expected}.`);
}

async function main() {
  const { positionals: [command], values } = parseArgs({
    allowPositionals: true,
    options: {
      journal: { type: 'string' },
      port: { type: 'string' },
      seed: { type: 'string' },
      deck: { type: 'string' },
      stake: { type: 'string' },
      json: { type: 'string' },
      file: { type: 'string' },
      stdin: { type: 'boolean' },
      output: { type: 'string' },
      plan: { type: 'string' },
      'stop-ante': { type: 'string' },
      full: { type: 'boolean' },
      'strict-hands': { type: 'boolean' },
      'no-auto-celestial': { type: 'boolean' },
    },
  });
  if (!['start', 'inspect', 'brief', 'act', 'compare', 'menu'].includes(command)) {
    throw new Error('Uso: node audit/live-policy/live_step.mjs start|inspect|brief|act|compare|menu [--port 12346] ...');
  }
  const port = parsePort(values.port);
  const stopAnte = values['stop-ante'] ? Number(values['stop-ante']) : null;
  if (stopAnte !== null && (!Number.isInteger(stopAnte) || stopAnte < 1)) {
    throw new Error('--stop-ante debe ser un entero positivo.');
  }

  if (command === 'menu') {
    resetToMenu(port);
    console.log('MENU_OK');
    return;
  }
  if (command === 'brief') {
    if (!values.journal) throw new Error('Indica --journal.');
    console.log(buildCheckpointBrief(values.journal, { plan: values.plan ?? null, stopAnte }));
    return;
  }
  if (command === 'compare') {
    if (!values.journal || !values.output) throw new Error('Indica --journal y --output.');
    const { analysis, triageBytes } = await runTriage({ journalPath: values.journal, outputDir: values.output });
    console.log(JSON.stringify({
      runId: analysis.runId,
      seed: analysis.seed,
      results: analysis.results,
      counts: analysis.counts,
      orderDiffs: analysis.orderDiffs,
      trueDiffs: analysis.trueDiffs,
      trueDiffClusters: analysis.trueDiffClusters.length,
      noChoiceClusters: analysis.noChoiceClusters.length,
      triageBytes,
      handStats: analysis.handStats,
    }, null, 2));
    return;
  }

  const rpc = openPrivateGame({ port, readOnly: command === 'inspect' });
  if (command === 'inspect') {
    const v = visibleState(await rpc('gamestate'));
    console.log(compactView(v, { slim: false }));
    return;
  }

  const journalPath = resolve(values.journal);
  if (command === 'start') {
    let cur = visibleState(await rpc('gamestate'));
    // Reservar el diario antes de resetear una partida en curso.
    mkdirSync(dirname(journalPath), { recursive: true });
    writeFileSync(journalPath, '', { flag: 'wx' });
    if (cur.state !== 'MENU') {
      resetToMenu(port);
      cur = visibleState(await rpc('gamestate'));
    }
    assert.equal(cur.state, 'MENU', 'No se pudo volver a MENU.');
    const runId = basename(journalPath, '.jsonl');
    const profile = {
      deck: (values.deck ?? 'BLUE').toUpperCase(),
      stake: (values.stake ?? 'WHITE').toUpperCase(),
      ...(values.seed ? { seed: values.seed } : {}),
    };
    const log = logger(journalPath);
    log.write({ type: 'session', runId, port, profile, actualModsPresent: true, version: versionManifest() });
    const started = visibleState(await rpc('start', profile));
    const startTracker = initialTracker(runId);
    syncDeckFromBetweenRoundMultiset(startTracker, started);
    log.write({ type: 'applied', id: 0, visible: started, tracker: startTracker });
    console.log(compactView(started, { slim: false }));
    return;
  }

  // command === 'act'
  const rawInput = values.stdin
    ? readFileSync(0, 'utf8').replace(/^\uFEFF/u, '')
    : values.file
      ? readFileSync(resolve(values.file), 'utf8').replace(/^\uFEFF/u, '')
      : values.json;
  const parsed = JSON.parse(rawInput);
  const actions = Array.isArray(parsed) ? parsed : [parsed];
  const journal = readJournal(journalPath);
  assert.ok(journal.start && journal.last, 'Falta inicio registrado.');
  assertJournalPort(journal.start, port);
  assert.equal(journal.pending.length, 0, 'Hay una acción pendiente sin confirmación.');
  let curVisible = visibleState(await rpc('gamestate'));
  const prevTurnVisible = curVisible;
  const lastRow = journal.rows.findLast(r => r.type === 'applied' || r.type === 'async_settle') ?? journal.last;
  const log = logger(journalPath, 1 + Math.max(0, ...journal.rows.map(r => r.id ?? 0)));
  if (JSON.stringify(curVisible) !== JSON.stringify(lastRow.visible)) {
    const sameFrame = curVisible.state === lastRow.visible.state
      && curVisible.ante_num === lastRow.visible.ante_num
      && curVisible.round_num === lastRow.visible.round_num
      && curVisible.money === lastRow.visible.money;
    if (sameFrame) {
      log.write({
        type: 'async_settle',
        afterId: journal.last.id,
        note: 'Asentamiento asíncrono de Balatro (p. ej. Hallucination / Riff-raff / Sellos) tras la última respuesta RPC.',
        visible: curVisible,
      });
    } else {
      assert.deepEqual(curVisible, lastRow.visible, 'Estado desincronizado con el diario.');
    }
  }
  assert.ok(!curVisible.won && curVisible.state !== 'GAME_OVER', 'La partida ya terminó.');
  let curTracker = journal.last.tracker;
  const roundBelief = createRoundBeliefTracker();
  roundBelief.observeBetweenRound(curVisible, curTracker);
  let batchStopped = null;
  for (let i = 0; i < actions.length; i++) {
    const decision = actions[i];
    if (curVisible.won || curVisible.state === 'GAME_OVER') break;
    // If an earlier action in the batch changed phase unexpectedly (e.g. opened a pack or ended a blind),
    // stop cleanly instead of throwing mid-batch.
    if (i > 0) {
      const isShopAction = ['buy', 'buy_and_use', 'sell', 'use', 'reroll', 'next_round', 'rearrange'].includes(decision.method);
      if (isShopAction && curVisible.state !== 'SHOP') {
        batchStopped = `acción[${i}] (${decision.method}) omitida porque la fase cambió a ${curVisible.state}`;
        break;
      }
    }
    const res = await applyDecisionOrMacro(rpc, log, curTracker, curVisible, decision, 'manual', roundBelief);
    curVisible = res.visible;
    curTracker = res.tracker;
  }
  // También al reanudar después de una jugada sin puntos contra The Mouth.
  let mouthLock;
  if (currentBlind(curVisible)?.[1].name === 'The Mouth') {
    for (const row of journal.rows) {
      if (row.type === 'applied') mouthLock = observedMouthLock(row.visible, mouthLock);
    }
  }
  const advanced = await autoAdvance(rpc, log, curTracker, curVisible, {
    mouthLock,
    roundBelief,
    strictHands: Boolean(values['strict-hands']),
    autoCelestial: !values['no-auto-celestial'],
    stopAnte,
  });
  console.log(compactView(advanced.visible, {
    slim: !values.full,
    prevVisible: prevTurnVisible,
    autoSummary: advanced.autoSummary,
    handForReview: advanced.handForReview,
    checkpointReached: advanced.checkpointReached,
    batchStopped,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
