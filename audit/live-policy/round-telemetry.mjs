const handId = name => name.toLowerCase().replaceAll(' ', '_').replace(/^(three|four|five)_of_a_kind$/, '$1_kind');

export function recordRoundTelemetry(telemetry, writeRow, { id, before, decision, after, origin }) {
  telemetry.observe(before, decision, after, origin);
  if (before.state === 'SELECTING_HAND' && ['ROUND_EVAL', 'GAME_OVER', 'SHOP', 'BLIND_SELECT'].includes(after.state)) {
    writeRow({ type: 'round_telemetry', id, ...telemetry.snapshot(after) });
  }
}

export function createRoundTelemetry() {
  let round;
  const levels = new Map();
  const played = new Map();
  const targets = new Set();
  const rememberLevels = visible => {
    for (const [handType, hand] of Object.entries(visible.hands ?? {})) {
      if (Number.isFinite(hand.level)) levels.set(handId(handType), hand.level);
    }
  };
  return {
    observe(before, decision, after, origin) {
      if (decision.method === 'select' && after.state === 'SELECTING_HAND') {
        levels.clear();
        played.clear();
        targets.clear();
        rememberLevels(after);
        round = { ante: after.ante_num, round: after.round_num, discardsAvailable: after.round?.discards_left ?? null };
      }
      if (!round || before.state !== 'SELECTING_HAND') return;
      rememberLevels(after);
      if (origin === 'hand_tool' && decision.best?.hand) targets.add(handId(decision.best.hand));
      if (decision.method === 'play') {
        for (const [handType, hand] of Object.entries(after.hands ?? {})) {
          const previous = before.hands?.[handType]?.played;
          if (Number.isFinite(previous) && hand.played > previous) {
            const id = handId(handType);
            played.set(id, (played.get(id) ?? 0) + hand.played - previous);
          }
        }
      }
    },
    snapshot(visible) {
      const handsPlayed = [...played].map(([handType, count]) => ({ handType, count, level: levels.get(handType) ?? null }));
      return {
        ...round,
        targetHands: [...targets],
        handLevels: Object.fromEntries(levels),
        handsPlayed,
        discardsUsed: visible.round?.discards_used ?? null,
        discardsAvailable: round?.discardsAvailable ?? null,
        retainedConsumables: (visible.consumables?.cards ?? []).map(card => card.key ?? card.label ?? null),
      };
    },
  };
}
