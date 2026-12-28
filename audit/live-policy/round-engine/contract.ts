/** Public v1 contract and strict boundary validation for the P1 blind pilot engine.
 * Zero I/O, zero RNG, zero clock access, zero hidden H1 fields. */

export type Rank = '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K' | 'A';
export type Suit = 'S' | 'H' | 'D' | 'C';
export type HandId =
  | 'high_card' | 'pair' | 'two_pair' | 'three_kind'
  | 'straight' | 'flush' | 'full_house' | 'four_kind'
  | 'straight_flush' | 'five_kind' | 'flush_house' | 'flush_five';
export type Edition = 'base' | 'foil' | 'holographic' | 'polychrome' | 'negative';
export type Enhancement =
  | 'none' | 'bonus' | 'mult' | 'wild' | 'glass'
  | 'steel' | 'stone' | 'gold' | 'lucky';
export type Seal = 'none' | 'red' | 'blue' | 'purple' | 'gold';

export interface CardSpec {
  readonly rank: Rank;
  readonly suit: Suit;
  readonly enhancement: Enhancement | null;
  readonly edition: Edition | null;
  readonly seal: Seal | null;
  readonly extraChips: number | null;
}

export type HandCard =
  | { readonly visibility: 'hidden' }
  | {
      readonly visibility: 'visible';
      readonly card: CardSpec;
      readonly debuffed: boolean;
    };

export interface VisibleJoker {
  readonly catalogId: string;
  readonly edition: Edition | null;
  readonly debuffed: boolean;
  readonly sellValue: number | null;
  readonly counters: Readonly<Record<string, number | null>>;
  readonly targetSuit: Suit | null;
  readonly targetRank: Rank | null;
  readonly targetHand: HandId | null;
}

export interface HandStats {
  readonly level: number;
  readonly chips: number;
  readonly mult: number;
  readonly playedRun: number;
  readonly playedRound: number;
}

export interface CardCount {
  readonly card: CardSpec;
  readonly count: number;
}

export type DrawBelief =
  | {
      readonly kind: 'exact';
      readonly pool: readonly CardCount[];
      readonly drawCount: number;
    }
  | {
      readonly kind: 'exchangeable';
      readonly pool: readonly CardCount[];
      readonly hiddenInHand: number;
      readonly hiddenRemoved: number;
      readonly drawCount: number;
    }
  | {
      readonly kind: 'unknown';
      readonly drawCount: number | null;
      readonly reason: string;
    };

export type JokerBelief =
  | {
      readonly kind: 'unordered_multiset';
      readonly jokers: readonly VisibleJoker[];
      /** Optional H1-clean canonical index permutations consistent with observed public scoreDelta(s). */
      readonly consistentPermutations?: readonly (readonly number[])[] | undefined;
    }
  | {
      readonly kind: 'unknown';
      readonly reason: string;
    };

export interface RoundInput {
  readonly schemaVersion: 1;
  readonly deckId: string;
  readonly stakeId: string;
  readonly ante: number;
  readonly money: number;
  readonly blind: {
    readonly kind: 'small' | 'big' | 'boss';
    readonly bossId: string | null;
    readonly target: number;
    readonly scored: number;
    readonly mouthLock: HandId | null;
    readonly oxTargetHand?: HandId | null | undefined;
    readonly forcedIndices: readonly number[];
  };
  readonly handsLeft: number;
  readonly handsUsed: number;
  readonly discardsLeft: number;
  readonly discardsUsed: number;
  readonly handSize: number;
  readonly selectionLimit: number;
  readonly hand: readonly HandCard[];
  readonly jokers: readonly (VisibleJoker | null)[];
  readonly jokerBelief?: JokerBelief | null | undefined;
  readonly jokerSlots: number;
  readonly hands: Readonly<Record<HandId, HandStats>>;
  readonly vouchers: readonly string[];
  readonly heldPlanets: Readonly<Partial<Record<HandId, number>>>;
  readonly freeConsumableSlots: number;
  readonly drawBelief: DrawBelief;
}

export type ReasonCode =
  | 'GUARANTEED_FINISH' | 'ON_PACE' | 'PRESERVE_SCORING_CORE'
  | 'PRESERVE_HELD_TRIGGER' | 'PRESERVE_DISCARD_RESOURCE'
  | 'IMPROVE_SURVIVAL' | 'FISH_HAND_TYPE' | 'CYCLE_HIDDEN'
  | 'BOSS_RESTRICTION' | 'LAST_HAND_RISK' | 'LIMITED_INFORMATION';

export interface RoundReason {
  readonly reasonCode: ReasonCode;
  readonly message: string;
  readonly cardIndices: readonly number[];
  readonly jokerIndices: readonly number[];
}

export interface RoundDecision {
  readonly schemaVersion: 1;
  readonly action: 'play' | 'discard';
  readonly cardIndices: readonly number[];
  readonly bestVisiblePlay: {
    readonly cardIndices: readonly number[];
    readonly scoringIndices: readonly number[];
    readonly handId: HandId;
    readonly score: number;
    readonly scoreKind: 'exact' | 'floor' | 'estimate';
  } | null;
  readonly projection: {
    readonly scoreRemaining: number;
    readonly pace: number;
    readonly immediateScore: number | null;
    readonly immediateMargin: number | null;
    readonly projectedRoundScore: number | null;
    readonly projectedRoundMargin: number | null;
    readonly survivalProbability: number | null;
    readonly samples: number;
  };
  readonly primaryReason: RoundReason;
  readonly secondaryReasons: readonly RoundReason[];
  readonly evaluation: 'deterministic' | 'sampled' | 'visible-fallback';
  readonly needsReview: boolean;
  readonly limitations: readonly string[];
}

export interface RoundEngineTelemetry {
  readonly rootEnumerated: number;
  readonly rootRows: number;
  readonly rootEfhiiiCount: number;
  readonly rootFallbackCount: number;
  readonly rootBossDisallowedCount: number;
  readonly stageBEvaluations: 0;
  readonly stageCReevaluations: number;
  readonly discardCandidatesEvaluated: number;
  readonly truncated: boolean;
  readonly scoreHandCalls: 0;
  readonly chosenChips: number | null;
  readonly chosenMult: number | null;
  readonly chosenMoneyDelta: number | null;
  readonly chosenEngine: 'efhiii' | 'visible-fallback' | 'boss-disallowed' | null;
  readonly reviewReason: string | null;
}

export const ALL_RANKS: readonly Rank[] = [
  '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A',
];
export const ALL_SUITS: readonly Suit[] = ['S', 'H', 'D', 'C'];
export const ALL_HAND_IDS: readonly HandId[] = [
  'high_card', 'pair', 'two_pair', 'three_kind',
  'straight', 'flush', 'full_house', 'four_kind',
  'straight_flush', 'five_kind', 'flush_house', 'flush_five',
];
export const ALL_EDITIONS: readonly Edition[] = ['base', 'foil', 'holographic', 'polychrome', 'negative'];
export const ALL_ENHANCEMENTS: readonly Enhancement[] = [
  'none', 'bonus', 'mult', 'wild', 'glass', 'steel', 'stone', 'gold', 'lucky',
];
export const ALL_SEALS: readonly Seal[] = ['none', 'red', 'blue', 'purple', 'gold'];

export const HAND_LABEL_ES: Readonly<Record<HandId, string>> = {
  high_card: 'Carta alta',
  pair: 'Pareja',
  two_pair: 'Doble pareja',
  three_kind: 'Trío',
  straight: 'Escalera',
  flush: 'Color',
  full_house: 'Full',
  four_kind: 'Póker',
  straight_flush: 'Escalera de color',
  five_kind: 'Quintilla',
  flush_house: 'Full de color',
  flush_five: 'Quintilla de color',
};

const RANK_SET = new Set<string>(ALL_RANKS);
const SUIT_SET = new Set<string>(ALL_SUITS);
const HAND_SET = new Set<string>(ALL_HAND_IDS);
const EDITION_SET = new Set<string>(ALL_EDITIONS);
const ENHANCEMENT_SET = new Set<string>(ALL_ENHANCEMENTS);
const SEAL_SET = new Set<string>(ALL_SEALS);
const BLIND_KIND_SET = new Set<string>(['small', 'big', 'boss']);

const FORBIDDEN_ROOT_FIELDS = [
  'seed', 'runId', 'cards', 'deckMultiset', 'port', 'id', 'sort_id', 'revision', 'recordedAt', 'scoreDelta',
];

export function isRank(v: unknown): v is Rank {
  return typeof v === 'string' && RANK_SET.has(v);
}

export function isSuit(v: unknown): v is Suit {
  return typeof v === 'string' && SUIT_SET.has(v);
}

export function isHandId(v: unknown): v is HandId {
  return typeof v === 'string' && HAND_SET.has(v);
}

export function canonicalCardKey(card: CardSpec): string {
  return [
    card.rank,
    card.suit,
    card.enhancement ?? 'null',
    card.edition ?? 'null',
    card.seal ?? 'null',
    card.extraChips === null ? 'null' : String(card.extraChips),
  ].join('|');
}

function assertSafeNonNegInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`RoundInput inválido: ${label} debe ser un entero >= 0.`);
  }
  return value;
}

function assertSafePosInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`RoundInput inválido: ${label} debe ser un entero >= 1.`);
  }
  return value;
}

function validateCardSpec(spec: unknown, label: string): void {
  if (!spec || typeof spec !== 'object') {
    throw new Error(`RoundInput inválido: ${label} debe ser un objeto CardSpec.`);
  }
  const c = spec as Record<string, unknown>;
  if (!isRank(c.rank)) throw new Error(`RoundInput inválido: ${label}.rank inválido.`);
  if (!isSuit(c.suit)) throw new Error(`RoundInput inválido: ${label}.suit inválido.`);
  if (c.enhancement !== null && (typeof c.enhancement !== 'string' || !ENHANCEMENT_SET.has(c.enhancement))) {
    throw new Error(`RoundInput inválido: ${label}.enhancement inválido.`);
  }
  if (c.edition !== null && (typeof c.edition !== 'string' || !EDITION_SET.has(c.edition))) {
    throw new Error(`RoundInput inválido: ${label}.edition inválido.`);
  }
  if (c.seal !== null && (typeof c.seal !== 'string' || !SEAL_SET.has(c.seal))) {
    throw new Error(`RoundInput inválido: ${label}.seal inválido.`);
  }
  if (c.extraChips !== null && (typeof c.extraChips !== 'number' || !Number.isSafeInteger(c.extraChips) || c.extraChips < 0)) {
    throw new Error(`RoundInput inválido: ${label}.extraChips inválido.`);
  }
}

function validatePool(pool: unknown, label: string): number {
  if (!Array.isArray(pool)) {
    throw new Error(`RoundInput inválido: ${label} debe ser un array.`);
  }
  let sum = 0;
  for (let i = 0; i < pool.length; i++) {
    const entry = pool[i];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`RoundInput inválido: ${label}[${i}] debe ser objeto.`);
    }
    const rec = entry as Record<string, unknown>;
    validateCardSpec(rec.card, `${label}[${i}].card`);
    const count = assertSafePosInt(rec.count, `${label}[${i}].count`);
    sum += count;
  }
  return sum;
}

export function validateRoundInput(input: unknown): RoundInput {
  if (!input || typeof input !== 'object') {
    throw new Error('RoundInput inválido: se esperaba un objeto.');
  }
  const raw = input as Record<string, unknown>;
  for (const field of FORBIDDEN_ROOT_FIELDS) {
    if (Object.hasOwn(raw, field)) {
      throw new Error(`RoundInput inválido (H1): campo prohibido "${field}".`);
    }
  }
  if (raw.schemaVersion !== 1) {
    throw new Error('RoundInput inválido: schemaVersion debe ser 1.');
  }
  if (typeof raw.deckId !== 'string' || !raw.deckId.trim()) {
    throw new Error('RoundInput inválido: deckId requerido.');
  }
  if (typeof raw.stakeId !== 'string' || !raw.stakeId.trim()) {
    throw new Error('RoundInput inválido: stakeId requerido.');
  }
  assertSafePosInt(raw.ante, 'ante');
  if (typeof raw.money !== 'number' || !Number.isSafeInteger(raw.money)) {
    throw new Error('RoundInput inválido: money debe ser entero seguro.');
  }

  if (!raw.blind || typeof raw.blind !== 'object') {
    throw new Error('RoundInput inválido: falta blind activa.');
  }
  const blind = raw.blind as Record<string, unknown>;
  if (typeof blind.kind !== 'string' || !BLIND_KIND_SET.has(blind.kind)) {
    throw new Error('RoundInput inválido: blind.kind inválido.');
  }
  if (blind.bossId !== null && (typeof blind.bossId !== 'string' || !blind.bossId.trim())) {
    throw new Error('RoundInput inválido: blind.bossId debe ser string o null.');
  }
  const target = assertSafePosInt(blind.target, 'blind.target');
  const scored = assertSafeNonNegInt(blind.scored, 'blind.scored');
  if (target - scored <= 0) {
    throw new Error('RoundInput inválido: la ciega no tiene objetivo positivo pendiente.');
  }
  if (blind.mouthLock !== null && !isHandId(blind.mouthLock)) {
    throw new Error('RoundInput inválido: blind.mouthLock inválido.');
  }
  if (blind.oxTargetHand !== undefined && blind.oxTargetHand !== null && !isHandId(blind.oxTargetHand)) {
    throw new Error('RoundInput inválido: blind.oxTargetHand inválido.');
  }
  if (!Array.isArray(blind.forcedIndices)) {
    throw new Error('RoundInput inválido: blind.forcedIndices debe ser un array.');
  }

  assertSafePosInt(raw.handsLeft, 'handsLeft');
  assertSafeNonNegInt(raw.handsUsed, 'handsUsed');
  assertSafeNonNegInt(raw.discardsLeft, 'discardsLeft');
  assertSafeNonNegInt(raw.discardsUsed, 'discardsUsed');
  assertSafePosInt(raw.handSize, 'handSize');
  const selectionLimit = assertSafePosInt(raw.selectionLimit, 'selectionLimit');
  assertSafeNonNegInt(raw.jokerSlots, 'jokerSlots');
  assertSafeNonNegInt(raw.freeConsumableSlots, 'freeConsumableSlots');

  if (!Array.isArray(raw.hand) || raw.hand.length === 0) {
    throw new Error('RoundInput inválido: hand debe contener al menos una carta.');
  }
  for (let i = 0; i < raw.hand.length; i++) {
    const item = raw.hand[i];
    if (!item || typeof item !== 'object') {
      throw new Error(`RoundInput inválido: hand[${i}] inválido.`);
    }
    const rec = item as Record<string, unknown>;
    if (rec.visibility === 'hidden') {
      // Strictly never inspect any other property on hidden cards (H1).
      continue;
    }
    if (rec.visibility !== 'visible') {
      throw new Error(`RoundInput inválido: hand[${i}].visibility inválido.`);
    }
    validateCardSpec(rec.card, `hand[${i}].card`);
    if (typeof rec.debuffed !== 'boolean') {
      throw new Error(`RoundInput inválido: hand[${i}].debuffed debe ser boolean.`);
    }
  }

  const maxSelect = Math.min(5, selectionLimit, raw.hand.length);
  if (blind.forcedIndices.length > maxSelect) {
    throw new Error('RoundInput inválido: blind.forcedIndices excede el límite de selección.');
  }
  let prevForced = -1;
  for (let i = 0; i < blind.forcedIndices.length; i++) {
    const idx = blind.forcedIndices[i];
    if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= raw.hand.length) {
      throw new Error(`RoundInput inválido: blind.forcedIndices[${i}] fuera de rango.`);
    }
    if (idx <= prevForced) {
      throw new Error('RoundInput inválido: blind.forcedIndices debe ser único y estrictamente ascendente.');
    }
    prevForced = idx;
  }

  if (!Array.isArray(raw.jokers)) {
    throw new Error('RoundInput inválido: jokers debe ser un array.');
  }
  const validateVisibleJoker = (j: unknown, label: string): void => {
    if (!j || typeof j !== 'object') {
      throw new Error(`RoundInput inválido: ${label} inválido.`);
    }
    const rec = j as Record<string, unknown>;
    if (typeof rec.catalogId !== 'string' || !rec.catalogId.trim()) {
      throw new Error(`RoundInput inválido: ${label}.catalogId requerido.`);
    }
    if (rec.edition !== null && (typeof rec.edition !== 'string' || !EDITION_SET.has(rec.edition))) {
      throw new Error(`RoundInput inválido: ${label}.edition inválido.`);
    }
    if (typeof rec.debuffed !== 'boolean') {
      throw new Error(`RoundInput inválido: ${label}.debuffed debe ser boolean.`);
    }
    if (rec.sellValue !== null && (typeof rec.sellValue !== 'number' || !Number.isSafeInteger(rec.sellValue) || rec.sellValue < 0)) {
      throw new Error(`RoundInput inválido: ${label}.sellValue inválido.`);
    }
    if (!rec.counters || typeof rec.counters !== 'object' || Array.isArray(rec.counters)) {
      throw new Error(`RoundInput inválido: ${label}.counters debe ser un objeto.`);
    }
    for (const [k, v] of Object.entries(rec.counters as Record<string, unknown>)) {
      if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v))) {
        throw new Error(`RoundInput inválido: ${label}.counters.${k} debe ser entero o null.`);
      }
    }
    if (rec.targetSuit !== null && !isSuit(rec.targetSuit)) {
      throw new Error(`RoundInput inválido: ${label}.targetSuit inválido.`);
    }
    if (rec.targetRank !== null && !isRank(rec.targetRank)) {
      throw new Error(`RoundInput inválido: ${label}.targetRank inválido.`);
    }
    if (rec.targetHand !== null && !isHandId(rec.targetHand)) {
      throw new Error(`RoundInput inválido: ${label}.targetHand inválido.`);
    }
  };
  for (let i = 0; i < raw.jokers.length; i++) {
    const j = raw.jokers[i];
    if (j === null) continue;
    validateVisibleJoker(j, `jokers[${i}]`);
  }
  if (raw.jokerBelief !== undefined && raw.jokerBelief !== null) {
    if (typeof raw.jokerBelief !== 'object') {
      throw new Error('RoundInput inválido: jokerBelief debe ser un objeto o null.');
    }
    const jb = raw.jokerBelief as Record<string, unknown>;
    if (jb.kind === 'unordered_multiset') {
      if (!Array.isArray(jb.jokers)) {
        throw new Error('RoundInput inválido: jokerBelief.jokers debe ser un array.');
      }
      if (raw.jokers.some(j => j === null) && jb.jokers.length !== raw.jokers.length) {
        throw new Error(
          `RoundInput inválido: jokerBelief.jokers.length=${jb.jokers.length} !== jokers.length=${raw.jokers.length}.`,
        );
      }
      for (let i = 0; i < jb.jokers.length; i++) {
        validateVisibleJoker(jb.jokers[i], `jokerBelief.jokers[${i}]`);
      }
      if (jb.consistentPermutations !== undefined) {
        if (!Array.isArray(jb.consistentPermutations)) {
          throw new Error('RoundInput inválido: jokerBelief.consistentPermutations debe ser un array.');
        }
        const n = jb.jokers.length;
        for (let p = 0; p < jb.consistentPermutations.length; p++) {
          const perm = jb.consistentPermutations[p];
          if (!Array.isArray(perm) || perm.length !== n) {
            throw new Error(`RoundInput inválido: consistentPermutations[${p}] longitud inválida.`);
          }
          const seen = new Set<number>();
          for (const idx of perm) {
            if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= n || seen.has(idx)) {
              throw new Error(`RoundInput inválido: consistentPermutations[${p}] permutación inválida.`);
            }
            seen.add(idx);
          }
        }
      }
    } else if (jb.kind === 'unknown') {
      if (typeof jb.reason !== 'string' || !jb.reason.trim()) {
        throw new Error('RoundInput inválido: jokerBelief unknown requiere reason.');
      }
    } else {
      throw new Error('RoundInput inválido: jokerBelief.kind inválido.');
    }
  }

  if (!raw.hands || typeof raw.hands !== 'object') {
    throw new Error('RoundInput inválido: falta hands.');
  }
  const handsRec = raw.hands as Record<string, unknown>;
  for (const id of ALL_HAND_IDS) {
    const stat = handsRec[id];
    if (!stat || typeof stat !== 'object') {
      throw new Error(`RoundInput inválido: falta hands.${id}.`);
    }
    const s = stat as Record<string, unknown>;
    assertSafePosInt(s.level, `hands.${id}.level`);
    assertSafeNonNegInt(s.chips, `hands.${id}.chips`);
    assertSafePosInt(s.mult, `hands.${id}.mult`);
    assertSafeNonNegInt(s.playedRun, `hands.${id}.playedRun`);
    assertSafeNonNegInt(s.playedRound, `hands.${id}.playedRound`);
  }

  if (!Array.isArray(raw.vouchers) || !raw.vouchers.every(v => typeof v === 'string')) {
    throw new Error('RoundInput inválido: vouchers debe ser string[].');
  }
  if (!raw.heldPlanets || typeof raw.heldPlanets !== 'object' || Array.isArray(raw.heldPlanets)) {
    throw new Error('RoundInput inválido: heldPlanets debe ser un objeto.');
  }
  for (const [k, v] of Object.entries(raw.heldPlanets as Record<string, unknown>)) {
    if (!isHandId(k)) throw new Error(`RoundInput inválido: heldPlanets.${k} inválido.`);
    if (v !== undefined) assertSafeNonNegInt(v, `heldPlanets.${k}`);
  }

  if (!raw.drawBelief || typeof raw.drawBelief !== 'object') {
    throw new Error('RoundInput inválido: falta drawBelief.');
  }
  const db = raw.drawBelief as Record<string, unknown>;
  if (db.kind === 'exact') {
    const drawCount = assertSafeNonNegInt(db.drawCount, 'drawBelief.drawCount');
    const sum = validatePool(db.pool, 'drawBelief.pool');
    if (sum !== drawCount) {
      throw new Error(`RoundInput inválido: drawBelief exact requiere sum(pool)=${sum} === drawCount=${drawCount}.`);
    }
  } else if (db.kind === 'exchangeable') {
    const drawCount = assertSafeNonNegInt(db.drawCount, 'drawBelief.drawCount');
    const hiddenInHand = assertSafeNonNegInt(db.hiddenInHand, 'drawBelief.hiddenInHand');
    const hiddenRemoved = assertSafeNonNegInt(db.hiddenRemoved, 'drawBelief.hiddenRemoved');
    const sum = validatePool(db.pool, 'drawBelief.pool');
    if (sum !== drawCount + hiddenInHand + hiddenRemoved) {
      throw new Error(
        `RoundInput inválido: drawBelief exchangeable requiere sum(pool)=${sum} === ${drawCount + hiddenInHand + hiddenRemoved}.`,
      );
    }
  } else if (db.kind === 'unknown') {
    if (db.drawCount !== null) assertSafeNonNegInt(db.drawCount, 'drawBelief.drawCount');
    if (typeof db.reason !== 'string' || !db.reason.trim()) {
      throw new Error('RoundInput inválido: drawBelief unknown requiere reason.');
    }
  } else {
    throw new Error('RoundInput inválido: drawBelief.kind inválido.');
  }

  return input as RoundInput;
}
