import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { BatonConfig } from "../types/config.js";
import { BatonConfigSchema } from "./schema.js";

const yamlObject = z.record(z.unknown());

function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readYaml(path: string): unknown {
  const contents = readOptional(path);
  return contents === undefined ? undefined : parse(contents);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function merge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const entries = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const previous = entries.get(key);
    entries.set(key, isObject(previous) && isObject(value) ? merge(previous, value) : value);
  }
  return Object.fromEntries(entries);
}

export function loadConfig(options?: {
  configDir?: string;
  dataDir?: string;
  overrides?: Partial<BatonConfig>;
}): BatonConfig {
  const env = process.env;
  const userConfigDir = join(homedir(), ".config", "baton");
  const configDir = resolve(expandHome(
    options?.overrides?.configDir ?? options?.configDir ?? env.BATON_CONFIG_DIR ??
    (existsSync(userConfigDir) ? userConfigDir : "./config"),
  ));

  const fileConfig = yamlObject.parse(readYaml(join(configDir, "baton.yaml")) ?? {});
  for (const key of ["workspaces", "routines"] as const) {
    const contents = readYaml(join(configDir, `${key}.yaml`));
    if (contents != null) {
      fileConfig[key] = Array.isArray(contents) ? contents : yamlObject.parse(contents)[key] ?? [];
    }
  }
  const envConfig: Record<string, unknown> = { configDir, dataDir: options?.dataDir ?? env.BATON_DATA_DIR };
  if (env.BATON_STORAGE_DRIVER !== undefined) envConfig.storage = { driver: env.BATON_STORAGE_DRIVER };
  if (env.BATON_WEB_HOST !== undefined || env.BATON_WEB_PORT !== undefined) {
    envConfig.web = {
      host: env.BATON_WEB_HOST,
      port: env.BATON_WEB_PORT === undefined ? undefined : Number(env.BATON_WEB_PORT),
    };
  }
  if (env.BATON_POLICY_MODE !== undefined) envConfig.policy = { mode: env.BATON_POLICY_MODE };
  const merged = merge(merge(fileConfig, envConfig), options?.overrides ?? {});
  const config = BatonConfigSchema.parse(merged);

  config.configDir = configDir;
  config.dataDir = expandHome(config.dataDir);
  config.storage.sqlitePath = expandHome(config.storage.sqlitePath);
  const configuredSqlitePath = isObject(merged.storage) ? merged.storage.sqlitePath : undefined;
  const explicitDataDir = Boolean(options?.dataDir ?? env.BATON_DATA_DIR);
  if (
    (configuredSqlitePath === undefined || (explicitDataDir && configuredSqlitePath === "./data/baton.sqlite")) &&
    config.dataDir !== "./data"
  ) {
    config.storage.sqlitePath = join(config.dataDir, "baton.sqlite");
  }
  config.drivers.t3.homeDir = expandHome(config.drivers.t3.homeDir);
  for (const workspace of config.workspaces) workspace.path = expandHome(workspace.path);
  if (config.triage.personaPath) config.triage.personaPath = expandHome(config.triage.personaPath);
  return config;
}

export function loadPersona(config: BatonConfig): string {
  const configDir = expandHome(config.configDir);
  const defaultPath = join(configDir, "persona.md");
  if (config.triage.personaPath) {
    const persona = readOptional(resolve(configDir, expandHome(config.triage.personaPath)));
    if (persona !== undefined) return persona;
  }
  return readOptional(defaultPath) ?? "";
}
