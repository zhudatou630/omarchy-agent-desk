-- Omarchy Agent Desk: Hyprland special:agent drawer and silent window rules.
-- Loaded from ~/.config/hypr/hyprland.lua.

-- Keep the dedicated Agent Chrome pinned silently in special:agent so agents
-- never steal focus or interrupt the foreground workspace.
o.window("^omarchy-agent-chrome$", {
  workspace = "special:agent silent",
  no_initial_focus = true,
  suppress_event = "activate activatefocus maximize",
  render_unfocused = true,
  tile = true,
})

-- Native desktop apps launched by Agent Desk carry +agent-desk so grim -T can
-- capture their frames while hidden and window activation never steals focus.
o.window({ tag = "agent-desk" }, {
  workspace = "special:agent silent",
  no_initial_focus = true,
  suppress_event = "activate activatefocus maximize",
  render_unfocused = true,
})

-- Secondary dialogs/windows spawned later by an app inside an agent-desk-app-*.scope
-- miss hl.exec_cmd's one-shot exec token; tag and pin them into special:agent on the
-- exact window.open compositor tick so they never flash on the active workspace.
local function is_agent_desk_scope(pid)
  local file = pid and pid > 0 and io.open("/proc/" .. tostring(pid) .. "/cgroup", "r")
  if not file then
    return false
  end
  local cg = file:read("*a") or ""
  file:close()
  return cg:find("agent%-desk%-app%-%x+%-%w+%.scope") ~= nil
end

hl.on("window.open", function(window)
  if not (window and window.address) then
    return
  end
  if window.class == "omarchy-agent-chrome" or o.has_tag(window, "agent-desk") then
    return
  end
  if not is_agent_desk_scope(window.pid) then
    return
  end
  local target = "address:" .. window.address
  hl.dispatch(hl.dsp.window.tag({ tag = "+agent-desk", window = target }))
  if not (window.workspace and window.workspace.name == "special:agent") then
    hl.dispatch(hl.dsp.window.move({ workspace = "special:agent", follow = false, window = target }))
  end
end)

-- Toggle the Agent Desk overlay anytime to inspect, solve 2FA/CAPTCHA, or take over.
o.bind("SUPER + ALT + A", "Toggle Agent Desk", hl.dsp.workspace.toggle_special("agent"))
