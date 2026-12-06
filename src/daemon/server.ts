import { chmodSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { loadConfig, type DeskConfig } from "../shared/config.ts";
import type { RpcRequest, RpcResponse } from "../shared/protocol.ts";
import { ensureDir, errorMessage } from "../shared/util.ts";
import { DeskCore, DeskError } from "./core.ts";
import { McpHttpHandler } from "../mcp/http.ts";

export interface RunningDaemon {
  config: DeskConfig;
  core: DeskCore;
  unixServer: net.Server;
  httpServer: http.Server;
  close: () => Promise<void>;
}

async function handleRpcObject(core: DeskCore, req: RpcRequest): Promise<RpcResponse> {
  const id = typeof req.id === "string" ? req.id : "0";
  try {
    const result = await core.invoke(req.method, req.params || {});
    return { id, ok: true, result };
  } catch (err) {
    if (err instanceof DeskError) {
      return {
        id,
        ok: false,
        error: { code: err.code, message: err.message, detail: err.detail },
      };
    }
    return {
      id,
      ok: false,
      error: { code: "INTERNAL_ERROR", message: errorMessage(err) },
    };
  }
}

export async function startDaemon(customConfig?: Partial<DeskConfig>): Promise<RunningDaemon> {
  const config: DeskConfig = { ...loadConfig(), ...customConfig };
  ensureDir(config.runtimeDir, 0o700);
  ensureDir(config.dataDir, 0o700);
  ensureDir(config.shotsDir, 0o700);

  if (existsSync(config.socketPath)) {
    try {
      unlinkSync(config.socketPath);
    } catch {}
  }

  const core = new DeskCore(config);
  const mcpHandler = new McpHttpHandler(core);

  // 1. Unix Domain Socket server (primary transport for CLI)
  const unixServer = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
        if (!line) continue;

        void (async () => {
          let resp: RpcResponse;
          try {
            const parsed = JSON.parse(line) as RpcRequest;
            resp = await handleRpcObject(core, parsed);
          } catch (err) {
            resp = {
              id: "0",
              ok: false,
              error: { code: "PARSE_ERROR", message: errorMessage(err) },
            };
          }
          if (!socket.destroyed) {
            socket.write(`${JSON.stringify(resp)}\n`);
          }
        })();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    unixServer.once("error", reject);
    unixServer.listen(config.socketPath, () => {
      try {
        chmodSync(config.socketPath, 0o600);
      } catch {}
      resolve();
    });
  });

  // 2. Localhost HTTP server (/health, /rpc, and Streamable HTTP /mcp)
  const httpServer = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?", 1)[0];

    if (urlPath === "/health" && req.method === "GET") {
      const payload = JSON.stringify({ ok: true, pid: process.pid, mcp: "/mcp" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
      return;
    }

    if (urlPath === "/mcp") {
      void mcpHandler.handle(req, res);
      return;
    }

    if (urlPath === "/rpc" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        void (async () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcRequest;
            const resp = await handleRpcObject(core, parsed);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(resp));
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "0", ok: false, error: { code: "BAD_REQUEST", message: errorMessage(err) } }));
          }
        })();
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.httpPort, config.httpHost, () => resolve());
  });

  try {
    writeFileSync(config.pidFile, `${process.pid}\n`, { mode: 0o600 });
  } catch {}

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await core.shutdown();
    await Promise.allSettled([
      new Promise<void>((r) => unixServer.close(() => r())),
      new Promise<void>((r) => httpServer.close(() => r())),
    ]);
    try {
      if (existsSync(config.socketPath)) unlinkSync(config.socketPath);
    } catch {}
    try {
      if (existsSync(config.pidFile)) unlinkSync(config.pidFile);
    } catch {}
  };

  return { config, core, unixServer, httpServer, close };
}

// Run standalone when executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  startDaemon()
    .then((daemon) => {
      console.error(
        `[deskd] listening on unix://${daemon.config.socketPath} and http://${daemon.config.httpHost}:${daemon.config.httpPort}/mcp (pid ${process.pid})`,
      );
      const onSignal = () => {
        void daemon.close().finally(() => process.exit(0));
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    })
    .catch((err) => {
      console.error(`[deskd] fatal: ${errorMessage(err)}`);
      process.exit(1);
    });
}
