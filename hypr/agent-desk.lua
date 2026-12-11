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

-- Toggle the Agent Desk overlay anytime to inspect, solve 2FA/CAPTCHA, or take over.
o.bind("SUPER + ALT + A", "Toggle Agent Desk", hl.dsp.workspace.toggle_special("agent"))
