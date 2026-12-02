// Init pins the owned schema names and seeds the default board. The installer places the schemas.
import { syncOwnedModel } from "../owned-schema-init.ts";
import { requireMultiKey } from "../multi-key.ts";
import { newNodeClient, FkanbanError, type NodeClient, type Verbose } from "../client.ts";
import { existsSync, readFileSync } from "node:fs";
import { fkanbanInvocation, mcpAddCommand } from "../mcp/register.ts";
import { DEFAULT_BOARD_SLUG, DEFAULT_COLUMNS } from "../schemas.ts";
import { CONFIG_VERSION, ConfigInvalidError, defaultConfigPath, resolveSocketPath, tryReadConfig,
  writeConfig, schemaHashFor, type Config } from "../config.ts";
import { boardToFields, findBoard, nowIso, type Board } from "../record.ts";

export const DEFAULT_NODE_URL = "http://127.0.0.1";
export type InitOptions = {
  nodeUrl?: string;
  nodeSocketPath?: string;
  configPath?: string;
  verbose?: Verbose;
  print?: (line: string) => void;
};
export type InitResult = { config: Config };

export async function seedDefaultBoard(node: NodeClient, config: Config, print: (line: string) => void): Promise<Board> {
  requireMultiKey(config);
  const existing = await findBoard(node, config, DEFAULT_BOARD_SLUG);
  if (existing) {
    print(`        board "${DEFAULT_BOARD_SLUG}" already exists`);
    return existing;
  }
  const now = nowIso();
  const board: Board = { slug: DEFAULT_BOARD_SLUG, title: "Default board", body: "",
    columns: [...DEFAULT_COLUMNS], created_at: now, updated_at: now };
  await node.createRecord({ schemaHash: schemaHashFor("board", config), keyHash: board.slug, fields: boardToFields(board) });
  print(`        created board "${DEFAULT_BOARD_SLUG}" with columns ${DEFAULT_COLUMNS.join(", ")}`);
  return board;
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const print = opts.print ?? console.log;
  const configPath = opts.configPath ?? defaultConfigPath();
  const priorConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
  // A config from before the app API pinned schema hashes. Init rewrites it with exact names.
  let existing: Config | null = null;
  try { existing = tryReadConfig(configPath); } catch (error) {
    if (!(error instanceof ConfigInvalidError)) throw error;
    print(`        replacing the config at ${configPath}: ${error.message}`);
  }
  if (existing) requireMultiKey(existing);
  assertSafePrimaryConfigRepoint({ existing, requestedNodeSocketPath: opts.nodeSocketPath, configPath,
    hasExplicitConfigPath: opts.configPath !== undefined || Boolean(process.env.KANBAN_CONFIG || process.env.FKANBAN_CONFIG) });
  const nodeUrl = opts.nodeUrl ?? existing?.nodeUrl ?? DEFAULT_NODE_URL;
  const nodeSocketPath = opts.nodeSocketPath ?? existing?.nodeSocketPath;
  const socketPath = resolveSocketPath({ nodeSocketPath });
  print(`[1/3] pin the owned schemas (placed by \`lastdb app install kanban\`); app socket ${socketPath}`);
  const config = syncOwnedModel({ configVersion: CONFIG_VERSION, nodeUrl,
    ...(nodeSocketPath ? { nodeSocketPath } : {}) }, existing);
  const node = newNodeClient({ baseUrl: nodeUrl, verbose: opts.verbose, socketPath });
  print("[2/3] check that the node serves the Board schema to this app");
  await node.listRecordKeys!(schemaHashFor("board", config), { limit: 1 });
  writeConfig(config, configPath, priorConfig);
  print("[3/3] ensure the default board");
  await seedDefaultBoard(node, config, print);
  printNextSteps(print, existing === null);
  return { config };
}

export function assertSafePrimaryConfigRepoint(args: {
  existing: Config | null;
  requestedNodeSocketPath: string | undefined;
  configPath: string;
  hasExplicitConfigPath: boolean;
}): void {
  const { existing, requestedNodeSocketPath, configPath, hasExplicitConfigPath } = args;
  if (!existing || !requestedNodeSocketPath) return;
  if (hasExplicitConfigPath) return;

  const currentSocketPath = resolveSocketPath({ nodeSocketPath: existing.nodeSocketPath });
  const requestedSocketPath = resolveSocketPath({ nodeSocketPath: requestedNodeSocketPath });
  if (requestedSocketPath === currentSocketPath) return;

  throw new FkanbanError({
    code: "unsafe_primary_config_repoint",
    message:
      `Refusing to rewrite primary config ${configPath} from socket ` +
      `${currentSocketPath} to ${requestedSocketPath}.`,
    hint:
      "Use KANBAN_CONFIG or FKANBAN_CONFIG to write an alternate config for " +
      "a separate init, or re-run against the configured socket.",
  });
}

export function printNextSteps(
  print: (line: string) => void,
  firstTimeSetup: boolean,
  invocation: string = fkanbanInvocation(),
): void {
  if (firstTimeSetup) {
    // Align the trailing `#` comments to a common column for readability; the
    // `add` line is the longest, so pad the others to match it.
    const listCmd = `${invocation} list`;
    const addCmd = `${invocation} add my-first-card --title "..."`;
    const col = Math.max(listCmd.length, addCmd.length) + 3;
    print("");
    print("Next steps:");
    print(`  ${listCmd.padEnd(col)}# see your board`);
    print(`  ${addCmd.padEnd(col)}# add a card`);
    print(`  ${mcpAddCommand()}   # register the MCP server`);
  } else {
    print("");
    print(`Already initialized — run \`${invocation} list\` to see your board.`);
  }
}
