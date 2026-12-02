import { writeConfigFile } from "./config-file.ts";
// Persistent CLI config — `~/.kanban/config.json` by default, with
// `~/.fkanban/config.json` as the compatibility fallback. Holds the exact schema
// names (`kanban/Card`, ...) that the installer placed from lastdb-app.json.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { RecordType } from "./schemas.ts";

export const CONFIG_VERSION = 1;
const PRIMARY_CONFIG_ENV = "KANBAN_CONFIG";
const LEGACY_CONFIG_ENV = "FKANBAN_CONFIG";

export type Config = {
  storageModel?: "multi-key-v1";
  configVersion: number;
  // A label for error text. Requests go over the app socket, never over TCP.
  nodeUrl: string;
  // The exact schema name per record type: { card: "kanban/Card", ... }
  schemaHashes: Record<string, string>;
  // An explicit app socket, for a developer who runs kanban without the launcher.
  // LASTDB_SOCKET_PATH (set by the launcher) wins over it.
  nodeSocketPath?: string;
  // The source config path is not serialized.
  configPath?: string;
  /**
   * When true, Kind:pr cards cannot enter todo/doing without a milestone.
   * Loaded configs default this to true.
   */
  enforceLivePrMilestone?: boolean;
};

export class SocketUnresolvedError extends Error {
  constructor() {
    super(
      "No LastDB app socket. Start kanban through its launcher link (`~/.local/bin/kanban`, made by " +
        "`lastdb app install kanban`): the launcher sets LASTDB_SOCKET_PATH and LASTDB_APP. " +
        "A developer can set both by hand, or pass --node-socket-path to `kanban init`.",
    );
    this.name = "SocketUnresolvedError";
  }
}

// The socket kanban talks to. The launcher passes the app socket in
// LASTDB_SOCKET_PATH. An explicit config path is the only other source. Kanban
// builds no socket path of its own; the node's home layout is the node's business.
export function resolveSocketPath(cfg?: { nodeSocketPath?: string }): string {
  const launcher = process.env.LASTDB_SOCKET_PATH;
  if (launcher && launcher.length > 0) return launcher;
  if (cfg?.nodeSocketPath && cfg.nodeSocketPath.length > 0) return cfg.nodeSocketPath;
  throw new SocketUnresolvedError();
}

export function defaultConfigPath(): string {
  const override = process.env[PRIMARY_CONFIG_ENV] ?? process.env[LEGACY_CONFIG_ENV];
  if (override && override.length > 0) return override;
  return join(homedir(), ".kanban", "config.json");
}

export function legacyConfigPath(): string {
  return join(homedir(), ".fkanban", "config.json");
}

export function defaultReadConfigPath(): string {
  const override = process.env[PRIMARY_CONFIG_ENV] ?? process.env[LEGACY_CONFIG_ENV];
  if (override && override.length > 0) return override;
  const primary = defaultConfigPath();
  if (existsSync(primary)) return primary;
  const legacy = legacyConfigPath();
  if (existsSync(legacy)) return legacy;
  return primary;
}

export class ConfigMissingError extends Error {
  constructor(path: string) {
    super(`Config not found at ${path}. Run \`kanban init\` first.`);
    this.name = "ConfigMissingError";
  }
}

export class ConfigInvalidError extends Error {
  constructor(path: string, reason: string) {
    super(`Config at ${path} is invalid: ${reason}. Re-run \`kanban init\`.`);
    this.name = "ConfigInvalidError";
  }
}

export function readConfig(path: string = defaultReadConfigPath()): Config {
  if (!existsSync(path)) throw new ConfigMissingError(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigInvalidError(path, `not valid JSON (${msg})`);
  }
  return { ...assertConfigShape(path, parsed), configPath: path };
}

export function tryReadConfig(path: string = defaultReadConfigPath()): Config | null {
  if (!existsSync(path)) return null;
  return readConfig(path);
}

export function writeConfig(
  config: Config,
  path: string = defaultConfigPath(),
  expected?:string|null,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeConfigFile(path,configBytes(config),expected);
}

export function configBytes(config:Config):string {
  const { configPath: _omit, ...persisted } = config;
  const ordered=(value:unknown):unknown=>Array.isArray(value)?value.map(ordered):value&&typeof value==="object"
    ?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,ordered(item)])):value;
  return JSON.stringify(ordered(persisted),null,2)+"\n";
}

export function schemaHashFor(
  type: RecordType,
  cfg: { schemaHashes: Record<string, string> },
): string {
  const hash = cfg.schemaHashes[type];
  if (!hash || hash.length === 0) {
    throw new ConfigInvalidError(
      defaultConfigPath(),
      `no canonical hash registered for type "${type}"`,
    );
  }
  return hash;
}

function assertConfigShape(path: string, raw: unknown): Config {
  if (typeof raw !== "object" || raw === null) {
    throw new ConfigInvalidError(path, "not an object");
  }
  const r = raw as Record<string, unknown>;
  if (r.storageModel !== undefined && r.storageModel !== "multi-key-v1") {
    throw new ConfigInvalidError(path, "unsupported storageModel");
  }

  if (r.configVersion !== undefined && r.configVersion !== CONFIG_VERSION) {
    throw new ConfigInvalidError(path, `unsupported configVersion "${String(r.configVersion)}" (expected ${CONFIG_VERSION})`);
  }

  const nodeUrl = typeof r.nodeUrl === "string" && r.nodeUrl.length > 0 ? r.nodeUrl : "http://127.0.0.1";

  const rawHashes = r.schemaHashes;
  if (typeof rawHashes !== "object" || rawHashes === null || Array.isArray(rawHashes)) {
    throw new ConfigInvalidError(path, `field "schemaHashes" must be an object`);
  }
  const schemaHashes: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHashes as Record<string, unknown>)) {
    if (typeof v !== "string" || v.length === 0) {
      throw new ConfigInvalidError(path, `schemaHashes["${k}"] is not a non-empty string`);
    }
    // A saved hash pin cannot name a schema on the app API.
    if (/^[a-f0-9]{64}$/.test(v)) {
      throw new ConfigInvalidError(path, `schemaHashes["${k}"] is a hash; the app API needs the exact schema name (kanban/<Name>)`);
    }
    schemaHashes[k] = v;
  }

  const nodeSocketPath =
    typeof r.nodeSocketPath === "string" && r.nodeSocketPath.length > 0
      ? (r.nodeSocketPath as string)
      : undefined;

  // The loaded config enables the milestone rule unless the operator sets false.
  const enforceLivePrMilestone = r.enforceLivePrMilestone === false ? false : true;

  return {
    ...(r.storageModel === "multi-key-v1" ? { storageModel: "multi-key-v1" as const } : {}),
    configVersion: typeof r.configVersion === "number" ? r.configVersion : CONFIG_VERSION,
    nodeUrl,
    schemaHashes,
    enforceLivePrMilestone,
    ...(nodeSocketPath !== undefined ? { nodeSocketPath } : {}),
  };
}
