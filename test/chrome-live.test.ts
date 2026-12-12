import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeskCore } from "../src/daemon/core.ts";
import { loadConfig } from "../src/shared/config.ts";
import { defaultDesktopExec } from "../src/hyprland/exec.ts";

describe("Live Hyprland special:agent Chrome hidden-window smoke test (opt-in via AGENT_DESK_LIVE=1)", () => {
  it(
    "performs zero-focus-theft trusted click, Unicode fill, isolated background-flip screenshot freshness, and navigation in hidden special:agent",
    {
      skip: !(
        process.env.HYPRLAND_INSTANCE_SIGNATURE && process.env.AGENT_DESK_LIVE === "1"
      ),
    },
    async (t) => {
      const server = http.createServer((req, res) => {
        if ((req.url || "").startsWith("/next")) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><head><title>Next Page</title></head>` +
              `<body style="margin:0;background:#10b981;color:#fff;font:48px sans-serif">` +
              `<h1 id="done">Arrived Next</h1></body></html>`,
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><title>Chrome Live Smoke</title></head>
<body style="margin:0;background:#111827;color:#fff;font:20px sans-serif;padding:24px">
  <div id="status">INIT</div>
  <input id="inp" aria-label="Message" type="text" />
  <button id="apply" onclick="document.getElementById('status').textContent='TRUSTED:' + event.isTrusted + ':' + document.getElementById('inp').value">Apply</button>
  <button id="flip" onclick="document.body.style.background='#ef4444'">Flip Red</button>
  <a id="go" href="/next">Go Next</a>
</body>
</html>`);
      });

      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const shotsDir = mkdtempSync(join(tmpdir(), "agent-desk-chrome-live-"));
      const space = `live-chrome-${process.pid}-${Date.now().toString(36)}`;
      const cfg = { ...loadConfig(), shotsDir };
      const core = new DeskCore(cfg);

      const getActiveWindowStable = async () => {
        const r = await defaultDesktopExec.runFile("hyprctl", ["activewindow", "-j"], {
          timeoutMs: 2000,
        });
        const parsed = JSON.parse(r.stdout || "{}") as { stableId?: string; address?: string };
        return parsed.stableId || parsed.address || "";
      };

      try {
        const focusBefore = await getActiveWindowStable();

        // 1. Open page in workspace Chrome (headed in hidden special:agent)
        const opened = (await core.invoke("page.open", {
          mode: "workspace",
          space,
          newTab: true,
          url: baseUrl,
        })) as { outcome: string; title: string; tabId: string };
        assert.equal(opened.outcome, "delivered");
        assert.equal(opened.title, "Chrome Live Smoke");

        // Verify precondition: Chrome is actually in special:agent and special:agent is hidden
        const st = (await core.invoke("status", {})) as {
          hyprland: { windowOpen: boolean; workspace?: string; specialVisible: boolean };
        };
        if (st.hyprland.specialVisible) {
          t.skip("special:agent is currently visible; cannot assert hidden-window behavior");
          return;
        }
        assert.equal(st.hyprland.windowOpen, true, "workspace Chrome window must be open");
        assert.equal(st.hyprland.workspace, cfg.hyprWorkspace, "workspace Chrome must live in special:agent");

        // 2. Snapshot, Unicode fill, and trusted click
        const snap = (await core.invoke("page.snapshot", {
          mode: "workspace",
          space,
          interactiveOnly: true,
        })) as { refs: Array<{ ref: string; role: string; name: string }> };

        const inputRef = snap.refs.find((r) => r.role === "textbox")?.ref;
        const applyRef = snap.refs.find((r) => r.role === "button" && r.name.includes("Apply"))?.ref;
        const flipRef = snap.refs.find((r) => r.role === "button" && r.name.includes("Flip Red"))?.ref;
        const linkRef = snap.refs.find((r) => r.role === "link" && r.name.includes("Go Next"))?.ref;
        assert.ok(inputRef && applyRef && flipRef && linkRef, "Expected textbox, buttons, and link refs");

        const filled = (await core.invoke("page.fill", {
          mode: "workspace",
          space,
          ref: inputRef,
          text: "你好 Chrome 🚀",
        })) as { outcome: string };
        assert.equal(filled.outcome, "delivered");

        const clicked = (await core.invoke("page.click", {
          mode: "workspace",
          space,
          ref: applyRef,
        })) as { outcome: string };
        assert.equal(clicked.outcome, "delivered");

        const statusText = (await core.invoke("page.eval", {
          mode: "workspace",
          space,
          expression: "document.getElementById('status').textContent",
        })) as { outcome: string; data: string };
        assert.equal(statusText.outcome, "delivered");
        assert.equal(statusText.data, "TRUSTED:true:你好 Chrome 🚀");

        // 3. Isolated background-flip screenshot freshness check (no text/input changes between shot1 & shot2)
        const shot1 = (await core.invoke("page.screenshot", {
          mode: "workspace",
          space,
          outPath: join(shotsDir, "before-flip.png"),
        })) as { outcome: string; path: string };
        assert.equal(shot1.outcome, "delivered");
        const png1 = readFileSync(shot1.path);
        assert.ok(png1.length > 100);

        const flipped = (await core.invoke("page.click", {
          mode: "workspace",
          space,
          ref: flipRef,
        })) as { outcome: string };
        assert.equal(flipped.outcome, "delivered");

        const shot2 = (await core.invoke("page.screenshot", {
          mode: "workspace",
          space,
          outPath: join(shotsDir, "after-flip.png"),
        })) as { outcome: string; path: string };
        assert.equal(shot2.outcome, "delivered");
        const png2 = readFileSync(shot2.path);
        assert.ok(!png1.equals(png2), "Screenshot must update after isolated background color mutation");

        // 4. Click link -> navigation + wait for URL/text
        const clickLink = (await core.invoke("page.click", {
          mode: "workspace",
          space,
          ref: linkRef,
        })) as { outcome: string };
        assert.equal(clickLink.outcome, "delivered");

        const waited = (await core.invoke("page.wait", {
          mode: "workspace",
          space,
          urlContains: "/next",
          text: "Arrived Next",
          timeoutMs: 5000,
        })) as { outcome: string; title: string; url: string };
        assert.equal(waited.outcome, "delivered");
        assert.equal(waited.title, "Next Page");
        assert.match(waited.url, /\/next$/);

        // 5. Verify OS focus never moved away from user's window
        const focusAfter = await getActiveWindowStable();
        assert.equal(focusAfter, focusBefore, "Hidden special:agent Chrome actions must not steal OS focus");

        // 6. Clean up test Space cleanly and confirm workspace Chrome remains responsive
        await core.invoke("space.close", { mode: "workspace", space });
        const postTabs = (await core.invoke("tab.list", {
          mode: "workspace",
          space,
          all: true,
        })) as { tabs: unknown[] };
        assert.ok(postTabs.tabs.length >= 1, "Workspace Chrome should remain alive with at least 1 tab");
      } finally {
        await core.invoke("space.close", { mode: "workspace", space }).catch(() => {});
        await core.shutdown();
        await new Promise<void>((r) => server.close(() => r()));
        rmSync(shotsDir, { recursive: true, force: true });
      }
    },
  );
});
