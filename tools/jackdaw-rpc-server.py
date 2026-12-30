#!/usr/bin/env python3
"""In-process HTTP JSON-RPC 2.0 server wrapping jackdaw.core.Game with
BalatroBot v1.5.2-advisor.1 parity:

1. Unlock profiles (`initially_unlocked` matches live BalatroAdvisorAPI profile:
   45 locked jokers + 4 undiscovered edition tags + 16 tier-2 vouchers banned
   via `sets.banned_keys`; `full_collection` leaves all unlocked).
2. Full vanilla Balatro 1.0.1o action parity that upstream `jackdaw serve`
   restricts under BALATROBOT legality:
   - `buy({ card, use: true })` via `BuyAndUse` (works even with 2/2 full tray)
   - `sell` inside `SMODS_BOOSTER_OPENED` (`PACK_OPENING`)
   - `buy` for Negative jokers/consumables at full slots
3. Strict H1 public tooltip enrichment (`enrich_public_tooltips`):
   - Populates `blinds.boss.effect`, `blinds.*.tag_effect`, face-up joker
     `value.effect` (including `"All abilities are disabled"` when debuffed),
     and face-up playing-card chip/Hiker `value.effect` strings matching
     Balatro 1.0.1o so `public-counters-adapter.mjs` & `playtest-visible-state.mjs`
     work identically without exposing any hidden engine state.
"""
from __future__ import annotations

import argparse
import json
import signal
import socket
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

from jackdaw.core.game import Game, IllegalActionError, NotPortedError, random_seed
from jackdaw.engine.actions import (
    BuyAndUse,
    BuyCard,
    CashOut,
    Discard,
    GamePhase,
    NextRound,
    OpenBooster,
    PickPackCard,
    PlayHand,
    RedeemVoucher,
    Reroll,
    SelectBlind,
    SellCard,
    SkipBlind,
    SkipPack,
    SwapHandLeft,
    SwapJokersLeft,
    UseConsumable,
)

# ---------------------------------------------------------------------------
# Exact unlock profile matching BalatroAdvisorAPI / src/advisor/shadow22/pool.ts
# ---------------------------------------------------------------------------

LOCKED_JOKERS_INITIALLY: tuple[str, ...] = (
    "j_ticket", "j_mr_bones", "j_acrobat", "j_sock_and_buskin", "j_swashbuckler",
    "j_troubadour", "j_certificate", "j_smeared", "j_throwback", "j_hanging_chad",
    "j_rough_gem", "j_bloodstone", "j_arrowhead", "j_onyx_agate", "j_glass",
    "j_ring_master", "j_flower_pot", "j_blueprint", "j_wee", "j_merry_andy",
    "j_oops", "j_idol", "j_seeing_double", "j_matador", "j_hit_the_road",
    "j_duo", "j_trio", "j_family", "j_order", "j_tribe", "j_stuntman",
    "j_invisible", "j_brainstorm", "j_satellite", "j_shoot_the_moon",
    "j_drivers_license", "j_cartomancer", "j_astronomer", "j_burnt",
    "j_bootstraps", "j_caino", "j_triboulet", "j_yorick", "j_chicot", "j_perkeo",
)

UNDISCOVERED_EDITION_TAGS: tuple[str, ...] = (
    "tag_foil", "tag_holo", "tag_polychrome", "tag_negative",
)

LOCKED_VOUCHERS_TIER2: tuple[str, ...] = (
    "v_overstock_plus", "v_liquidation", "v_glow_up", "v_reroll_glut",
    "v_omen_globe", "v_observatory", "v_nacho_tong", "v_recyclomancy",
    "v_tarot_tycoon", "v_planet_tycoon", "v_money_tree", "v_antimatter",
    "v_illusion", "v_petroglyph", "v_retcon", "v_palette",
)

INITIALLY_UNLOCKED_BANNED: list[str] = sorted(
    (*LOCKED_JOKERS_INITIALLY, *UNDISCOVERED_EDITION_TAGS, *LOCKED_VOUCHERS_TIER2)
)

# ---------------------------------------------------------------------------
# Static Balatro 1.0.1o English localization tables (public UI text only)
# ---------------------------------------------------------------------------

BOSS_EFFECTS: dict[str, str] = {
    "The Hook": "Discards 2 random cards per hand played",
    "The Ox": "Playing a #1# sets money to $0",
    "The House": "First hand is drawn face down",
    "The Wall": "Extra large blind",
    "The Wheel": "1 in 7 cards get drawn face down",
    "The Arm": "Decrease level of played poker hand",
    "The Club": "All Club cards are debuffed",
    "The Fish": "Cards drawn face down after each hand played",
    "The Psychic": "Must play 5 cards",
    "The Goad": "All Spade cards are debuffed",
    "The Water": "Start with 0 discards",
    "The Window": "All Diamond cards are debuffed",
    "The Manacle": "-1 Hand Size",
    "The Eye": "No repeat hand types this round",
    "The Mouth": "Play only 1 hand type this round",
    "The Plant": "All face cards are debuffed",
    "The Serpent": "After Play or Discard, always draw 3 cards",
    "The Pillar": "Cards played previously this Ante are debuffed",
    "The Needle": "Play only 1 hand",
    "The Head": "All Heart cards are debuffed",
    "The Tooth": "Lose $1 per card played",
    "The Flint": "Base Chips and Mult are halved",
    "The Mark": "All face cards are drawn face down",
    "Amber Acorn": "Flips and shuffles all Joker cards",
    "Verdant Leaf": "All cards debuffed until 1 Joker sold",
    "Violet Vessel": "Very large blind",
    "Crimson Heart": "One random Joker disabled every hand",
    "Cerulean Bell": "Forces 1 card to always be selected",
}

TAG_EFFECTS: dict[str, str] = {
    "Uncommon Tag": "Shop has a free Uncommon Joker",
    "Rare Tag": "Shop has a free Rare Joker",
    "Negative Tag": "Next base edition shop Joker is free and becomes Negative",
    "Foil Tag": "Next base edition shop Joker is free and becomes Foil",
    "Holographic Tag": "Next base edition shop Joker is free and becomes Holographic",
    "Polychrome Tag": "Next base edition shop Joker is free and becomes Polychrome",
    "Investment Tag": "After defeating the Boss Blind, gain $25",
    "Voucher Tag": "Adds one Voucher to the next shop",
    "Boss Tag": "Rerolls the Boss Blind",
    "Standard Tag": "Gives a free Mega Standard Pack",
    "Charm Tag": "Gives a free Mega Arcana Pack",
    "Meteor Tag": "Gives a free Mega Celestial Pack",
    "Buffoon Tag": "Gives a free Mega Buffoon Pack",
    "Handy Tag": "Gives $1 per played hand this run",
    "Garbage Tag": "Gives $1 per unused discard this run",
    "Ethereal Tag": "Gives a free Spectral Pack",
    "Coupon Tag": "Initial cards and booster packs in next shop are free",
    "Double Tag": "Gives a copy of the next selected Tag",
    "Juggle Tag": "+3 hand size next round",
    "D6 Tag": "Rerolls in next shop start at $0",
    "Top-up Tag": "Create up to 2 Common Jokers (Must have room)",
    "Speed Tag": "Gives $5 per skipped Blind this run",
    "Orbital Tag": "Upgrade a poker hand by 3 levels",
    "Economy Tag": "Doubles your money (Max of $40)",
}

DECK_MAP: dict[str, str] = {
    "RED": "b_red", "BLUE": "b_blue", "YELLOW": "b_yellow", "GREEN": "b_green",
    "BLACK": "b_black", "MAGIC": "b_magic", "NEBULA": "b_nebula", "GHOST": "b_ghost",
    "ABANDONED": "b_abandoned", "CHECKERED": "b_checkered", "ZODIAC": "b_zodiac",
    "PAINTED": "b_painted", "ANAGLYPH": "b_anaglyph", "PLASMA": "b_plasma",
    "ERRATIC": "b_erratic",
}

STAKE_MAP: dict[str, int] = {
    "WHITE": 1, "RED": 2, "GREEN": 3, "BLACK": 4,
    "BLUE": 5, "PURPLE": 6, "ORANGE": 7, "GOLD": 8,
}

PHASE_TO_STATE: dict[GamePhase, str] = {
    GamePhase.BLIND_SELECT: "BLIND_SELECT",
    GamePhase.SELECTING_HAND: "SELECTING_HAND",
    GamePhase.ROUND_EVAL: "ROUND_EVAL",
    GamePhase.SHOP: "SHOP",
    GamePhase.PACK_OPENING: "SMODS_BOOSTER_OPENED",
    GamePhase.GAME_OVER: "GAME_OVER",
}

RANK_BASE_CHIPS: dict[str, int] = {
    "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
    "10": 10, "T": 10, "J": 10, "Q": 10, "K": 10, "A": 11,
    "Jack": 10, "Queen": 10, "King": 10, "Ace": 11,
}

# JSON-RPC error codes matching BalatroBot v1.5.2
ERR_INVALID_PARAMS = -32602
ERR_METHOD_NOT_FOUND = -32601
ERR_INTERNAL = -32603
ERR_BAD_REQUEST = -32000
ERR_NOT_ALLOWED = -32001
ERR_INVALID_STATE = -32002


class RpcError(Exception):
    def __init__(self, code: int, name: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.name = name
        self.message = message


def _fmt_num(val: Any) -> str:
    try:
        f = float(val)
    except (TypeError, ValueError):
        return "0"
    if f.is_integer():
        return str(int(f))
    return f"{f:.2f}".rstrip("0").rstrip(".")


def _is_hidden(card: dict[str, Any]) -> bool:
    st = card.get("state")
    return isinstance(st, dict) and bool(st.get("hidden"))


def _is_debuffed(card: dict[str, Any]) -> bool:
    st = card.get("state")
    return isinstance(st, dict) and bool(st.get("debuff"))


def _format_joker_effect(
    raw_joker: dict[str, Any],
    current_round: dict[str, Any],
    game_state: dict[str, Any],
    deck_size: int,
    full_deck_size: int,
    enhanced_count: int,
    tarots_used: int,
    steel_count: int,
    stone_count: int,
    joker_count: int,
    joker_slots: int,
) -> str | None:
    """Format exact Balatro 1.0.1o English tooltip string from public runtime ability state."""
    key = raw_joker.get("center", "")
    ab = raw_joker.get("ability") or {}
    extra = ab.get("extra")
    x_mult = ab.get("x_mult", 1)
    mult = ab.get("mult", 0)

    if key == "j_ramen":
        return f"X{_fmt_num(x_mult)} Mult, loses X0.01 Mult per card discarded"
    if key == "j_campfire":
        return f"This Joker gains X0.25 Mult for each card sold, resets when Boss Blind is defeated (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_hologram":
        return f"This Joker gains X0.25 Mult every time a playing card is added to your deck (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_constellation":
        return f"This Joker gains X0.1 Mult every time a Planet card is used (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_vampire":
        return f"This Joker gains X0.1 Mult per scoring Enhanced card played, removes card Enhancement (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_obelisk":
        return f"This Joker gains X0.2 Mult per consecutive hand played without playing your most played poker hand (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_madness":
        return f"When Small Blind or Big Blind is selected, gain X0.5 Mult and destroy a random Joker (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_lucky_cat":
        return f"This Joker gains X0.25 Mult every time a Lucky card successfully triggers (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_glass":
        return f"This Joker gains X0.75 Mult for every Glass Card that is destroyed (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_caino":
        return f"This Joker gains X1 Mult when a face card is destroyed (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_hit_the_road":
        return f"This Joker gains X0.5 Mult for every Jack discarded this round (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_yorick":
        rem = ab.get("yorick_discards")
        if rem is None and isinstance(extra, dict):
            rem = extra.get("discards", 23)
        rem_i = int(rem) if rem is not None else 23
        return f"This Joker gains X1 Mult every 23 [{rem_i}] cards discarded (Currently X{_fmt_num(x_mult)} Mult)"
    if key == "j_green_joker":
        return f"+1 Mult per hand played, -1 Mult per discard (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_ride_the_bus":
        return f"This Joker gains +1 Mult per consecutive hand played without a scoring face card (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_red_card":
        return f"This Joker gains +3 Mult when any Booster Pack is skipped (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_flash":
        return f"This Joker gains +2 Mult per reroll in the shop (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_ceremonial":
        return f"When Blind is selected, destroy Joker to the right and permanently add double its sell value to this Mult (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_trousers":
        return f"This Joker gains +2 Mult if played hand contains a Two Pair (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_runner":
        chips = extra.get("chips", 0) if isinstance(extra, dict) else 0
        return f"Gains +15 Chips if played hand contains a Straight (Currently +{_fmt_num(chips)} Chips)"
    if key == "j_square":
        chips = extra.get("chips", 0) if isinstance(extra, dict) else 0
        return f"This Joker gains +4 Chips if played hand has exactly 4 cards (Currently {_fmt_num(chips)} Chips)"
    if key == "j_wee":
        chips = extra.get("chips", 0) if isinstance(extra, dict) else 0
        return f"This Joker gains +8 Chips when each played 2 is scored (Currently +{_fmt_num(chips)} Chips)"
    if key == "j_castle":
        chips = extra.get("chips", 0) if isinstance(extra, dict) else 0
        suit = (current_round.get("castle_card") or {}).get("suit") or "Spades"
        return f"This Joker gains +3 Chips per discarded {suit} card, suit changes every round (Currently +{_fmt_num(chips)} Chips)"
    if key == "j_ice_cream":
        chips = extra.get("chips", 100) if isinstance(extra, dict) else 100
        return f"+{_fmt_num(chips)} Chips, -5 Chips for every hand played"
    if key == "j_popcorn":
        return f"+{_fmt_num(mult)} Mult, -4 Mult per round played"
    if key == "j_selzer":
        hands_rem = extra if isinstance(extra, (int, float)) else 10
        return f"Retrigger all cards played for the next {_fmt_num(hands_rem)} hands"
    if key == "j_loyalty_card":
        rem = ab.get("loyalty_remaining")
        rem_i = int(rem) if rem is not None else 0
        status = "active" if rem_i <= 0 else f"{rem_i} remaining"
        return f"X4 Mult every 6 hands played ({status})"
    if key == "j_rocket":
        dollars = extra.get("dollars", 1) if isinstance(extra, dict) else 1
        return f"Earn ${_fmt_num(dollars)} at end of round. Payout increases by $2 when Boss Blind is defeated"
    if key == "j_turtle_bean":
        h_size = extra.get("h_size", 5) if isinstance(extra, dict) else 5
        return f"+{_fmt_num(h_size)} hand size, reduces by 1 every round"
    if key == "j_ancient":
        suit = (current_round.get("ancient_card") or {}).get("suit") or "Spades"
        return f"Each played card with {suit} gives X1.5 Mult when scored, suit changes at end of round"
    if key == "j_mail":
        rank = (current_round.get("mail_card") or {}).get("rank") or "Ace"
        return f"Earn $5 for each discarded {rank}, rank changes every round"
    if key == "j_idol":
        idol = current_round.get("idol_card") or {}
        rank = idol.get("rank") or "Ace"
        suit = idol.get("suit") or "Spades"
        return f"Each played {rank} of {suit} gives X2 Mult when scored. Card changes every round"
    if key == "j_invisible":
        rounds = ab.get("invis_rounds", 0)
        return f"After 2 rounds, sell this card to Duplicate a random Joker (Currently {int(rounds)}/2)"
    if key == "j_todo_list":
        hand_name = ab.get("to_do_poker_hand") or (extra.get("poker_hand") if isinstance(extra, dict) else None) or "High Card"
        return f"Earn $4 if poker hand is a {hand_name}, poker hand changes at end of round"
    if key == "j_steel_joker":
        return f"Gives X0.2 Mult for each Steel Card in your full deck (Currently X{_fmt_num(1 + 0.2 * steel_count)} Mult)"
    if key == "j_stone":
        return f"Gives +25 Chips for each Stone Card in your full deck (Currently +{25 * stone_count} Chips)"
    if key == "j_blue_joker":
        return f"+2 Chips for each remaining card in deck (Currently +{2 * deck_size} Chips)"
    if key == "j_throwback":
        return f"X0.25 Mult for each Blind skipped this run (Currently X{_fmt_num(1 + 0.25 * int(game_state.get('skips', 0)))} Mult)"
    if key == "j_abstract":
        return f"+3 Mult for each Joker card (Currently +{3 * joker_count} Mult)"
    if key == "j_bull":
        dollars = max(0, int(game_state.get("dollars", 0)))
        return f"+2 Chips for each $1 you have (Currently +{2 * dollars} Chips)"
    if key == "j_bootstraps":
        dollars = max(0, int(game_state.get("dollars", 0)))
        return f"+2 Mult for every $5 you have (Currently +{2 * (dollars // 5)} Mult)"
    if key == "j_stencil":
        return f"X1 Mult for each empty Joker slot (Currently X{max(1, joker_slots - joker_count)} Mult)"
    if key == "j_swashbuckler":
        return f"Adds the sell value of all other owned Jokers to Mult (Currently +{_fmt_num(mult)} Mult)"
    if key == "j_fortune_teller":
        return f"+1 Mult per Tarot card used this run (Currently +{tarots_used})"
    if key == "j_drivers_license":
        return f"X3 Mult if you have at least 16 Enhanced cards in your full deck (Currently {enhanced_count})"
    if key == "j_erosion":
        start_size = int(game_state.get("starting_deck_size", 52))
        diff = max(0, (start_size - full_deck_size) * 4)
        return f"+4 Mult for each card below {start_size} in your full deck (Currently +{diff} Mult)"
    return None


def _format_playing_card_effect(card_bv: dict[str, Any], raw_card: dict[str, Any] | None) -> str | None:
    """Populate chip / extra-chip text so `parseCardPermanentBonus` recovers Hiker `perma_bonus`."""
    if not raw_card:
        return None
    ab = raw_card.get("ability") or {}
    perma = int(ab.get("perma_bonus") or 0)
    if perma <= 0:
        return None
    rank = (card_bv.get("value") or {}).get("rank")
    base_chips = RANK_BASE_CHIPS.get(str(rank), 0)
    mod = card_bv.get("modifier")
    enh = str(mod.get("enhancement", "NONE")).upper() if isinstance(mod, dict) else "NONE"
    if enh == "STONE":
        return f"+{50 + perma} chips"
    if enh == "BONUS":
        return f"+{base_chips} chips, +{30 + perma} extra chips"
    if enh == "NONE" or enh == "":
        return f"+{base_chips + perma} chips"
    return f"+{base_chips} chips, +{perma} extra chips"


def _menu_view() -> dict[str, Any]:
    return {
        "state": "MENU",
        "round_num": 0,
        "ante_num": 0,
        "money": 0,
        "won": False,
        "deck": "RED",
        "stake": "WHITE",
        "used_vouchers": [],
        "hands": {},
        "round": {
            "hands_left": 0,
            "hands_played": 0,
            "discards_left": 0,
            "discards_used": 0,
            "reroll_cost": 5,
            "chips": 0,
        },
        "blinds": {},
    }


def enrich_public_tooltips(bv: dict[str, Any], game: Game) -> dict[str, Any]:
    """Enrich `game.bot_view()` with strict-H1 public Balatro 1.0.1o UI text fields."""
    blinds = bv.get("blinds") or {}
    boss = blinds.get("boss")
    if isinstance(boss, dict) and boss.get("name") in BOSS_EFFECTS:
        boss["effect"] = BOSS_EFFECTS[boss["name"]]
    for kind in ("small", "big", "boss"):
        b = blinds.get(kind)
        if isinstance(b, dict):
            tn = b.get("tag_name")
            if tn and tn in TAG_EFFECTS:
                b["tag_effect"] = TAG_EFFECTS[tn]

    # Collect public-facing raw areas needed only for visible tooltip values
    raw_jokers = game.view("jokers") or []
    raw_jokers_by_id = {int(j["sort_id"]): j for j in raw_jokers}
    current_round = game.view("current_round") or {}
    game_state = game.view("game") or {}

    raw_deck = game.view("deck") or []
    raw_hand = game.view("hand") or []
    raw_discard = game.view("discard") or []
    raw_play = game.view("play") or []
    all_playing = (*raw_deck, *raw_hand, *raw_discard, *raw_play)
    steel_count = sum(1 for c in all_playing if c.get("center") == "m_steel")
    stone_count = sum(1 for c in all_playing if c.get("center") == "m_stone")
    enhanced_count = sum(1 for c in all_playing if str(c.get("center") or "c_base") != "c_base")
    full_deck_size = len(all_playing)
    cons_usage = game.view("consumeable_usage") or {}
    tarots_used = int(((cons_usage.get("totals") or {}).get("tarot")) or 0)
    deck_size = len(raw_deck)
    joker_slots = int((bv.get("jokers") or {}).get("limit", 5))
    joker_cards = (bv.get("jokers") or {}).get("cards") or []
    joker_count = len(joker_cards)

    # Owned jokers: NEVER leak hidden jokers; mark debuffed jokers disabled.
    for jc in joker_cards:
        if _is_hidden(jc):
            continue
        val = jc.setdefault("value", {})
        if _is_debuffed(jc):
            val["effect"] = "All abilities are disabled"
            continue
        rj = raw_jokers_by_id.get(int(jc.get("id", -1)))
        if not rj:
            continue
        eff = _format_joker_effect(
            rj, current_round, game_state, deck_size, full_deck_size,
            enhanced_count, tarots_used, steel_count, stone_count,
            joker_count, joker_slots,
        )
        if eff is not None:
            val["effect"] = eff

    # Face-up hand cards: Hiker perma_bonus only (NEVER touch hidden/face-down cards!)
    raw_hand_by_id = {int(c["sort_id"]): c for c in raw_hand}
    for hc in (bv.get("hand") or {}).get("cards") or []:
        if _is_hidden(hc):
            continue
        eff = _format_playing_card_effect(hc, raw_hand_by_id.get(int(hc.get("id", -1))))
        if eff is not None:
            hc.setdefault("value", {})["effect"] = eff

    # Between-round unordered deck multiset support (SHOP / BLIND_SELECT with empty hand)
    if bv.get("state") in ("SHOP", "BLIND_SELECT") and not ((bv.get("hand") or {}).get("cards") or []):
        raw_deck_by_id = {int(c["sort_id"]): c for c in raw_deck}
        for dc in (bv.get("cards") or {}).get("cards") or []:
            eff = _format_playing_card_effect(dc, raw_deck_by_id.get(int(dc.get("id", -1))))
            if eff is not None:
                dc.setdefault("value", {})["effect"] = eff

    # Shop / Pack joker preview tooltips for visible unpurchased cards
    # (match live BalatroBot: static base text isn't required by counters adapter,
    # except clean debuff handling and existing card name).
    return bv


def _rearrange_via_swaps(game: Game, area: str, perm: list[int]) -> None:
    cur_len = len(game.view("jokers") if area == "jokers" else game.view("hand"))
    if len(perm) != cur_len or sorted(perm) != list(range(cur_len)):
        raise RpcError(
            ERR_BAD_REQUEST,
            "BAD_REQUEST",
            f"Invalid permutation for {area}: expected permutation of 0..{cur_len - 1}, got {perm}",
        )
    cur = list(range(cur_len))
    swap_cls = SwapJokersLeft if area == "jokers" else SwapHandLeft
    for target_pos, orig_idx in enumerate(perm):
        pos = cur.index(orig_idx)
        while pos > target_pos:
            game.step(swap_cls(pos))
            cur[pos - 1], cur[pos] = cur[pos], cur[pos - 1]
            pos -= 1


class JackdawSession:
    def __init__(self, default_unlock_profile: str = "initially_unlocked", debug: bool = False) -> None:
        self.lock = threading.Lock()
        self.game: Game | None = None
        self.default_unlock_profile = default_unlock_profile
        self.debug = debug

    def _require_game(self, allowed: tuple[GamePhase, ...] | None = None, method: str = "") -> Game:
        if self.game is None:
            raise RpcError(ERR_INVALID_STATE, "INVALID_STATE", f"Method '{method}' requires an active run (currently MENU)")
        if allowed is not None and self.game.phase not in allowed:
            names = ", ".join(PHASE_TO_STATE[p] for p in allowed)
            raise RpcError(ERR_INVALID_STATE, "INVALID_STATE", f"Method '{method}' requires one of these states: {names}")
        return self.game

    def _state(self) -> dict[str, Any]:
        if self.game is None:
            return _menu_view()
        return enrich_public_tooltips(self.game.bot_view(), self.game)

    def _apply_unlock_profile(self, game: Game, profile: str) -> None:
        if profile == "full_collection":
            return
        if profile == "initially_unlocked":
            sets = game.view("sets")
            sets["banned_keys"] = list(INITIALLY_UNLOCKED_BANNED)
            game.replace_view("sets", sets)
            return
        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", f"Unknown unlock_profile: {profile}")

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            if method == "health":
                return {"status": "ok"}
            if method == "gamestate":
                return self._state()
            if method == "menu":
                self.game = None
                return _menu_view()
            if method == "start":
                if self.game is not None:
                    raise RpcError(ERR_INVALID_STATE, "INVALID_STATE", "Method 'start' requires state: MENU")
                deck_key = str(params.get("deck", "RED")).upper()
                stake_key = str(params.get("stake", "WHITE")).upper()
                if deck_key not in DECK_MAP:
                    raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", f"Unknown deck: {deck_key}")
                if stake_key not in STAKE_MAP:
                    raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", f"Unknown stake: {stake_key}")
                seed = str(params["seed"]) if params.get("seed") else random_seed()
                profile = str(params.get("unlock_profile") or self.default_unlock_profile)
                g = Game.new(DECK_MAP[deck_key], STAKE_MAP[stake_key], seed, None)
                self._apply_unlock_profile(g, profile)
                self.game = g
                return self._state()

            try:
                if method == "select":
                    g = self._require_game((GamePhase.BLIND_SELECT,), method)
                    g.step(SelectBlind())
                    return self._state()
                if method == "skip":
                    g = self._require_game((GamePhase.BLIND_SELECT,), method)
                    g.step(SkipBlind())
                    return self._state()
                if method == "play":
                    g = self._require_game((GamePhase.SELECTING_HAND,), method)
                    cards = params.get("cards")
                    if not isinstance(cards, list) or not (1 <= len(cards) <= 5):
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "play requires 1-5 card indices")
                    g.step(PlayHand(tuple(int(i) for i in cards)))
                    return self._state()
                if method == "discard":
                    g = self._require_game((GamePhase.SELECTING_HAND,), method)
                    cards = params.get("cards")
                    if not isinstance(cards, list) or not (1 <= len(cards) <= 5):
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "discard requires 1-5 card indices")
                    g.step(Discard(tuple(int(i) for i in cards)))
                    return self._state()
                if method == "cash_out":
                    g = self._require_game((GamePhase.ROUND_EVAL,), method)
                    g.step(CashOut())
                    return self._state()
                if method == "next_round":
                    g = self._require_game((GamePhase.SHOP,), method)
                    g.step(NextRound())
                    return self._state()
                if method == "reroll":
                    g = self._require_game((GamePhase.SHOP,), method)
                    g.step(Reroll())
                    return self._state()
                if method == "buy":
                    g = self._require_game((GamePhase.SHOP,), method)
                    provided = [k for k in ("card", "voucher", "pack") if k in params and params[k] is not None]
                    if len(provided) != 1:
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "buy requires exactly one of: card, voucher, pack")
                    use_now = bool(params.get("use", False))
                    if use_now and provided[0] != "card":
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "'use' can only be provided with 'card'")
                    idx = int(params[provided[0]])
                    if provided[0] == "card":
                        if use_now:
                            g.step(BuyAndUse(idx))
                        else:
                            g.step(BuyCard(idx))
                    elif provided[0] == "voucher":
                        g.step(RedeemVoucher(idx))
                    else:
                        g.step(OpenBooster(idx))
                    return self._state()
                if method == "sell":
                    g = self._require_game(
                        (GamePhase.SHOP, GamePhase.SELECTING_HAND, GamePhase.PACK_OPENING),
                        method,
                    )
                    has_j = "joker" in params and params["joker"] is not None
                    has_c = "consumable" in params and params["consumable"] is not None
                    if has_j == has_c:
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "sell requires exactly one of: joker, consumable")
                    if has_j:
                        g.step(SellCard("jokers", int(params["joker"])))
                    else:
                        g.step(SellCard("consumables", int(params["consumable"])))
                    return self._state()
                if method == "use":
                    g = self._require_game((GamePhase.SHOP, GamePhase.SELECTING_HAND), method)
                    if "consumable" not in params or params["consumable"] is None:
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "use requires 'consumable'")
                    targets = params.get("cards")
                    target_tuple = tuple(int(i) for i in targets) if isinstance(targets, list) and len(targets) > 0 else None
                    g.step(UseConsumable(int(params["consumable"]), target_tuple))
                    return self._state()
                if method == "pack":
                    g = self._require_game((GamePhase.PACK_OPENING,), method)
                    skip = bool(params.get("skip", False))
                    has_card = "card" in params and params["card"] is not None
                    if skip == has_card:
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "pack requires exactly one of: card, skip")
                    if skip:
                        g.step(SkipPack())
                    else:
                        targets = params.get("targets")
                        target_tuple = tuple(int(i) for i in targets) if isinstance(targets, list) and len(targets) > 0 else None
                        g.step(PickPackCard(int(params["card"]), target_tuple))
                    return self._state()
                if method == "rearrange":
                    g = self._require_game(
                        (GamePhase.SHOP, GamePhase.SELECTING_HAND, GamePhase.PACK_OPENING),
                        method,
                    )
                    has_j = "jokers" in params and params["jokers"] is not None
                    has_h = "hand" in params and params["hand"] is not None
                    if has_j == has_h:
                        raise RpcError(ERR_BAD_REQUEST, "BAD_REQUEST", "rearrange requires exactly one of: jokers, hand")
                    if has_j:
                        _rearrange_via_swaps(g, "jokers", [int(i) for i in params["jokers"]])
                    else:
                        _rearrange_via_swaps(g, "hand", [int(i) for i in params["hand"]])
                    return self._state()
                if self.debug and method == "add":
                    g = self._require_game(None, method)
                    key = str(params["key"])
                    sort_id = g.debug_add(
                        key,
                        seal=params.get("seal"),
                        edition=params.get("edition"),
                        enhancement=params.get("enhancement"),
                        eternal=bool(params.get("eternal", False)),
                        perishable=params.get("perishable"),
                        rental=bool(params.get("rental", False)),
                    )
                    state = self._state()
                    state["_added_sort_id"] = sort_id
                    return state
                if self.debug and method == "set":
                    g = self._require_game(None, method)
                    if params.get("shop"):
                        g.debug_restock_shop()
                    if "boss" in params and params["boss"] is not None:
                        rr = g.view("round_resets")
                        rr["blind_choices"]["Boss"] = str(params["boss"])
                        g.replace_view("round_resets", rr)
                    num_kwargs = {
                        k: params[k] for k in ("money", "chips", "ante", "round", "hands", "discards")
                        if k in params and params[k] is not None
                    }
                    if num_kwargs:
                        g.debug_set(**num_kwargs)
                    return self._state()
            except IllegalActionError as exc:
                msg = str(exc)
                low = msg.lower()
                code = ERR_BAD_REQUEST if ("out of range" in low or "invalid" in low or "index" in low) else ERR_NOT_ALLOWED
                name = "BAD_REQUEST" if code == ERR_BAD_REQUEST else "NOT_ALLOWED"
                raise RpcError(code, name, msg) from exc
            except NotPortedError as exc:
                raise RpcError(ERR_INTERNAL, "INTERNAL_ERROR", f"Not ported in Jackdaw: {exc}") from exc

            raise RpcError(ERR_METHOD_NOT_FOUND, "METHOD_NOT_FOUND", f"Method not found: {method}")


class ExclusiveHTTPServer(HTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def make_handler(session: JackdawSession) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self) -> None:
            super().setup()
            try:
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
            data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self) -> None:  # noqa: N802
            try:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                req = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                self._send_json({
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                }, 400)
                return

            req_id = req.get("id")
            method = req.get("method")
            params = req.get("params")
            if not isinstance(method, str):
                self._send_json({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32600, "message": "Invalid Request: missing method"},
                })
                return
            if params is None:
                params = {}
            elif not isinstance(params, dict):
                self._send_json({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": ERR_INVALID_PARAMS, "message": "Invalid params: expected object"},
                })
                return

            try:
                result = session.dispatch(method, params)
                self._send_json({"jsonrpc": "2.0", "id": req_id, "result": result})
            except RpcError as exc:
                self._send_json({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": exc.code, "message": exc.message, "data": {"name": exc.name}},
                })
            except Exception as exc:
                tb = traceback.format_exc()
                sys.stderr.write(f"jackdaw-rpc-server error in {method}: {tb}\n")
                sys.stderr.flush()
                self._send_json({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": ERR_INTERNAL, "message": str(exc)},
                })

    return Handler


def main() -> int:
    parser = argparse.ArgumentParser(description="BalatroBot v1.5.2-advisor.1 compatible Jackdaw RPC server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=12399)
    parser.add_argument(
        "--unlock-profile",
        choices=("initially_unlocked", "full_collection"),
        default="initially_unlocked",
    )
    parser.add_argument("--debug", action="store_true", help="Enable add/set debug endpoints for test fixtures only")
    args = parser.parse_args()

    session = JackdawSession(default_unlock_profile=args.unlock_profile, debug=args.debug)
    server = ExclusiveHTTPServer((args.host, args.port), make_handler(session))

    def _shutdown(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    bound_host, bound_port = server.server_address[:2]
    print(
        f"jackdaw-rpc-server: listening on http://{bound_host}:{bound_port} "
        f"(unlock_profile={args.unlock_profile}, debug={args.debug})",
        flush=True,
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
