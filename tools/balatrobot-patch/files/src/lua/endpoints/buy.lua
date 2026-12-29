-- src/lua/endpoints/buy.lua

-- ==========================================================================
-- Buy Endpoint Params
-- ==========================================================================

---@class Request.Endpoint.Buy.Params
---@field card integer? 0-based index of card to buy
---@field voucher integer? 0-based index of voucher to buy
---@field pack integer? 0-based index of pack to buy
---@field use boolean? Buy and immediately use a shop consumable without needing a free consumable slot

-- ==========================================================================
-- Buy Endpoint
-- ==========================================================================

---@type Endpoint
return {

  name = "buy",

  description = "Buy a card from the shop (with optional immediate use for shop consumables)",

  schema = {
    card = {
      type = "integer",
      required = false,
      description = "0-based index of card to buy",
    },
    voucher = {
      type = "integer",
      required = false,
      description = "0-based index of voucher to buy",
    },
    pack = {
      type = "integer",
      required = false,
      description = "0-based index of pack to buy",
    },
    use = {
      type = "boolean",
      required = false,
      description = "Buy and immediately use a consumable card from the shop (no free consumable slot required)",
    },
  },

  requires_state = { G.STATES.SHOP },

  ---@param args Request.Endpoint.Buy.Params
  ---@param send_response fun(response: Response.Endpoint)
  execute = function(args, send_response)
    sendDebugMessage("Init buy()", "BB.ENDPOINTS")
    local gamestate = BB_GAMESTATE.get_gamestate()
    local area
    local pos
    local set = 0
    if args.card then
      area = gamestate.shop
      pos = args.card + 1
      set = set + 1
    end
    if args.voucher then
      area = gamestate.vouchers
      pos = args.voucher + 1
      set = set + 1
    end
    if args.pack then
      area = gamestate.packs
      pos = args.pack + 1
      set = set + 1
    end

    -- Validate that only one of card, voucher, or pack is provided
    if not area then
      send_response({
        message = "Invalid arguments. You must provide one of: card, voucher, pack",
        name = BB_ERROR_NAMES.BAD_REQUEST,
      })
      return
    end

    -- Validate that only one of card, voucher, or pack is provided
    if set > 1 then
      send_response({
        message = "Invalid arguments. Cannot provide more than one of: card, voucher, or pack",
        name = BB_ERROR_NAMES.BAD_REQUEST,
      })
      return
    end

    -- Validate 'use' flag is only paired with 'card'
    if args.use and not args.card then
      send_response({
        message = "Invalid arguments. 'use' can only be provided with 'card'",
        name = BB_ERROR_NAMES.BAD_REQUEST,
      })
      return
    end

    -- Validate that the area has cards
    if #area.cards == 0 then
      local msg
      if args.card then
        msg = "No jokers/consumables/cards in the shop. Reroll to restock the shop"
      elseif args.voucher then
        msg = "No vouchers to redeem. Defeat boss blind to restock"
      elseif args.pack then
        msg = "No packs to open"
      end
      send_response({
        message = msg,
        name = BB_ERROR_NAMES.BAD_REQUEST,
      })
      return
    end

    -- Validate card index is in range
    if not area.cards[pos] then
      local msg
      if args.card then
        msg = "Card index out of range. Index: " .. args.card .. ", Available cards: " .. area.count
      elseif args.voucher then
        msg = "Voucher index out of range. Index: " .. args.voucher .. ", Available: " .. area.count
      else
        msg = "Pack index out of range. Index: " .. args.pack .. ", Available: " .. area.count
      end
      send_response({
        message = msg,
        name = BB_ERROR_NAMES.BAD_REQUEST,
      })
      return
    end

    -- Get the card
    local card = area.cards[pos]
    local shop_card = args.card and G.shop_jokers and G.shop_jokers.cards and G.shop_jokers.cards[pos] or nil
    local item_name = card.name or (card.ability and card.ability.name) or card.label or "Unknown"

    -- Check if the card can be afforded (accounting for Credit Card joker via bankrupt_at)
    local available_money = G.GAME.dollars - G.GAME.bankrupt_at
    if card.cost.buy > 0 and card.cost.buy > available_money then
      send_response({
        message = "Card is not affordable. Cost: " .. card.cost.buy .. ", Available money: " .. available_money,
        name = BB_ERROR_NAMES.BAD_REQUEST,
      })
      return
    end

    local is_negative = shop_card and shop_card.edition and shop_card.edition.negative == true

    if args.use then
      -- Vanilla Buy & Use validation (mirrors G.FUNCS.can_buy_and_use + Card:check_use)
      if not (shop_card and shop_card.ability and shop_card.ability.consumeable) then
        send_response({
          message = "Only consumable cards can be bought and used immediately",
          name = BB_ERROR_NAMES.BAD_REQUEST,
        })
        return
      end
      if not shop_card:can_use_consumeable(false, true) then
        send_response({
          message = "Consumable '" .. item_name .. "' cannot be used immediately from shop",
          name = BB_ERROR_NAMES.NOT_ALLOWED,
        })
        return
      end
      if shop_card.check_use and shop_card:check_use() then
        send_response({
          message = "Cannot buy and use consumable '" .. item_name .. "': insufficient space",
          name = BB_ERROR_NAMES.NOT_ALLOWED,
        })
        return
      end
    else
      -- Ensure there is space in joker area (Negative jokers expand card_limit)
      if card.set == "JOKER" then
        if not is_negative and gamestate.jokers.count >= gamestate.jokers.limit then
          send_response({
            message = "Cannot purchase joker card, joker slots are full. Current: "
              .. gamestate.jokers.count
              .. ", Limit: "
              .. gamestate.jokers.limit,
            name = BB_ERROR_NAMES.BAD_REQUEST,
          })
          return
        end
      end

      -- Ensure there is space in consumable area (Negative consumables expand card_limit)
      if card.set == "PLANET" or card.set == "SPECTRAL" or card.set == "TAROT" then
        if not is_negative and gamestate.consumables.count >= gamestate.consumables.limit then
          send_response({
            message = "Cannot purchase consumable card, consumable slots are full. Current: "
              .. gamestate.consumables.count
              .. ", Limit: "
              .. gamestate.consumables.limit,
            name = BB_ERROR_NAMES.BAD_REQUEST,
          })
          return
        end
      end
    end

    local initial_shop_count = 0
    local initial_dest_count = 0
    local initial_money = gamestate.money
    local card_sort_id = shop_card and shop_card.sort_id or nil

    if args.card then
      initial_shop_count = gamestate.shop.count
      initial_dest_count = gamestate.jokers.count
        + gamestate.consumables.count
        + (G.deck and G.deck.config and G.deck.config.card_count or 0)
    elseif args.voucher then
      initial_shop_count = gamestate.vouchers.count
      initial_dest_count = 0
      for _ in pairs(gamestate.used_vouchers) do
        initial_dest_count = initial_dest_count + 1
      end
    end

    -- Get the buy button from the card
    local btn
    if args.card and args.use then
      -- Synthetic buy_and_use button mirrors UI_definitions.lua:845 without waiting on async UI creation
      btn = {
        config = {
          id = "buy_and_use",
          ref_table = shop_card,
        },
      }
    elseif args.card then
      local c = G.shop_jokers and G.shop_jokers.cards and G.shop_jokers.cards[pos]
      btn = (c and c.children and c.children.buy_button and c.children.buy_button.definition)
        or (c and { config = { ref_table = c } })
    elseif args.voucher then
      local c = G.shop_vouchers and G.shop_vouchers.cards and G.shop_vouchers.cards[pos]
      btn = (c and c.children and c.children.buy_button and c.children.buy_button.definition)
        or (c and { config = { ref_table = c } })
    elseif args.pack then
      local c = G.shop_booster and G.shop_booster.cards and G.shop_booster.cards[pos]
      btn = (c and c.children and c.children.buy_button and c.children.buy_button.definition)
        or (c and { config = { ref_table = c } })
    end
    if not btn then
      send_response({
        message = "No buy button found for card",
        name = BB_ERROR_NAMES.NOT_ALLOWED,
      })
      return
    end

    -- Log what we're buying
    local item_type = args.voucher and "Voucher" or args.pack and "Booster" or card.set or "item"
    local verb = args.use and "Buying and using" or "Buying"
    sendDebugMessage(string.format("%s %s '%s' for $%d", verb, item_type, item_name, card.cost.buy), "BB.ENDPOINTS")

    -- Use appropriate function: use_card for vouchers/packs, buy_from_shop for shop cards (incl. buy_and_use)
    if args.voucher or args.pack then
      G.FUNCS.use_card(btn)
    else
      G.FUNCS.buy_from_shop(btn)
    end

    -- Wait for buy completion with comprehensive verification
    G.E_MANAGER:add_event(Event({
      trigger = "condition",
      blocking = false,
      func = function()
        local done = false

        if args.card and args.use then
          local shop_count = (G.shop_jokers and G.shop_jokers.config and G.shop_jokers.config.card_count or 0)
          local card_gone = true
          if card_sort_id and G.shop_jokers and G.shop_jokers.cards then
            for _, c in ipairs(G.shop_jokers.cards) do
              if c.sort_id == card_sort_id then
                card_gone = false
                break
              end
            end
          end
          local shop_decreased = (shop_count == initial_shop_count - 1) and card_gone
          local state_restored = G.STATE == G.STATES.SHOP and G.STATE_COMPLETE == true
          local controller_unlocked = not G.CONTROLLER.locks.use and G.TAROT_INTERRUPT == nil
          local no_stop_use = not (G.GAME.STOP_USE and G.GAME.STOP_USE > 0)
          if shop_decreased and state_restored and controller_unlocked and no_stop_use then
            done = true
          end
        elseif args.card then
          local shop_count = (G.shop_jokers and G.shop_jokers.config and G.shop_jokers.config.card_count or 0)
          local dest_count = (G.jokers and G.jokers.config and G.jokers.config.card_count or 0)
            + (G.consumeables and G.consumeables.config and G.consumeables.config.card_count or 0)
            + (G.deck and G.deck.config and G.deck.config.card_count or 0)
          local shop_decreased = (shop_count == initial_shop_count - 1)
          local dest_increased = (dest_count == initial_dest_count + 1)
          local money_deducted = (G.GAME.dollars == initial_money - card.cost.buy)
          if shop_decreased and dest_increased and money_deducted and G.STATE == G.STATES.SHOP then
            done = true
          end
        elseif args.voucher then
          local shop_count = (G.shop_vouchers and G.shop_vouchers.config and G.shop_vouchers.config.card_count or 0)
          local dest_count = 0
          if G.GAME.used_vouchers then
            for _ in pairs(G.GAME.used_vouchers) do
              dest_count = dest_count + 1
            end
          end
          local shop_decreased = (shop_count == initial_shop_count - 1)
          local dest_increased = (dest_count == initial_dest_count + 1)
          local money_deducted = (G.GAME.dollars == initial_money - card.cost.buy)

          if shop_decreased and dest_increased and money_deducted and G.STATE == G.STATES.SHOP then
            done = true
          end
        elseif args.pack then
          local money_deducted = (G.GAME.dollars == initial_money - card.cost.buy)
          local pack_ready = (
            G.pack_cards
            and not G.pack_cards.REMOVED
            and G.pack_cards.cards[1]
            and G.STATE_COMPLETE
            and G.STATE == G.STATES.SMODS_BOOSTER_OPENED
          )
          if money_deducted and pack_ready then
            -- Only Arcana/Spectral booster packs deal G.hand (SMODS center.draw_hand == true);
            -- a Celestial Pack rolling Black Hole (ability.set == "Spectral") in slot 1 never
            -- deals a hand and would deadlock waiting on #G.hand.cards.
            local center = SMODS
              and SMODS.OPENED_BOOSTER
              and SMODS.OPENED_BOOSTER.config
              and SMODS.OPENED_BOOSTER.config.center
            local booster_key = (center and center.key) or (card and card.key) or ""
            local needs_hand = (center and center.draw_hand == true)
              or booster_key:find("^p_arcana") ~= nil
              or booster_key:find("^p_spectral") ~= nil

            if needs_hand then
              -- Wait for hand to be fully loaded and positioned (allow smaller remaining deck).
              local hand_limit = G.hand and G.hand.config and G.hand.config.card_limit or 8
              local deck_empty = G.deck and G.deck.cards and #G.deck.cards == 0
              local hand_ready = G.hand
                and not G.hand.REMOVED
                and G.hand.cards
                and (#G.hand.cards == hand_limit or (deck_empty and #G.hand.cards > 0))
                and G.hand.T
                and G.hand.T.x
              local cards_positioned = hand_ready and G.hand.cards[1] and G.hand.cards[1].T and G.hand.cards[1].T.x
              done = hand_ready and cards_positioned
            else
              done = true
            end
          end
        end

        if done then
          sendDebugMessage("Return buy()", "BB.ENDPOINTS")
          send_response(BB_GAMESTATE.get_gamestate())
          return true
        end

        return false
      end,
    }))
  end,
}
