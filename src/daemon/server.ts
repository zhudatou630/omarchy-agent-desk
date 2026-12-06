import { chmodSync, existsSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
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

/**
 * Loopback HTTP is reachable by any web page the user (or the agent's own Chrome) visits, and via
 * DNS rebinding. Only accept requests that a browser cannot forge without a CORS preflight we never
 * answer: Host must be a loopback name for our port, any Origin must be our own loopback origin,
 * and POST bodies must be declared application/json (not a CORS "simple" content type).
 */
export function checkLocalRequest(req: http.IncomingMessage, port: number): string | null {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const host = String(req.headers.host || "").toLowerCase();
  if (!allowedHosts.has(host)) return `Forbidden Host header '${host}'`;

  const origin = req.headers.origin;
  if (origin !== undefined) {
    const o = String(origin).toLowerCase();
    if (!o.startsWith("http://") || !allowedHosts.has(o.slice("http://".length))) {
      return `Forbidden Origin '${String(origin)}'`;
    }
  }

  if (req.method === "POST") {
    const ctype = String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
    if (ctype !== "application/json") return "POST requires Content-Type: application/json";
  }
  return null;
}

/** Resolve true if something is already accepting connections on the Unix socket. */
function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    const done = (live: boolean) => {
      probe.destroy();
      resolve(live);
    };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    probe.setTimeout(1000, () => done(false));
  });
}

export async function startDaemon(customConfig?: Partial<DeskConfig>): Promise<RunningDaemon> {
  const config: DeskConfig = { ...loadConfig(), ...customConfig };
  ensureDir(config.runtimeDir, 0o700);
  ensureDir(config.dataDir, 0o700);
  ensureDir(config.shotsDir, 0o700);

  const core = new DeskCore(config);
  const mcpHandler = new McpHttpHandler(core, config.spaceIdleMs);

  // 1. Localhost HTTP server (/health and Streamable HTTP /mcp). Bound first: the TCP port doubles
  //    as a single-instance lock, so a second daemon fails here before touching the live socket.
  const httpServer = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?", 1)[0];

    const rejection = checkLocalRequest(req, config.httpPort);
    if (rejection) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: rejection }));
      return;
    }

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

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  const closeHttp = () => new Promise<void>((r) => httpServer.close(() => r()));
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.httpPort, config.httpHost, () => resolve());
    });
  } catch (err) {
    await core.shutdown();
    throw err;
  }

  // 2. Unix Domain Socket server (primary transport for CLI)
  if (existsSync(config.socketPath)) {
    if (await socketIsLive(config.socketPath)) {
      await closeHttp();
      await core.shutdown();
      throw new Error(`Another deskd is already serving ${config.socketPath}`);
    }
    try {
      unlinkSync(config.socketPath);
    } catch {}
  }

  const unixServer = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    // Client vanished (Ctrl-C, CLI timeout): EPIPE/ECONNRESET must not crash the shared daemon.
    socket.on("error", () => {});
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

  try {
    await new Promise<void>((resolve, reject) => {
      unixServer.once("error", reject);
      unixServer.listen(config.socketPath, () => {
        try {
          chmodSync(config.socketPath, 0o600);
        } catch {}
        resolve();
      });
    });
  } catch (err) {
    await closeHttp();
    await core.shutdown();
    throw err;
  }

  try {
    writeFileSync(config.pidFile, `${process.pid}\n`, { mode: 0o600 });
  } catch {}

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await core.shutdown();
    mcpHandler.dispose();
    await Promise.allSettled([
      new Promise<void>((r) => unixServer.close(() => r())),
      closeHttp(),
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
function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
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
