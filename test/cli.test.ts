import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { parseCliCommand, parseDesktopCommand, parseGlobalFlags, sendUnixRpc } from "../src/cli/desk.ts";

async function startTempUnixServer(
  dir: string,
  name: string,
  handler: (socket: net.Socket, rawLine: string) => void,
): Promise<{ socketPath: string; close: () => Promise<void> }> {
  const socketPath = join(dir, `${name}.sock`);
  const server = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handler(socket, line);
      }
    });
  });

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(socketPath, () => res());
  });

  return {
    socketPath,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

describe("sendUnixRpc", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "agent-desk-cli-test-"));

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves a normal newline-terminated JSON response", async () => {
    const srv = await startTempUnixServer(tmpDir, "ok", (socket, line) => {
      const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
      socket.write(
        `${JSON.stringify({ id: req.id, ok: true, result: { echoed: req.method, params: req.params } })}\n`,
      );
    });
    try {
      const resp = await sendUnixRpc(srv.socketPath, "status", { space: "test" }, 5_000);
      assert.equal(resp.ok, true);
      assert.deepEqual(resp.result, { echoed: "status", params: { space: "test" } });
    } finally {
      await srv.close();
    }
  });

  it("resolves a complete JSON response sent via EOF without trailing newline", async () => {
    const srv = await startTempUnixServer(tmpDir, "eof-json", (socket, line) => {
      const req = JSON.parse(line) as { id: string };
      socket.end(JSON.stringify({ id: req.id, ok: true, result: { noNewline: true } }));
    });
    try {
      const resp = await sendUnixRpc(srv.socketPath, "status", {}, 5_000);
      assert.equal(resp.ok, true);
      assert.deepEqual(resp.result, { noNewline: true });
    } finally {
      await srv.close();
    }
  });

  it("rejects promptly when daemon destroys the socket before responding", async () => {
    const srv = await startTempUnixServer(tmpDir, "destroy", (socket) => {
      socket.destroy();
    });
    try {
      const t0 = Date.now();
      await assert.rejects(
        sendUnixRpc(srv.socketPath, "page.open", { url: "https://example.com" }, 300_000),
        /Connection to deskd closed before 'page\.open' responded/,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `expected fast reject (<2000ms), got ${elapsed}ms`);
    } finally {
      await srv.close();
    }
  });

  it("rejects promptly when daemon ends the socket cleanly without responding", async () => {
    const srv = await startTempUnixServer(tmpDir, "end-empty", (socket) => {
      socket.end();
    });
    try {
      const t0 = Date.now();
      await assert.rejects(
        sendUnixRpc(srv.socketPath, "page.snapshot", {}, 300_000),
        /Connection to deskd closed before 'page\.snapshot' responded/,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `expected fast reject (<2000ms), got ${elapsed}ms`);
    } finally {
      await srv.close();
    }
  });

  it("rejects promptly when daemon disconnects mid-JSON payload", async () => {
    const srv = await startTempUnixServer(tmpDir, "partial-json", (socket) => {
      socket.end('{"id":"1","ok":true,"res');
    });
    try {
      const t0 = Date.now();
      await assert.rejects(
        sendUnixRpc(srv.socketPath, "page.read", {}, 300_000),
        /Connection to deskd closed before 'page\.read' responded/,
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `expected fast reject (<2000ms), got ${elapsed}ms`);
    } finally {
      await srv.close();
    }
  });

  it("rejects malformed non-envelope JSON responses", async () => {
    const srv = await startTempUnixServer(tmpDir, "bad-envelope", (socket) => {
      socket.write("null\n");
    });
    try {
      await assert.rejects(
        sendUnixRpc(srv.socketPath, "status", {}, 5_000),
        /Invalid RPC response envelope/,
      );
    } finally {
      await srv.close();
    }
  });
});

describe("parseCliCommand", () => {
  it("parses viewport flags and dimensions regardless of flag order and rejects missing dimensions", async () => {
    const a = await parseCliCommand(["viewport", "--dpr", "2", "1280", "800"]);
    assert.equal(a.method, "page.viewport");
    assert.equal(a.params.width, 1280);
    assert.equal(a.params.height, 800);
    assert.equal(a.params.deviceScaleFactor, 2);
    assert.equal(a.params.mobile, false);

    const b = await parseCliCommand(["viewport", "1280", "800", "--dpr", "2", "--mobile"]);
    assert.equal(b.method, "page.viewport");
    assert.equal(b.params.width, 1280);
    assert.equal(b.params.height, 800);
    assert.equal(b.params.deviceScaleFactor, 2);
    assert.equal(b.params.mobile, true);

    await assert.rejects(
      parseCliCommand(["viewport", "1280", "--dpr", "2"]),
      /Usage: desk viewport <w> <h>/,
    );
    await assert.rejects(
      parseCliCommand(["viewport", "1280", "800", "--dpr", "abc"]),
      /Invalid numeric value 'abc' for '--dpr'/,
    );
  });

  it("parses tab close and tab use with flags before or after tabId", async () => {
    const closeBefore = await parseCliCommand(["tab", "close", "--force", "t1"]);
    assert.equal(closeBefore.method, "tab.close");
    assert.equal(closeBefore.params.tabId, "t1");
    assert.equal(closeBefore.params.force, true);

    const closeAfter = await parseCliCommand(["tab", "close", "t1", "--force"]);
    assert.equal(closeAfter.method, "tab.close");
    assert.equal(closeAfter.params.tabId, "t1");
    assert.equal(closeAfter.params.force, true);

    const closeActive = await parseCliCommand(["tab", "close"]);
    assert.equal(closeActive.method, "tab.close");
    assert.equal(closeActive.params.tabId, undefined);
    assert.equal(closeActive.params.force, false);

    const useClaim = await parseCliCommand(["tab", "use", "--claim", "t1"]);
    assert.equal(useClaim.method, "tab.use");
    assert.equal(useClaim.params.tabId, "t1");
    assert.equal(useClaim.params.claim, true);
    assert.equal(useClaim.params.allowForeign, false);

    const useForce = await parseCliCommand(["tab", "use", "--force", "t1"]);
    assert.equal(useForce.method, "tab.use");
    assert.equal(useForce.params.tabId, "t1");
    assert.equal(useForce.params.claim, false);
    assert.equal(useForce.params.allowForeign, true);

    await assert.rejects(
      parseCliCommand(["tab", "use", "--claim"]),
      /Usage: desk tab use <tabId>/,
    );
    await assert.rejects(
      parseCliCommand(["tab", "close", "--force", ""]),
      /Empty tabId/,
    );
    await assert.rejects(
      parseCliCommand(["space", "close", ""]),
      /Empty Space name/,
    );
    await assert.rejects(
      parseCliCommand(["-t", "", "tab", "close", "--force"]),
      /Missing value for '-t'/,
    );
    await assert.rejects(
      parseCliCommand(["-s", "", "space", "close"]),
      /Missing value for '-s'/,
    );
    await assert.rejects(
      parseCliCommand(["-s", "   ", "space", "close"]),
      /Missing value for '-s'/,
    );
    await assert.rejects(
      parseCliCommand(["-t", "   ", "run", "--code", "return 1"]),
      /Missing value for '-t'/,
    );
  });

  it("parses scroll with negative deltas, positional ref, and validates numeric flags", async () => {
    const neg = await parseCliCommand(["scroll", "--y", "-500", "--x", "-100"]);
    assert.equal(neg.method, "page.scroll");
    assert.equal(neg.params.deltaY, -500);
    assert.equal(neg.params.deltaX, -100);
    assert.equal(neg.params.ref, undefined);

    const byRef = await parseCliCommand(["scroll", "@e3"]);
    assert.equal(byRef.method, "page.scroll");
    assert.equal(byRef.params.ref, "@e3");

    await assert.rejects(
      parseCliCommand(["scroll", "--y", "abc"]),
      /Invalid numeric value 'abc' for '--y'/,
    );
    await assert.rejects(
      parseCliCommand(["scroll", "--x", "abc"]),
      /Invalid numeric value 'abc' for '--x'/,
    );
  });

  it("parses snap options strictly and rejects invalid numbers or unknown flags", async () => {
    const ok = await parseCliCommand(["snap", "-i", "--max", "50"]);
    assert.equal(ok.method, "page.snapshot");
    assert.equal(ok.params.interactiveOnly, true);
    assert.equal(ok.params.maxNodes, 50);

    await assert.rejects(
      parseCliCommand(["snap", "--max", "abc"]),
      /Invalid numeric value 'abc' for '--max'/,
    );
    await assert.rejects(
      parseCliCommand(["snap", "--bogus"]),
      /Unknown snap option '--bogus'/,
    );
  });

  it("parses fill with multi-word text, empty clear text, flags, and `--` separator", async () => {
    const multi = await parseCliCommand([
      "fill",
      "@e1",
      "hello",
      "world",
      "--no-clear",
      "--submit",
    ]);
    assert.equal(multi.method, "page.fill");
    assert.equal(multi.params.ref, "@e1");
    assert.equal(multi.params.text, "hello world");
    assert.equal(multi.params.clear, false);
    assert.equal(multi.params.submit, true);

    const empty = await parseCliCommand(["fill", "@e1", ""]);
    assert.equal(empty.method, "page.fill");
    assert.equal(empty.params.ref, "@e1");
    assert.equal(empty.params.text, "");
    assert.equal(empty.params.clear, true);
    assert.equal(empty.params.submit, false);

    const literalFlag = await parseCliCommand(["fill", "@e1", "--", "--not-a-flag"]);
    assert.equal(literalFlag.method, "page.fill");
    assert.equal(literalFlag.params.ref, "@e1");
    assert.equal(literalFlag.params.text, "--not-a-flag");

    // Dash-prefixed free text works directly without needing `--`
    const dashFill = await parseCliCommand(["fill", "@e1", "--flag"]);
    assert.equal(dashFill.params.text, "--flag");
    const dashType = await parseCliCommand(["type", "-foo"]);
    assert.equal(dashType.params.text, "-foo");
    const dashEval = await parseCliCommand(["eval", "-x"]);
    assert.equal(dashEval.params.expression, "-x");
    const dashNotify = await parseCliCommand(["notify", "- urgent"]);
    assert.equal(dashNotify.params.message, "- urgent");
    const dashPause = await parseCliCommand(["pause", "- reason"]);
    assert.equal(dashPause.params.reason, "- reason");
    const dashWait = await parseCliCommand(["wait", "--text", "-foo"]);
    assert.equal(dashWait.params.text, "-foo");
    const dashRun = await parseCliCommand(["run", "--code", "-x"]);
    assert.equal(dashRun.params.code, "-x");
    // Option terminator `--` must never be swallowed as a string option's value
    await assert.rejects(
      parseCliCommand(["wait", "--text", "--", "--allow-foreign"]),
      /Missing value for '--text'/,
    );
  });

  it("parses run with --code, stdin, file, --timeout, and rejects unknown flags without reading stdin", async () => {
    let stdinCalls = 0;
    const readStdin = async () => {
      stdinCalls++;
      return "return 'from-stdin'";
    };
    const readFile = (p: string) => `/* ${p} */ return 42;`;

    const fromCode = await parseCliCommand(
      ["run", "--timeout", "5000", "--code", "return 1"],
      { readStdin, readFile },
    );
    assert.equal(fromCode.method, "script.run");
    assert.equal(fromCode.params.code, "return 1");
    assert.equal(fromCode.params.timeoutMs, 5000);
    assert.equal(stdinCalls, 0);

    const fromStdin = await parseCliCommand(["run", "--timeout", "5000"], { readStdin, readFile });
    assert.equal(fromStdin.method, "script.run");
    assert.equal(fromStdin.params.code, "return 'from-stdin'");
    assert.equal(fromStdin.params.timeoutMs, 5000);
    assert.equal(stdinCalls, 1);

    const fromFile = await parseCliCommand(["run", "--timeout", "5000", "script.js"], {
      readStdin,
      readFile,
    });
    assert.equal(fromFile.method, "script.run");
    assert.equal(fromFile.params.code, "/* script.js */ return 42;");
    assert.equal(fromFile.params.timeoutMs, 5000);
    assert.equal(stdinCalls, 1);

    await assert.rejects(
      parseCliCommand(["run", "-x"], { readStdin, readFile }),
      /Unknown run option '-x'/,
    );
    assert.equal(stdinCalls, 1, "unknown flag must fail before awaiting stdin");

    await assert.rejects(
      parseCliCommand(["run", "--timeout", "abc", "--code", "return 1"], { readStdin, readFile }),
      /Invalid numeric value 'abc' for '--timeout'/,
    );
    await assert.rejects(
      parseCliCommand(["-t", "t2", "run", "--code", "return 1"], { readStdin, readFile }),
      /does not accept global -t\/--tab/,
    );
  });

  it("parses open, click, wait, eval, console, shot, and lifecycle commands cleanly", async () => {
    const opened = await parseCliCommand(["open", "--new", "https://example.com"]);
    assert.equal(opened.method, "page.open");
    assert.equal(opened.params.url, "https://example.com");
    assert.equal(opened.params.newTab, true);

    const clicked = await parseCliCommand(["click", "@e1", "--right", "--double", "--force", "--allow-foreign"]);
    assert.equal(clicked.method, "page.click");
    assert.equal(clicked.params.ref, "@e1");
    assert.equal(clicked.params.button, "right");
    assert.equal(clicked.params.clickCount, 2);
    assert.equal(clicked.params.force, true);
    assert.equal(clicked.params.allowForeign, true);

    const waited = await parseCliCommand(["wait", "--ms", "500", "--timeout", "5000"]);
    assert.equal(waited.method, "page.wait");
    assert.equal(waited.params.timeMs, 500);
    assert.equal(waited.params.timeoutMs, 5000);

    await assert.rejects(
      parseCliCommand(["wait", "--ms", "abc"]),
      /Invalid numeric value 'abc' for '--ms'/,
    );

    const evalInline = await parseCliCommand(["eval", "document.title"]);
    assert.equal(evalInline.method, "page.eval");
    assert.equal(evalInline.params.expression, "document.title");

    const evalStdin = await parseCliCommand(["eval", "--stdin"], {
      readStdin: async () => "location.href",
    });
    assert.equal(evalStdin.method, "page.eval");
    assert.equal(evalStdin.params.expression, "location.href");

    const evalDefaultStdin = await parseCliCommand(["eval"], {
      readStdin: async () => "1 + 1",
    });
    assert.equal(evalDefaultStdin.method, "page.eval");
    assert.equal(evalDefaultStdin.params.expression, "1 + 1");

    const consoleCmd = await parseCliCommand(["console", "--errors", "--limit", "25", "--clear"]);
    assert.equal(consoleCmd.method, "page.console");
    assert.equal(consoleCmd.params.onlyErrors, true);
    assert.equal(consoleCmd.params.limit, 25);
    assert.equal(consoleCmd.params.clear, true);
    await assert.rejects(
      parseCliCommand(["console", "--limit", "abc"]),
      /Invalid numeric value 'abc' for '--limit'/,
    );

    const shot = await parseCliCommand(["shot", "--full", "out.png"]);
    assert.equal(shot.method, "page.screenshot");
    assert.equal(shot.params.fullPage, true);
    assert.equal(shot.params.outPath, resolve("out.png"));

    const notified = await parseCliCommand(["notify", "Please", "login", "--pause"]);
    assert.equal(notified.method, "human.notify");
    assert.equal(notified.params.message, "Please login");
    assert.equal(notified.params.pause, true);

    const spaceCloseImplicit = await parseCliCommand(["space", "close", "s1"]);
    assert.equal(spaceCloseImplicit.method, "space.close");
    assert.equal(spaceCloseImplicit.params.space, "s1");
    assert.equal("mode" in spaceCloseImplicit.params, false);

    const spaceCloseExplicit = await parseCliCommand(["--ephemeral", "space", "close", "s1"]);
    assert.equal(spaceCloseExplicit.method, "space.close");
    assert.equal(spaceCloseExplicit.params.mode, "ephemeral");

    const browserCmd = await parseCliCommand(["browser"]);
    assert.equal(browserCmd.method, "browser.open");
    assert.equal(browserCmd.params.url, undefined);

    const browserWithUrl = await parseCliCommand(["browser", "https://github.com"]);
    assert.equal(browserWithUrl.method, "browser.open");
    assert.equal(browserWithUrl.params.url, "https://github.com");

    await assert.rejects(
      parseCliCommand(["browser", "https://a.test", "https://b.test"]),
      /Usage: desk browser \[url\]/,
    );

    const help = await parseCliCommand(["--help"]);
    assert.equal(help.help, true);
  });

  it("preserves exported parseGlobalFlags and parseDesktopCommand backwards compatibility", async () => {
    const g = parseGlobalFlags(["-s", "work", "-m", "ephemeral", "--json", "tabs"]);
    assert.equal(g.space, "work");
    assert.equal(g.mode, "ephemeral");
    assert.equal(g.json, true);
    assert.deepEqual(g.rest, ["tabs"]);

    const winCmd = await parseDesktopCommand(["snap", "-i", "--max", "20"], {
      space: "work",
      mode: "workspace",
    });
    assert.equal(winCmd.method, "desktop.snapshot");
    assert.equal(winCmd.params.interactiveOnly, true);
    assert.equal(winCmd.params.maxNodes, 20);
  });
});
