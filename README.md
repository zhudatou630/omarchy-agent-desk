# omarchy-agent-desk

OS-level Agent Workspace browser & Wayland desktop daemon, CLI, and Streamable HTTP MCP for **Omarchy (Arch Linux + Hyprland)**.

## Architecture

- **Layer 1 · Omarchy / Hyprland Isolation**: Pins a dedicated Wayland Chrome (`class=omarchy-agent-chrome`) and agent-launched native desktop apps (`tag=agent-desk`) silently into `special:agent` (`silent` + `no_initial_focus` + `render_unfocused`). Press `Super + Alt + A` anytime to toggle the overlay drawer for live inspection, 2FA/CAPTCHA, or human takeover without interrupting sessions.
- **Layer 2 · Dual Browser + Native Wayland Desktop Runtime**:
  - `workspace` (default): Real headed Chrome with persistent profile (`~/.local/share/omarchy-agent-desk/chrome-profile`), anti-background-throttling flags, and real logins.
  - `ephemeral`: On-demand clean headless Chrome for `localhost` frontend debugging and console/network inspection, auto-reaped when idle.
  - `desktop` (Phase 2a + 2b): Native Wayland/Hyprland app launching in per-app `systemd --user` scopes, AT-SPI 2.0 `@uN` semantic UI trees with zero-focus background `click` & Unicode `fill`, `grim -T` zero-focus-theft per-window screenshots, compositor-atomic `send_key_state` keyboard/ASCII input (`--focus` `wtype` for non-AT-SPI Unicode), and `wl-paste`/`wl-copy` clipboard.
- **Layer 3 · Single Daemon (`deskd`)**: Zero-dependency Node 26 native TypeScript daemon speaking flatten-mode Raw CDP, managing per-Space tab isolation, per-Space queues, AXTree `@eN` snapshots, telemetry ring-buffers, and `desk run` multi-step JS batching.
- **Layer 4 · Dual Thin Clients**:
  - **`desk` CLI + shared `SKILL.md`**: Works uniformly across `agy` ACP, `pi-web`, Claude Code, Codex, and terminals via Unix Domain Socket (`$XDG_RUNTIME_DIR/agent-desk/deskd.sock`).
  - **Streamable HTTP MCP (`http://127.0.0.1:19888/mcp`)**: Built directly into `deskd` for `pi-web` (`exposure: "codemode"`), sharing the exact same Spaces, browser, and locks. Loopback-only and hardened against browser CSRF / DNS rebinding: requests need a loopback `Host`, no foreign `Origin`, and `Content-Type: application/json`.

## Quick Commands

```bash
desk status
desk -s demo open https://example.com
desk -s demo snap -i
desk -s demo read
desk -s demo shot
desk -s demo run <<'EOF'
await page.open("https://example.com");
return await page.read();
EOF
```

## Development

```bash
npm test
AGENT_DESK_LIVE=1 npm test
```

## Roadmap

- **Phase 1 (Done)**: Dual Chrome browser control, raw CDP, `@eN` AXTree snapshots, `desk run`, CLI & `/mcp`.
- **Phase 2a (Done)**: Wayland/Hyprland window lifecycle (`wN`), `grim -T` background window screenshots, targeted keyboard/text input, clipboard.
- **Phase 2b (Done)**: AT-SPI 2.0 semantic UI tree (`@uN` refs) & zero-focus-theft background `click` / Unicode `fill`.
- **Phase 3 (Optional / On-Demand)**:
  1. Window-relative coordinate click/scroll fallback (`desktop.clickAt`) for non-AT-SPI custom-drawn / XWayland surfaces.
  2. Browser direct file upload (`DOM.setFileInputFiles`) & per-Space download tracking.
  3. Omarchy Quickshell bar status indicator (active / `paused` takeover badge, click to toggle `special:agent`).
