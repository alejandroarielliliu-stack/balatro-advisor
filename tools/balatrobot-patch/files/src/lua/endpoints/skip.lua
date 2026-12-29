-- src/lua/endpoints/skip.lua

-- ==========================================================================
-- Skip Endpoint Params
-- ==========================================================================

---@class Request.Endpoint.Skip.Params

-- ==========================================================================
-- Helpers
-- ==========================================================================

local function has_active_tag_or_boss_locks()
  if not G or not G.CONTROLLER or not G.CONTROLLER.locks then
    return false
  end
  if G.CONTROLLER.locks.boss_reroll or G.CONTROLLER.locks.use then
    return true
  end
  for k, v in pairs(G.CONTROLLER.locks) do
    if type(k) == "number" and v then
      return true
    end
  end
  return false
end

local function opened_booster_needs_hand()
  local center = SMODS
    and SMODS.OPENED_BOOSTER
    and SMODS.OPENED_BOOSTER.config
    and SMODS.OPENED_BOOSTER.config.center
  if center then
    if center.draw_hand == true then
      return true
    end
    local key = center.key or ""
    if key ~= "" then
      return key:find("^p_arcana") ~= nil or key:find("^p_spectral") ~= nil
    end
  end
  return false
end

local function is_booster_ready()
  if not (G.pack_cards and not G.pack_cards.REMOVED and G.pack_cards.cards and G.pack_cards.cards[1]) then
    return false
  end
  if not (G.STATE_COMPLETE and G.STATE == G.STATES.SMODS_BOOSTER_OPENED) then
    return false
  end
  if opened_booster_needs_hand() then
    local hand_limit = G.hand and G.hand.config and G.hand.config.card_limit or 8
    local deck_size = G.deck and G.deck.config and G.deck.config.card_count or 52
    local expected_hand_size = math.min(deck_size, hand_limit)
    local hand_ready = G.hand
      and not G.hand.REMOVED
      and G.hand.cards
      and #G.hand.cards >= expected_hand_size
      and G.hand.T
      and G.hand.T.x
    local cards_positioned = hand_ready and G.hand.cards[1] and G.hand.cards[1].T and G.hand.cards[1].T.x
    return hand_ready and cards_positioned
  end
  return true
end

-- ==========================================================================
-- Skip Endpoint
-- ==========================================================================

---@type Endpoint
return {

  name = "skip",

  description = "Skip the current blind (Small or Big only, not Boss)",

  schema = {},

  requires_state = { G.STATES.BLIND_SELECT },

  ---@param _ Request.Endpoint.Skip.Params
  ---@param send_response fun(response: Response.Endpoint)
  execute = function(_, send_response)
    sendDebugMessage("Init skip()", "BB.ENDPOINTS")

    -- Get the current blind on deck (similar to select endpoint)
    local current_blind = G.GAME.blind_on_deck
    assert(current_blind ~= nil, "skip() called with no blind on deck")
    local current_blind_key = string.lower(current_blind)
    local blind = BB_GAMESTATE.get_blinds_info()[current_blind_key]
    assert(blind ~= nil, "skip() blind not found: " .. current_blind)

    if blind.type == "BOSS" then
      sendDebugMessage("skip() cannot skip Boss blind: " .. current_blind, "BB.ENDPOINTS")
      send_response({
        message = "Cannot skip Boss blind",
        name = BB_ERROR_NAMES.NOT_ALLOWED,
      })
      return
    end

    -- Get the skip button from the tag element
    local blind_pane = G.blind_select_opts[current_blind_key]
    assert(blind_pane ~= nil, "skip() blind pane not found: " .. current_blind)
    local tag_element = blind_pane:get_UIE_by_ID("tag_" .. current_blind)
    assert(tag_element ~= nil, "skip() tag element not found: " .. current_blind)
    local skip_button = tag_element.children[2]
    assert(skip_button ~= nil, "skip() skip button not found: " .. current_blind)

    -- Execute blind skip
    G.FUNCS.skip_blind(skip_button)

    -- Sentinel runs strictly after G.FUNCS.skip_blind's tag-dispatch event has queued any
    -- immediate / new_blind_choice tag locks (Buffoon, Boss, Top-up, Economy, Charm, etc.).
    local skip_dispatch_done = false
    G.E_MANAGER:add_event(Event({
      trigger = "immediate",
      blocking = true,
      func = function()
        skip_dispatch_done = true
        return true
      end,
    }))

    -- Wait for both skip dispatch AND any triggered tag / boss-reroll / booster effects to settle.
    local settled_frames = 0
    G.E_MANAGER:add_event(Event({
      trigger = "condition",
      blocking = false,
      func = function()
        if not skip_dispatch_done then
          settled_frames = 0
          return false
        end

        local no_stop_use = not (G.GAME and G.GAME.STOP_USE and G.GAME.STOP_USE > 0)
        if has_active_tag_or_boss_locks() or not no_stop_use then
          settled_frames = 0
          return false
        end

        local ready = false
        if G.STATE == G.STATES.SMODS_BOOSTER_OPENED then
          ready = is_booster_ready()
        elseif G.STATE == G.STATES.BLIND_SELECT and G.STATE_COMPLETE then
          local blinds = BB_GAMESTATE.get_blinds_info()
          ready = (
            G.GAME.blind_on_deck ~= nil
            and G.blind_select_opts ~= nil
            and blinds[current_blind_key] ~= nil
            and blinds[current_blind_key].status == "SKIPPED"
          )
        end

        if ready then
          settled_frames = settled_frames + 1
          if settled_frames >= 2 then
            sendDebugMessage("Return skip()", "BB.ENDPOINTS")
            send_response(BB_GAMESTATE.get_gamestate())
            return true
          end
          return false
        end

        settled_frames = 0
        return false
      end,
    }))
  end,
}
