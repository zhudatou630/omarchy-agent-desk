# AGENTS.md — omarchy-agent-desk

Guidelines and architectural invariants for maintaining `omarchy-agent-desk`.

## Architecture Overview

Single persistent local daemon (`deskd`) with zero runtime npm dependencies (Node 24+/26 native TypeScript stripping, native `WebSocket`, `node:http`, `node:net`, `node:vm`).

```
CLI (`src/cli/desk.ts`)  ── Unix Socket ($XDG_RUNTIME_DIR/agent-desk/deskd.sock, 0600) ──┐
                                                                                          ├─▶ `DeskCore` (`src/daemon/core.ts`)
MCP (`src/mcp/http.ts`)  ── Streamable HTTP (http://127.0.0.1:19888/mcp) ────────────────┘        │
                                                                                                   ├─▶ `BrowserLifecycle` (`src/daemon/lifecycle.ts`)
                                                                                                   ├─▶ `SpaceManager` (`src/daemon/spaces.ts`)
                                                                                                   ├─▶ `SpaceQueue` (`src/daemon/queue.ts`)
                                                                                                   └─▶ `src/browser/*` + `src/hyprland/*`
```

- **Two browser modes in one daemon**:
  - `workspace` (default): Real headed Chrome (`class=omarchy-agent-chrome`, CDP `127.0.0.1:19222`, persistent profile `~/.local/share/omarchy-agent-desk/chrome-profile`) pinned silently into Hyprland `special:agent`.
  - `ephemeral`: On-demand clean headless Chrome (CDP `127.0.0.1:19223`, temporary profile, auto-reaped after idle).
- **Single source of truth**: Every capability lives in `DeskCore.invoke(method, params)`. Both the CLI (`src/cli/desk.ts`), `desk run` script API (`src/browser/runner.ts`), and Streamable HTTP MCP (`src/mcp/http.ts`) are thin wrappers over `DeskCore`.

## Hard-Won Wayland / Hyprland Invariants (Do Not Break!)

1. **Hyprland `render_unfocused = true` (`hypr/agent-desk.lua`)**:
   - Required so Chrome continues receiving Wayland frame callbacks while `special:agent` is hidden. Removing it causes `Page.captureScreenshot` to hang after DOM mutations.
2. **CDP `Emulation.setFocusEmulationEnabled({ enabled: true })` (`src/browser/cdp.ts`)**:
   - Required on attach so Chromium dispatches `Input.dispatchMouseEvent` / `Input.insertText` into hidden/unfocused Wayland windows without stealing OS focus.
3. **`Target.activateTarget` before input/screenshot (`src/browser/actions.ts`)**:
   - Switches tabs *inside* the hidden Chrome window so background-tab clicks and screenshots work reliably; `suppress_event = "activate activatefocus maximize"` in `hypr/agent-desk.lua` prevents OS focus theft.
4. **Never kill the last tab of `workspace` Chrome (`src/daemon/core.ts`)**:
   - `space.close` and `tab.close` create an `about:blank` placeholder tab before closing the final tab in `workspace` mode so the persistent Chrome process stays alive.
5. **Hyprland 0.57+ Lua syntax**:
   - Omarchy uses Hyprland's Lua config (`o.window`, `o.bind`, `hyprctl eval 'hl.exec_cmd(...)'`), not legacy `.conf` `windowrulev2` / `hyprctl dispatch exec "[...]"`. Always validate edits with `hyprctl reload && hyprctl configerrors`.
6. **Node native TS compatibility**:
   - Keep `erasableSyntaxOnly` + `verbatimModuleSyntax` clean (`import type`, no `enum`, no constructor parameter properties) so `node src/...ts` runs directly without a build step.
7. **`systemd-run --user --scope` cgroup tracking + `stableId` keying (`src/hyprland/windows.ts`)**:
   - Launch desktop apps via `hl.exec_cmd("systemd-run --user --scope --unit=agent-desk-app-<spaceHex>-<id> -- node launch-helper.ts <spec.json>", { workspace = "special:agent silent", no_initial_focus = true, tag = "+agent-desk" })` so launched apps survive `agent-desk.service` restarts, double-forked children stay owned via `/proc/<pid>/cgroup`, and `systemctl --user stop <unit>` cleans up without PID-reuse races. Key `wN` on `stableId` (never heap-pointer `address` alone).
8. **`prlimit --core=0 -- grim -T <stableId>` + retry (`src/hyprland/capture.ts`)**:
   - `grim 1.5.0` dereferences NULL `capture->output->name` if `ext_image_copy_capture_frame` fails before a freshly mapped window commits its first Wayland buffer. Always check monitor DPMS first, run under `prlimit --core=0`, and retry briefly on window targets.
9. **Compositor-atomic `hl.timer` key-up + IME isolation + `wl-copy` stdio (`src/hyprland/input.ts`, `clipboard.ts`)**:
   - Schedule `send_key_state` key-up via `hl.timer` inside the same `hyprctl eval` as key-down (Hyprland #14099) so keys never stick on timeout/crash. Default launched apps to `GTK_IM_MODULE=simple QT_IM_MODULE=none XMODIFIERS=@im=none` so `fcitx5` Pinyin does not hijack background ASCII typing. Spawn `wl-copy` with `stdio: ["pipe", "ignore", "ignore"]` so its forked background paste server never wedges Node pipes.

10. **Compositor `hl.on("window.open")` secondary-dialog containment + AT-SPI isolation (`hypr/agent-desk.lua`, `src/hyprland/atspi.ts`)**:
    - `hl.on("window.open", ...)` checks `/proc/<pid>/cgroup` for `agent-desk-app-*.scope` so secondary child dialogs are tagged `+agent-desk` and moved silently into `special:agent` on the exact open tick without flashing on the active workspace.
    - `atspi-helper.py` lazily enables `org.a11y.Status.IsEnabled` only when a target app is missing from the AT-SPI bus, and filters `Atspi.get_desktop(0)` by `get_process_id()` before querying app nodes (immune to frozen unrelated apps). `DesktopWindowManager` (`src/hyprland/windows.ts`) maintains daemon-wide monotonic `@uN` refs and blocks AT-SPI reads and writes against `omarchy-agent-chrome` (`PROTECTED_BROWSER_WINDOW`) and `polkit`/`hyprlock` (`PROTECTED_WINDOW`).

## Security & Ownership Invariants

- **Loopback HTTP is an attack surface** (any web page, incl. the agent's own Chrome, can POST to 127.0.0.1): `checkLocalRequest` in `src/daemon/server.ts` must keep rejecting non-loopback `Host`, foreign `Origin`, and non-`application/json` POSTs. Do not add unauthenticated HTTP endpoints (the old `/rpc` was removed); the CLI uses the 0600 Unix socket.
- **`desk run` executes in a worker thread** (`src/browser/script-worker.ts`) so timeouts can `terminate()` it; `node:vm` is only for clean globals, not a security boundary.
- **Tab ownership**: targets the daemon did not create belong to `UNOWNED_SPACE` ("human", reserved; clients cannot use it as a Space). Spaces only claim untouched `about:blank` tabs from that pool, and pick/claim/create runs under the per-mode ownership lock in `DeskCore.ensureTab`. Popups inherit their opener's Space.
- **Pause**: any queue task that changes page/tab state or activates a tab (input, navigation, eval, screenshot, tab/space close) must use `{ respectPause: true }`.
- **Single instance**: `startDaemon` binds the HTTP port first (acts as a lock) and refuses to unlink a live Unix socket.

## Adding a New Capability (Checklist)

1. Implement the browser/desktop primitive in `src/browser/` or `src/hyprland/`.
2. Expose a canonical RPC method in `DeskCore.invoke()` (`src/daemon/core.ts`).
3. Wire thin wrappers in:
   - `src/cli/desk.ts` (CLI command + `--help`)
   - `src/browser/script-api.ts` (`SCRIPT_API_METHODS` + `ScriptDeskApi`) + `script.run` in `src/daemon/core.ts` (if useful in `desk run`)
   - `src/mcp/http.ts` (`MCP_TOOLS` + `TOOL_TO_RPC`)
4. Update `skill/SKILL.md` only if agents need to know about the new command/workflow.
5. Add/update tests in `test/*.test.ts`.

## System Integration Map

- Binary symlink: `~/.local/bin/desk` -> `bin/desk`
- Desktop launcher symlink: `~/.local/share/applications/omarchy-agent-chrome.desktop` -> `desktop/omarchy-agent-chrome.desktop`
- Systemd user unit: `~/.config/systemd/user/agent-desk.service` -> `systemd/agent-desk.service`
- Hyprland config: `~/.config/hypr/hyprland.lua` loads `hypr/agent-desk.lua` (`Super + Alt + A` toggles `special:agent`)
- Shared Skill symlinks: `~/.agents/skills/agent-desk`, `~/.pi/agent/skills/agent-desk`, `~/.gemini/config/skills/agent-desk` -> `skill/`
- Pi MCP config: `~/.pi/agent/mcp.json` (`agent-desk`, `url: http://127.0.0.1:19888/mcp`, `exposure: "codemode"`)

## Dev & Verification Workflow

```bash
# Unit & MCP HTTP tests
npm test

# Strict type check (requires typescript and @types/node)
npx --no-install tsc -p tsconfig.json --noEmit

# Apply daemon changes
systemctl --user restart agent-desk.service
desk status
pi mcp list

# Apply Hyprland Lua changes
hyprctl reload && hyprctl configerrors
# If window rules changed, restart workspace Chrome so new rules attach:
desk stop-browser
```

## Roadmap

- **Phase 1 (Done)** — Browser Control: Dual Chrome (`workspace` persistent headed in `special:agent` + `ephemeral` headless), raw CDP, per-Space tab isolation, `@eN` AXTree snapshots, telemetry, `desk run` worker batching, CLI & `/mcp`.
- **Phase 2a (Done)** — Wayland / Hyprland Desktop Foundation: Silent `special:agent` app launch (`systemd-run --user --scope` cgroup tracking + `stableId` `wN` keying), `grim -T` zero-focus-theft per-window screenshots, targeted `send_key_state` keys/ASCII + `--focus` `wtype` Unicode, `wl-paste`/`wl-copy` clipboard across CLI, `desk run` (`desktop.*`), and `/mcp` (`desktop_*`).
- **Phase 2b (Done)** — AT-SPI 2.0 Semantic UI Tree & Actions (`src/hyprland/atspi.ts`, `src/hyprland/atspi-helper.py`): Window-to-AT-SPI bipartite frame matching, `desktop.snapshot` (`@uN` refs) & `desktop.read`, semantic `desktop.wait`, and zero-focus-theft background `desktop.click` (`Action`/`Selection`) & `desktop.fill` (`EditableText` / `Value` for unfocused Unicode/CJK input).
- **Phase 3 (On-Demand Enhancements — build as needed)**:
  1. **Coordinate Pointer Fallback (`desktop.clickAt`)**: Window-relative `(x, y)` click/scroll fallback paired with `grim -T` visual inspection for custom-drawn / XWayland / Canvas / QML surfaces that do not expose AT-SPI nodes (e.g. FTNN charts, embedded mini-apps).
  2. **Browser File Upload & Download Helpers (`page.upload` / downloads)**: Direct CDP `DOM.setFileInputFiles` on `@eN` file inputs (bypassing OS `xdg-desktop-portal` file chooser dialogs) plus per-Space download directory tracking.
  3. **Omarchy Shell Bar Indicator (Quickshell Plugin)**: Minimal bar status dot showing whether background agents are active in `special:agent` or waiting on `paused` human takeover (click to toggle `special:agent`).
