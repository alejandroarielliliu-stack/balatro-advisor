/** Step a future run at deliberate decision points; this module does nothing on import. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { adaptLiveState, visibleState } from './advice.mjs';
import { chooseHand, observedMouthLock } from './choose_hand.mjs';
import { advanceDeckState, syncDeckFromBetweenRoundMultiset } from './deck-tracker.mjs';
import { openPrivateGame } from './private_game.mjs';
import { createRoundBeliefTracker } from './round-belief.mjs';
import {
  BossEntryDesyncError,
  bossTagRerollExpectedFrom,
  detectBossEntryDesync,
  settleVisibleWithMeta,
} from './rpc-settle.mjs';

const defaultJournal = '.browser-runtime/live-policy/run.jsonl';
const phases = {
  BLIND_SELECT: new Set(['select','skip']),
  SHOP: new Set(['next_round','buy','sell','use','reroll','rearrange']),
  SMODS_BOOSTER_OPENED: new Set(['pack','sell','rearrange']),
  SELECTING_HAND: new Set(['play','discard','use','rearrange','sell']),
  ROUND_EVAL: new Set(['cash_out']),
};
const sha = value => createHash('sha256').update(value).digest('hex');
const currentBlind = visible => Object.entries(visible.blinds ?? {}).find(([, blind]) =>
  ['SELECT','CURRENT'].includes(blind.status));

export const initialTracker = runId => ({
  runId, revision: 0, lastCleared: null, activeBlind: null,
  knownDeckUnmodified: true, deckCards: null, deckTrackingMode: 'unmodified_standard', deckSeq: 0,
  skips: 0, pendingTags: [], handsPlayed: 0, unusedDiscards: 0,
  tarotsUsed: 0, planetsUsed: [], lastTarotPlanet: null,
});

function selectedItem(area, index) {
  return Number.isSafeInteger(index) && index>=0 ? area?.cards?.[index] : undefined;
}

export function advanceTracker(previous, visible, decision) {
  const next = structuredClone(previous);
  next.revision++;
  const { method, params = {} } = decision;
  if (method === 'select') {
    const kind = currentBlind(visible)?.[0];
    if (!kind) throw new Error('Falta la ciega que se está seleccionando.');
    next.activeBlind = { ante:visible.ante_num, kind };
  }
  if (method === 'skip') {
    next.skips++;
    next.pendingTags = null;
  }
  if (method === 'play') {
    next.handsPlayed++;
  }
  if (method === 'cash_out') {
    if (!next.activeBlind) throw new Error('El cobro requiere la selección registrada de esa ciega.');
    next.lastCleared = next.activeBlind;
    if (Number.isInteger(visible.round?.discards_left) && next.unusedDiscards !== null) {
      next.unusedDiscards += visible.round.discards_left;
    } else next.unusedDiscards = null;
  }
  const consumed = method === 'pack' ? selectedItem(visible.pack,params.card)
    : method === 'use' ? selectedItem(visible.consumables,params.consumable)
    : method === 'buy' && params.use === true ? selectedItem(visible.shop,params.card)
    : undefined;
  if (consumed) {
    if (consumed.set === 'PLANET') {
      next.planetsUsed.push(consumed.key);
      next.lastTarotPlanet = consumed.key;
    } else if (consumed.set === 'TAROT') {
      next.tarotsUsed++;
      next.lastTarotPlanet = consumed.key;
    }
  }
  advanceDeckState(next, visible, decision);
  return next;
}

function entries(area) {
  return area?.cards?.map(({ id,key,label,value,modifier,state,cost },index) =>
    ({ index,id,key,label,value,modifier,state,price:cost?.buy,sale:cost?.sell })) ?? [];
}

export function summarizeVisible(visible) {
  const blind = currentBlind(visible);
  return { phase:visible.state, ante:visible.ante_num, round:visible.round_num, won:visible.won,
    money:visible.money, active:blind?.[0], activeBlind:blind?.[1], boss:visible.blinds?.boss,
    resources:visible.round, jokers:entries(visible.jokers), jokerSlots:visible.jokers?.limit,
    consumables:entries(visible.consumables), hand:entries(visible.hand), shop:entries(visible.shop),
    vouchers:entries(visible.vouchers), packs:entries(visible.packs), revealed:entries(visible.pack) };
}

export function assertDecision(visible, decision) {
  assert.ok(decision && phases[visible.state]?.has(decision.method), 'Acción incompatible con la fase actual.');
  assert.ok(typeof decision.reason === 'string' && decision.reason.trim().length > 0,
    'Registra el motivo de la decisión antes de jugarla.');
  assert.ok(!decision.alternatives || Array.isArray(decision.alternatives), 'Las alternativas deben ser una lista.');
  if (decision.method === 'skip') assert.notEqual(currentBlind(visible)?.[0],'boss','La ciega jefe se juega.');
}

export function readJournal(path) {
  const rows = readFileSync(path,'utf8').split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line));
  const applied = new Set(rows.filter(row=>row.type==='applied').map(row=>row.id));
  const cancelled = new Set(rows.filter(row=>row.type==='rejected').map(row=>row.id));
  return {
    rows, start: rows.find(row=>row.type==='session'),
    last: rows.findLast(row=>row.type==='applied'),
    pending: rows.filter(row=>row.type==='intent' && !applied.has(row.id) && !cancelled.has(row.id)),
  };
}

function logger(path, firstId=1) {
  let id=firstId;
  return {
    nextId:()=>id++,
    write:row=>appendFileSync(path, JSON.stringify({...row, recordedAt:new Date().toISOString()})+'\n'),
  };
}

async function apply(rpc, log, tracker, visible, decision, origin, roundBelief = null) {
  assertDecision(visible,decision);
  const next = advanceTracker(tracker,visible,decision);
  const id = log.nextId();
  log.write({ type:'intent',id,origin,visible,tracker,decision });
  const bossTagFrom = bossTagRerollExpectedFrom(visible, decision);
  let raw;
  try {
    raw = await rpc(decision.method,decision.params??{});
  } catch (error) {
    // Only an explicit application rejection can be retried without guessing
    // whether the original request took effect.
    if (/^Error: \w+: .* \(-\d+\)$/.test(String(error))) log.write({type:'rejected',id,error:String(error)});
    throw error;
  }
  const settled = bossTagFrom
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
  const scoreDelta = decision.method==='play' && Number.isFinite(after.round?.chips)
    && Number.isFinite(visible.round?.chips) ? after.round.chips-visible.round.chips : null;
  log.write({ type:'applied',id,visible:after,tracker:next,scoreDelta });
  const desync = detectBossEntryDesync(visible, decision, after);
  if (desync) {
    log.write({ type: 'boss_desync', id, ...desync });
    throw new BossEntryDesyncError(desync);
  }
  return { visible:after,tracker:next };
}

async function advanceRound(rpc,log,tracker,visible) {
  let current = {tracker,visible};
  const roundBelief = createRoundBeliefTracker();
  roundBelief.observeBetweenRound(visible, tracker);
  let mouthLock;
  for (let step=0;step<50;step++) {
    const { visible:before,tracker:seen } = current;
    if (before.won) return current;
    let decision;
    if (before.state==='SELECTING_HAND') {
      mouthLock = observedMouthLock(before, mouthLock);
      decision = chooseHand(before,adaptLiveState(before,seen),mouthLock,roundBelief.getDrawBelief(),roundBelief.getJokerBelief());
      if (decision.mode!=='visible-score' && decision.mode!=='pilot-efhiii') return {...current,handForReview:decision};
    }
    else if (before.state==='ROUND_EVAL') decision = {method:'cash_out',reason:'Cobro la ciega ya superada.'};
    else return current;
    current = await apply(rpc,log,seen,before,decision,'hand_tool',roundBelief);
  }
  throw new Error('La ronda excedió 50 acciones. El diario conserva el punto alcanzado.');
}

function versionManifest() {
  const git = (...args) => execFileSync('git',args,{encoding:'utf8',windowsHide:true});
  const patch = git('diff','HEAD','--','src/advisor','src/rules','src/run','src/state','src/catalog');
  const paths = ['dist/src/advisor/run-diagnosis.js','dist/src/advisor/blind-guidance.js',
    'dist/src/reference/efhiii-scoring.js','tools/reference/efhiii/provenance.json'];
  return { git:git('rev-parse','HEAD').trim(),workerHashes:Object.fromEntries(paths.map(path=>[path,sha(readFileSync(path))])),
    localPatch:patch };
}

async function main() {
  const {positionals:[command], values} = parseArgs({allowPositionals:true,options:{
    journal:{type:'string'}, seed:{type:'string'}, decision:{type:'string'},
  }});
  if (!['status','start','inspect','act','advance'].includes(command)) {
    throw new Error('Uso: node audit/live-policy/session.mjs status|start|inspect|act|advance [--journal archivo] [--seed semilla] [--decision archivo]');
  }
  const path = resolve(values.journal??defaultJournal);
  const readOnly = ['status','inspect'].includes(command);
  const rpc = openPrivateGame({readOnly});
  if (command==='status') assert.equal((await rpc('health')).status,'ok');
  const visible = visibleState(await rpc('gamestate'));
  if (readOnly) { console.log(JSON.stringify(summarizeVisible(visible),null,2)); return; }
  if (command==='start') {
    assert.equal(visible.state,'MENU','Ya hay una partida en la instancia privada.');
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,'',{flag:'wx'});
    const runId = basename(path,'.jsonl');
    const profile = {deck:'BLUE',stake:'WHITE',...(values.seed?{seed:values.seed}:{})};
    const {write}=logger(path);
    write({type:'session',runId,profile,actualModsPresent:true,version:versionManifest()});
    const started=visibleState(await rpc('start',profile));
    const startTracker=initialTracker(runId);
    syncDeckFromBetweenRoundMultiset(startTracker,started);
    write({type:'applied',id:0,visible:started,tracker:startTracker});
    console.log(JSON.stringify(summarizeVisible(started),null,2));
    return;
  }
  const journal=readJournal(path);
  assert.ok(journal.start && journal.last,'Falta un inicio registrado.');
  assert.equal(journal.pending.length,0,'Hay una acción sin confirmación. Inspecciona el estado antes de continuar.');
  assert.deepEqual(visible,journal.last.visible,'La partida ya cambió fuera del diario. Consulta el estado antes de continuar.');
  assert.ok(!visible.won && visible.state!=='GAME_OVER','La partida ya terminó.');
  const tracker=journal.last.tracker;
  const log=logger(path,1+Math.max(0,...journal.rows.map(row=>row.id??0)));
  const next=command==='act'
    ? await apply(rpc,log,tracker,visible,JSON.parse(readFileSync(values.decision,'utf8').replace(/^\uFEFF/u,'')),'manual')
    : await advanceRound(rpc,log,tracker,visible);
  console.log(JSON.stringify({...summarizeVisible(next.visible),handForReview:next.handForReview},null,2));
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) await main();
