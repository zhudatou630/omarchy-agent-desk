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

-- Toggle the Agent Desk overlay anytime to inspect, solve 2FA/CAPTCHA, or take over.
o.bind("SUPER + ALT + A", "Toggle Agent Desk", hl.dsp.workspace.toggle_special("agent"))
