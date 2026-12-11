import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BatonDaemon,
  compileIssueContext,
  createLogger,
  DriverRegistry,
  IssueService,
  loadConfig,
  PostgresStore,
  SQLiteStore,
  type AgentDriver,
  type BatonConfig,
  type BatonController,
  type BatonStore,
  type ChannelPlugin,
} from "@baton-sh/core";
import {
  A2aDriver,
  AcpDriver,
  CliSshDriver,
  HookDriver,
  installAgentHook,
  normalizeHookPayload,
  T3CodeDriver,
} from "@baton-sh/drivers";
import {
  BatonMcpServer,
  createMcpHttpHandler,
  serveMcpStdio,
} from "@baton-sh/mcp-server";
import { LarkChannel } from "@baton-sh/channel-lark";
import { startWebServer } from "@baton-sh/web";
import type { CliContext } from "./cli-context.js";
import { DaemonHttpClient } from "./daemon-client.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(THIS_DIR, "..");
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..", "..");
const CLI_DIST_ENTRY = path.resolve(THIS_DIR, "bin.js");

export interface RuntimeOptions {
  configDir?: string;
  dataDir?: string;
  json?: boolean;
}

export function formatHttpOrigin(host: string, port: number, forClient = false): string {
  let targetHost = host;
  if (forClient && (targetHost === "0.0.0.0" || targetHost === "::" || targetHost === "[::]")) {
    targetHost = "127.0.0.1";
  }
  const bracketed =
    targetHost.includes(":") && !targetHost.startsWith("[") ? `[${targetHost}]` : targetHost;
  return `http://${bracketed}:${port}`;
}

export function resolveConfiguredToken(envVarName?: string, label = "auth"): string | undefined {
  if (!envVarName) return undefined;
  const val = process.env[envVarName]?.trim();
  if (!val) {
    throw new Error(
      `Configured ${label} token environment variable "${envVarName}" is unset or empty. Export ${envVarName} or remove the setting before starting Baton.`,
    );
  }
  return val;
}

export function resolveTemplateDir(): string {
  const packaged = path.join(PACKAGE_DIR, "templates");
  if (fs.existsSync(packaged)) return packaged;
  return path.join(REPO_ROOT, "config");
}

export function createStore(config: BatonConfig): BatonStore {
  if (config.storage.driver === "postgres") {
    return new PostgresStore(config.storage);
  }
  return new SQLiteStore(config.storage.sqlitePath);
}

export function createDrivers(config: BatonConfig): DriverRegistry {
  const list: AgentDriver[] = [];
  if (config.drivers.t3.enabled) list.push(new T3CodeDriver(config.drivers.t3));
  if (config.drivers.acp.enabled) list.push(new AcpDriver(config.drivers.acp));
  if (config.drivers.a2a.enabled) list.push(new A2aDriver(config.drivers.a2a));
  if (config.drivers.cli.enabled) list.push(new CliSshDriver(config.drivers.cli));
  if (config.drivers.hooks.enabled) list.push(new HookDriver(config.drivers.hooks));
  return new DriverRegistry(list);
}

export function createChannels(
  config: BatonConfig,
  store: BatonStore,
  logger?: ReturnType<typeof createLogger>,
): ChannelPlugin[] {
  return [
    new LarkChannel(config.channels.lark, store, {
      coldStartStrategy: config.policy.coldStartStrategy,
      ...(logger ? { logger } : {}),
    }),
  ];
}

export async function createBatonRuntime(
  config: BatonConfig,
  options?: { stderrOnlyLogs?: boolean },
): Promise<{
  store: BatonStore;
  drivers: DriverRegistry;
  channels: ChannelPlugin[];
  daemon: BatonDaemon;
  mcpServer: BatonMcpServer;
  close: () => Promise<void>;
}> {
  const logger = createLogger("baton", config.logLevel, {
    stderrOnly: options?.stderrOnlyLogs,
  });
  const store = createStore(config);
  await store.init();
  const drivers = createDrivers(config);
  const channels = createChannels(config, store, logger);
  const daemon = new BatonDaemon({
    config,
    store,
    drivers,
    channels,
    compileContext: compileIssueContext,
    logger,
  });
  const mcpServer = new BatonMcpServer(daemon);
  const close = async () => {
    await daemon.stop().catch(() => {});
    await drivers.closeAll().catch(() => {});
    // Propagate store.close()/flush() failures so callers know if persistence failed.
    await store.close();
  };
  return { store, drivers, channels, daemon, mcpServer, close };
}

function startMcpOnlyHttpServer(
  mcpHandler: (request: Request) => Promise<Response>,
  options: { host: string; port: number; mcpPath: string },
): Promise<http.Server> {
  const normalizedPath = options.mcpPath.startsWith("/") ? options.mcpPath : `/${options.mcpPath}`;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${options.host}:${options.port}`}`);
      if (url.pathname !== normalizedPath) {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else if (v !== undefined) {
          headers.set(k, v);
        }
      }
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
      const webReq = new Request(url.href, { method, headers, body });
      const webRes = await mcpHandler(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      const resBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(resBuf);
    } catch {
      if (!res.headersSent) res.statusCode = 500;
      res.end("Internal server error");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve(server));
  });
}

export function createRuntimeCliContext(opts: RuntimeOptions = {}): CliContext {
  const config = loadConfig({ configDir: opts.configDir, dataDir: opts.dataDir });
  const clientBaseUrl = formatHttpOrigin(config.web.host, config.web.port, true);
  const templateDir = resolveTemplateDir();

  return {
    configDir: config.configDir,
    dataDir: config.dataDir,
    templateDir,
    packageRoot: REPO_ROOT,
    cliEntrypoint: CLI_DIST_ENTRY,
    json: Boolean(opts.json),

    getDaemonClient() {
      const webToken = config.web.authTokenEnv ? process.env[config.web.authTokenEnv]?.trim() || undefined : undefined;
      return new DaemonHttpClient({ baseUrl: clientBaseUrl, authToken: webToken });
    },

    async withController<T>(fn: (controller: BatonController) => Promise<T>): Promise<T> {
      const rt = await createBatonRuntime(config, { stderrOnlyLogs: Boolean(opts.json) });
      try {
        return await fn(rt.daemon);
      } finally {
        await rt.close();
      }
    },

    async startDaemon(startOpts = {}): Promise<void> {
      const webEnabled = startOpts.noWeb ? false : config.web.enabled;
      // Fail closed if authTokenEnv is configured but missing in the environment.
      const webToken = webEnabled ? resolveConfiguredToken(config.web.authTokenEnv, "web") : undefined;
      const mcpToken =
        webEnabled && config.mcp.enabled
          ? (resolveConfiguredToken(config.mcp.authTokenEnv, "mcp") ?? webToken)
          : undefined;

      const rt = await createBatonRuntime(config);
      await rt.daemon.start();

      let webServer: ReturnType<typeof startWebServer> | undefined;
      if (webEnabled) {
        const host = startOpts.host ?? config.web.host;
        const port = startOpts.port ?? config.web.port;
        const mcpHandler = config.mcp.enabled
          ? createMcpHttpHandler(rt.mcpServer, { authToken: mcpToken })
          : undefined;
        webServer = startWebServer(rt.daemon, {
          host,
          port,
          authToken: webToken,
          mcpPath: config.mcp.httpPath,
          mcpHandler,
          hookNormalizer: (source, body) =>
            normalizeHookPayload(
              (["claude", "codex", "gemini", "generic"].includes(source) ? source : "generic") as
                | "claude"
                | "codex"
                | "gemini"
                | "generic",
              body,
            ),
        });
        const listenUrl = formatHttpOrigin(host, port);
        console.log(`Baton daemon listening on ${listenUrl}`);
        if (config.mcp.enabled) {
          console.log(`Baton MCP HTTP endpoint: ${listenUrl}${config.mcp.httpPath}`);
        }
      } else {
        console.log("Baton daemon started (web GUI disabled).");
      }

      await new Promise<void>((resolve) => {
        let shuttingDown = false;
        const shutdown = () => {
          if (shuttingDown) return;
          shuttingDown = true;
          void (async () => {
            if (webServer) {
              await new Promise<void>((done) => webServer!.close(() => done()));
            }
            await rt.close().catch(() => {});
            resolve();
          })();
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
    },

    async serveMcp(mcpOpts): Promise<void> {
      if (mcpOpts.transport === "http") {
        // Standalone HTTP MCP mounts ONLY /mcp (never / or /api/*) and fails closed on missing token.
        const mcpToken = resolveConfiguredToken(config.mcp.authTokenEnv, "mcp");
        const rt = await createBatonRuntime(config, { stderrOnlyLogs: true });
        const host = mcpOpts.host ?? config.web.host;
        const port = mcpOpts.port ?? config.web.port;
        const mcpHandler = createMcpHttpHandler(rt.mcpServer, { authToken: mcpToken });
        const server = await startMcpOnlyHttpServer(mcpHandler, {
          host,
          port,
          mcpPath: config.mcp.httpPath,
        });
        console.error(
          `Baton MCP HTTP server listening on ${formatHttpOrigin(host, port)}${config.mcp.httpPath}`,
        );
        await new Promise<void>((resolve) => {
          let shuttingDown = false;
          const shutdown = () => {
            if (shuttingDown) return;
            shuttingDown = true;
            void (async () => {
              await new Promise<void>((done) => server.close(() => done()));
              await rt.close().catch(() => {});
              resolve();
            })();
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return;
      }

      const rt = await createBatonRuntime(config, { stderrOnlyLogs: true });
      const stdio = serveMcpStdio(rt.mcpServer);
      await new Promise<void>((resolve) => {
        let closed = false;
        const finishGracefully = () => {
          if (closed) return;
          closed = true;
          void stdio
            .drain()
            .catch(() => {})
            .finally(() => {
              stdio.close();
              void rt.close().catch(() => {}).finally(resolve);
            });
        };
        const finishNow = () => {
          if (closed) return;
          closed = true;
          stdio.close();
          void rt.close().catch(() => {}).finally(resolve);
        };
        process.stdin.once("end", finishGracefully);
        process.once("SIGINT", finishNow);
        process.once("SIGTERM", finishNow);
      });
    },

    installHook(target, hookOpts) {
      return installAgentHook(target, hookOpts);
    },

    normalizeHook(source, payload) {
      return normalizeHookPayload(source, payload);
    },

    async exportIssueMarkdownDir(dirPath: string): Promise<string[]> {
      const store = createStore(config);
      await store.init();
      try {
        const service = new IssueService(store);
        return await service.exportMarkdownDir(dirPath);
      } finally {
        await store.close();
      }
    },
  };
}
