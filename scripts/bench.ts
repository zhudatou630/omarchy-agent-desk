import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { loadConfig } from "../src/shared/config.ts";
import { DeskCore } from "../src/daemon/core.ts";
import { buildSnapshotFromAxTree, type RawAxNode } from "../src/browser/snapshot.ts";
import { runDeskScript, type ScriptDeskApi } from "../src/browser/runner.ts";
import { defaultDesktopExec } from "../src/hyprland/exec.ts";
import { defaultAtspiRunner } from "../src/hyprland/atspi.ts";
import { sendUnixRpc } from "../src/cli/desk.ts";

interface BenchStats {
  name: string;
  samples: number;
  p50: number;
  p95: number;
  max: number;
}

function summarize(name: string, times: number[]): BenchStats {
  const sorted = [...times].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    name,
    samples: sorted.length,
    p50: pick(0.5),
    p95: pick(0.95),
    max: sorted[sorted.length - 1],
  };
}

async function measure(
  name: string,
  fn: () => Promise<void> | void,
  iterations = 15,
  warmup = 2,
): Promise<BenchStats> {
  for (let i = 0; i < warmup; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  return summarize(name, times);
}

function makeSyntheticAxTree(count: number): RawAxNode[] {
  const nodes: RawAxNode[] = [
    {
      nodeId: "root",
      role: { value: "RootWebArea" },
      name: { value: "Bench Page" },
      childIds: [],
    },
  ];
  const rootChildren: string[] = [];
  for (let i = 1; i <= count; i++) {
    const id = `n${i}`;
    rootChildren.push(id);
    const isBtn = i % 3 === 0;
    nodes.push({
      nodeId: id,
      role: { value: isBtn ? "button" : i % 3 === 1 ? "textbox" : "StaticText" },
      name: { value: `Item ${i}` },
      value: isBtn ? undefined : { value: `val-${i}` },
      backendDOMNodeId: 1000 + i,
      properties: [
        { name: "focusable", value: { value: isBtn || i % 3 === 1 } },
        { name: "editable", value: { value: i % 3 === 1 ? "plaintext" : false } },
        { name: "disabled", value: { value: false } },
        { name: "expanded", value: { value: false } },
        { name: "selected", value: { value: false } },
        { name: "focused", value: { value: i === 1 } },
        { name: "checked", value: { value: "false" } },
        { name: "level", value: { value: 2 } },
      ],
    });
  }
  nodes[0].childIds = rootChildren;
  return nodes;
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function assertDelivered(label: string, res: unknown): void {
  const r = res as { outcome?: string; code?: string; detail?: string } | null;
  if (!r || r.outcome !== "delivered") {
    throw new Error(
      `${label} did not deliver (outcome=${String(r?.outcome)}, code=${String(r?.code)}, detail=${String(r?.detail)})`,
    );
  }
}

const dummyApi = new Proxy({} as ScriptDeskApi, {
  get: () => async () => ({ outcome: "delivered" }),
});

async function main(): Promise<void> {
  const results: BenchStats[] = [];
  const cfg = loadConfig();

  // 1. CLI startup (--help)
  results.push(
    await measure(
      "CLI bin/desk --help",
      () => {
        const r = spawnSync("./bin/desk", ["--help"], { stdio: "ignore" });
        if (r.status !== 0) throw new Error(`bin/desk --help failed (${r.status})`);
      },
      12,
      2,
    ),
  );

  // 2. CLI status (if daemon socket is live)
  if (existsSync(cfg.socketPath)) {
    results.push(
      await measure(
        "CLI bin/desk status (live deskd)",
        () => {
          const r = spawnSync("./bin/desk", ["status"], { stdio: "ignore" });
          if (r.status !== 0) throw new Error(`bin/desk status failed (${r.status})`);
        },
        10,
        2,
      ),
    );
    results.push(
      await measure(
        "Unix RPC status (live deskd)",
        async () => {
          const res = await sendUnixRpc(cfg.socketPath, "status", {});
          if (!res.ok) throw new Error(res.error?.message || "status failed");
        },
        15,
        2,
      ),
    );
  }

  // 3. Hyprland IPC via defaultDesktopExec (hyprctl clients -j)
  if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
    results.push(
      await measure(
        "defaultDesktopExec hyprctl clients -j",
        async () => {
          const res = await defaultDesktopExec.runFile("hyprctl", ["clients", "-j"], { timeoutMs: 2000 });
          JSON.parse(res.stdout || "[]");
        },
        15,
        2,
      ),
    );
    results.push(
      await measure(
        "defaultDesktopExec hyprctl eval (noop)",
        async () => {
          const res = await defaultDesktopExec.runFile("hyprctl", ["eval", "local _b = 1 + 1"], {
            timeoutMs: 2000,
          });
          if (res.stdout.trim() !== "ok") throw new Error(`eval returned ${res.stdout}`);
        },
        15,
        2,
      ),
    );
  }

  // 4. DeskCore in-process status (local DeskCore without touching live daemon)
  const localCore = new DeskCore({ ...cfg, workspaceCdpPort: 1, ephemeralCdpPort: 2 });
  try {
    results.push(
      await measure(
        "DeskCore.invoke('status') in-process",
        async () => {
          await localCore.invoke("status", {});
        },
        12,
        2,
      ),
    );
  } finally {
    await localCore.shutdown();
  }

  // 5. Synthetic 3000-node AXTree snapshot parsing (capped at maxNodes=260)
  const syntheticAx = makeSyntheticAxTree(3000);
  results.push(
    await measure(
      "buildSnapshotFromAxTree (3000 raw, maxNodes=260)",
      () => {
        const snap = buildSnapshotFromAxTree(syntheticAx, { maxNodes: 260 });
        if (snap.nodes.length === 0) throw new Error("empty snapshot");
      },
      25,
      5,
    ),
  );

  // 6. desk run Worker startup + trivial script
  results.push(
    await measure(
      "runDeskScript (trivial script)",
      async () => {
        const r = await runDeskScript("return 1 + 1;", dummyApi, {
          space: "bench",
          mode: "workspace",
          timeoutMs: 5000,
        });
        if (r.result !== 2) throw new Error("unexpected script result");
      },
      10,
      2,
    ),
  );

  // 7. AT-SPI helper wait_query (empty candidates -> isolates Python/GI startup vs warm helper)
  results.push(
    await measure(
      "defaultAtspiRunner wait_query (0 candidates)",
      async () => {
        const res = await defaultAtspiRunner({
          op: "wait_query",
          candidates: [],
          siblingsByWinId: {},
          otherManagedPids: [],
          text: "noop",
        });
        if (res.ok !== true) throw new Error("atspi wait_query failed");
      },
      8,
      1,
    ),
  );

  // 8. Optional ephemeral headless Chrome round-trip bench (opt-in via BENCH_CHROME=1)
  if (process.env.BENCH_CHROME === "1") {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Bench</title></head><body>` +
          `<button id="b" onclick="document.getElementById('o').textContent='clicked'">Go</button>` +
          `<input id="i" type="text"/><div id="o">init</div></body></html>`,
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const freeCdpPort = await allocateFreePort();
    const chromeCore = new DeskCore({
      ...cfg,
      ephemeralCdpPort: freeCdpPort,
      workspaceCdpPort: 1,
    });
    try {
      const space = "bench-chrome";
      assertDelivered(
        "initial page.open",
        await chromeCore.invoke("page.open", {
          mode: "ephemeral",
          space,
          url: `http://127.0.0.1:${port}/`,
        }),
      );
      results.push(
        await measure(
          "Chrome(ephemeral) page.open localhost",
          async () => {
            assertDelivered(
              "page.open",
              await chromeCore.invoke("page.open", {
                mode: "ephemeral",
                space,
                url: `http://127.0.0.1:${port}/?t=${Date.now()}`,
              }),
            );
          },
          6,
          1,
        ),
      );
      const snap = (await chromeCore.invoke("page.snapshot", {
        mode: "ephemeral",
        space,
        interactiveOnly: true,
      })) as { refs: Array<{ ref: string; role: string }> };
      const btnRef = snap.refs.find((r) => r.role === "button")!.ref;
      const inpRef = snap.refs.find((r) => r.role === "textbox")!.ref;
      results.push(
        await measure(
          "Chrome(ephemeral) page.snapshot",
          async () => {
            const s = (await chromeCore.invoke("page.snapshot", {
              mode: "ephemeral",
              space,
              interactiveOnly: true,
            })) as { refs?: unknown[] };
            if (!s.refs || s.refs.length === 0) throw new Error("empty snapshot");
          },
          8,
          1,
        ),
      );
      results.push(
        await measure(
          "Chrome(ephemeral) page.click",
          async () => {
            assertDelivered(
              "page.click",
              await chromeCore.invoke("page.click", { mode: "ephemeral", space, ref: btnRef }),
            );
          },
          6,
          1,
        ),
      );
      results.push(
        await measure(
          "Chrome(ephemeral) page.fill",
          async () => {
            assertDelivered(
              "page.fill",
              await chromeCore.invoke("page.fill", {
                mode: "ephemeral",
                space,
                ref: inpRef,
                text: "hello 世界",
              }),
            );
          },
          6,
          1,
        ),
      );
      results.push(
        await measure(
          "Chrome(ephemeral) page.screenshot",
          async () => {
            assertDelivered(
              "page.screenshot",
              await chromeCore.invoke("page.screenshot", { mode: "ephemeral", space }),
            );
          },
          6,
          1,
        ),
      );
    } finally {
      await chromeCore.shutdown();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  console.log("\nBenchmark Results (ms):");
  console.log("--------------------------------------------------------------------------------");
  console.log(
    `${"Benchmark".padEnd(46)} ${"N".padStart(4)} ${"P50".padStart(9)} ${"P95".padStart(9)} ${"Max".padStart(9)}`,
  );
  console.log("--------------------------------------------------------------------------------");
  for (const r of results) {
    console.log(
      `${r.name.padEnd(46)} ${String(r.samples).padStart(4)} ${r.p50.toFixed(2).padStart(9)} ${r.p95.toFixed(2).padStart(9)} ${r.max.toFixed(2).padStart(9)}`,
    );
  }
  console.log("--------------------------------------------------------------------------------");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
