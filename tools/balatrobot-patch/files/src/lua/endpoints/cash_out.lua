-- src/lua/endpoints/cash_out.lua

-- ==========================================================================
-- CashOut Endpoint Params
-- ==========================================================================

---@class Request.Endpoint.CashOut.Params

-- ==========================================================================
-- CashOut Endpoint
-- ==========================================================================

---@type Endpoint
return {

  name = "cash_out",

  description = "Cash out and collect round rewards",

  schema = {},

  requires_state = { G.STATES.ROUND_EVAL },

  ---@param _ Request.Endpoint.CashOut.Params
  ---@param send_response fun(response: Response.Endpoint)
  execute = function(_, send_response)
    sendDebugMessage("Init cash_out()", "BB.ENDPOINTS")

    local find_cash_out_button = function()
      if not G.round_eval or not G.STATE_COMPLETE or G.CONTROLLER.locked then
        return nil
      end
      if G.round_eval:get_UIE_by_ID("dollar_blind1") == nil then
        return nil
      end
      for _, b in ipairs(G.I.UIBOX) do
        if b.config and b.config.major == G.round_eval then
          local btn = b:get_UIE_by_ID("cash_out_button")
          if btn then
            return btn
          end
        end
      end
      return nil
    end

    local num_items = function(area)
      local count = 0
      if area and area.cards then
        for _, v in ipairs(area.cards) do
          if v.children.buy_button and v.children.buy_button.definition then
            count = count + 1
          end
        end
      end
      return count
    end

    local cashed_out = false
    local initial_button = find_cash_out_button()
    if initial_button then
      cashed_out = true
      G.FUNCS.cash_out(initial_button.config and initial_button or { config = {} })
    end

    -- Wait for current G.round_eval cash_out_button (if still animating) and then SHOP state
    G.E_MANAGER:add_event(Event({
      trigger = "condition",
      blocking = false,
      blockable = false,
      func = function()
        if not cashed_out then
          if G.STATE == G.STATES.ROUND_EVAL then
            local btn = find_cash_out_button()
            if btn then
              cashed_out = true
              G.FUNCS.cash_out(btn.config and btn or { config = {} })
            end
          end
          return false
        end

        local done = false
        if G.STATE == G.STATES.SHOP and G.STATE_COMPLETE then
          done = num_items(G.shop_booster) > 0 or num_items(G.shop_jokers) > 0 or num_items(G.shop_vouchers) > 0
          if done then
            sendDebugMessage("Return cash_out() - reached SHOP state", "BB.ENDPOINTS")
            send_response(BB_GAMESTATE.get_gamestate())
            return done
          end
        end
        return done
      end,
    }))
  end,
}
