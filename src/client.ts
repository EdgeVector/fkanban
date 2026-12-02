import { applicationAliasProfiles } from "./canonical-vocabulary.ts";
import { ownedSchemas, wireSchemaName } from "./multi-key.ts";
import { fieldAliasTransport, type FieldAliasProfiles } from "./field-alias-transport.ts";
import type { SchemaDefinition } from "./schemas.ts";
// Typed wrappers for the LastDB node.
//
// Kanban is a restricted app. The launcher starts it with LASTDB_SOCKET_PATH set to the
// app socket and LASTDB_APP set to the app id, and the node serves it only the
// app API: `POST /v1/read` and `POST /v1/write`, for the schemas that
// `lastdb-app.json` declares in its `access` block. Kanban builds no socket path.
// All errors flow through a single mapper so each failure mode maps to one
// actionable message.
//
// The installer places the schemas from the manifest. Kanban does not declare
// schemas, read identity, or call any owner-socket route.

import { existsSync } from "node:fs";

import {
  AppApiError,
  LastDbClient,
  NodeTooOldError,
  PermissionDeniedError,
  RequestRejectedError,
  TransportError,
  UnexpectedResponseError,
  type Range as SdkRange,
  type ReadItem,
  type ReadResult,
  type Record as SdkRecord,
  type Transport as SdkTransport,
  type WriteItem,
} from "@lastdb/app-sdk";

import { isMalformedQuery, recordNodeRejection } from "./diagnostics.ts";

export type Verbose = (msg: string) => void;
const noopVerbose: Verbose = () => {};

// A non-verbose, always-visible warning line (distinct from `verbose`, which is
// gated behind --verbose). Used to surface an attestation skip the moment it
// happens, so a user isn't blind to it before the owner verb 403s. Defaults to
// a no-op so library callers stay silent unless they opt in.
export type Warn = (msg: string) => void;

export class FkanbanError extends Error {
  readonly code: string;
  readonly hint?: string;
  override readonly cause?: unknown;
  constructor(opts: { code: string; message: string; hint?: string; cause?: unknown }) {
    super(opts.message);
    this.name = "FkanbanError";
    this.code = opts.code;
    this.hint = opts.hint;
    this.cause = opts.cause;
  }
}

export type QueryRow = {
  fields: Record<string, unknown>;
  key: { hash: string | null; range: string | null };
  /** The revision a replace or delete must name. Present on every record the app API returns. */
  revision?: string;
};

export type QueryResponse = {
  ok: boolean;
  results: QueryRow[];
  total_count?: number;
  returned_count?: number;
};

export type RecordKey = {
  hash: string;
  range: string | null;
};

export type ListRecordKeysPage = {
  schema: string;
  keys: RecordKey[];
  has_more: boolean;
  next_cursor: string | null;
  truncated: boolean;
};

export type AppSearchOptions = {
  k?: number;
};

export type AppSearchHit = {
  key_value: { hash: string | null; range: string | null };
  fields: Record<string, unknown>;
  metadata?: unknown;
  schema_name: string;
  schema_display_name: string;
  score: number;
};

export type CasExpectation =
  | { type: "absent"; field: string }
  | { type: "value"; field: string; value: string | string[] | number | boolean | null };

const KANBAN_APP_ID = "kanban";

// `X-LastDB-Client` ops-attribution labels. Real board work carries the plain
// label; each DIAGNOSTIC entrypoint carries its own so `lastdb ops` can rank
// them separately. See nodeHeaders() for the measurement that made this a
// correctness concern for the instrument rather than a cosmetic one.
export const DEFAULT_OPS_LABEL = "kanban";
// `kanban doctor` — write-probes five schemas (create+delete of one slug) and
// runs the projection parity sweeps. Both are synthetic.
export const DOCTOR_OPS_LABEL = "kanban-doctor";
// `kanban groom parity-check` — read-only, but 24 partition queries per board
// per index, and it runs daily from a routine. Kept as its own constant rather
// than folded into GROOM_OPS_LABEL below because it shipped first and brain
// records cite this exact string.
export const PARITY_OPS_LABEL = "kanban-parity";

/**
 * Ops label for a `kanban groom <sub>` maintenance sweep.
 *
 * ## Why every groom subcommand needs one, not just the read-only sweep
 *
 * When `parity-check` was labelled, the other nine groom subcommands were left
 * on the plain label deliberately: they "repair real board state", so their
 * writes are real board writes. That reasoning does not survive contact with
 * the thing the label exists for. The stated purpose is that `client=kanban` in
 * `lastdb ops` means *traffic a user actually caused* — and a repair sweep is
 * not that. It is a routine or an agent doing upkeep, at a volume and shape no
 * user produces.
 *
 * Measured on the live primary 2026-08-05, during one
 * `groom board-cards-heal --apply`:
 *
 *   client=kanban kind=mutation schema=board_cards
 *     count=686 avg=9408ms max=36692ms   <- ALL of it one heal process (pid 1563)
 *
 * A real `move` measured 300-400ms on an idle board in the same week. An
 * operator reading that bucket concludes "board writes take 9.4 seconds", and
 * there is nothing in the table to tell them otherwise — the sweep and the user
 * share a name. This is the same misreading `kanban-doctor` was minted to stop,
 * one layer out, and it is the sixth time this repo has produced a measurement
 * that could not name its own author.
 *
 * So the rule is the general one: the whole `groom` tree is maintenance, and
 * maintenance identifies itself. Per-subcommand rather than one blanket
 * `kanban-groom`, because the sweeps have nothing in common by cost —
 * `board-cards-heal` emitted 686 heavy writes above while `archive-done` issues
 * a handful of deletes — and "name the offender" is the entire point.
 */
export function groomOpsLabel(sub: string): string {
  return sub === "parity-check" ? PARITY_OPS_LABEL : `kanban-groom-${sub}`;
}

// The `filter` of `queryAll`: exact key shapes. `HashKey` is the primary-key point read.
// Callers that need HashRangeKeys / HashRangePrefix cast through `as QueryFilter`.
// The client turns each shape into one `/v1/read` item.
export type QueryFilter = Record<string, string>;

// Every request gets a deadline so a contended node can never hang the CLI
// (an unbounded `add` is what used to orphan backgrounded processes).
const DEFAULT_TIMEOUT_MS = 30_000;

function defaultTimeoutMs(): number {
  const raw = process.env.FKANBAN_HTTP_TIMEOUT_MS;
  const n = raw === undefined ? NaN : parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS;
}

// Transient backpressure (HTTP 503 "node is busy") is self-resolving: a busy
// node sheds load and *rejects* the request (so it was never applied) while
// literally telling you to retry. fkanban retries such a 503 a bounded number
// of times with backoff before surfacing an accurate "overloaded, re-run"
// error. Retry is safe for both reads (pure) and writes (upserts keyed by
// slug, and a rejected request can neither double-apply nor corrupt).
const BUSY_RETRY_MAX = 3;
// Exponential backoff schedule (ms) used when the node gives no explicit
// "retry after Ns" hint. Index i is the wait BEFORE attempt i+1.
const BUSY_BACKOFF_MS = [250, 500, 1000];
// Cap on any single honored "retry after" hint, so a misbehaving hint can't
// make a command hang. The per-request deadline still governs each attempt.
const BUSY_RETRY_AFTER_CAP_MS = 5_000;
const SOCKET_CONNECT_RETRY_MAX = 3;
const SOCKET_CONNECT_BACKOFF_MS = [100, 250, 500];

// The client's OWN deadline expiring is backpressure too — one notch worse than
// the 503 above, because the node was too busy to get any reply out at all.
// Retrying the polite "I'm busy" 503 while treating silence as fatal means the
// client tolerates overload LESS the worse the overload gets, which is
// backwards; the workspace operating rule already says "node did not respond
// within Nms" means BUSY, not down.
//
// Bounded at ONE re-send, deliberately. Every attempt costs a full deadline
// (30s by default), so this trades a command's worst case from 1x to 2x the
// deadline. It buys back the case it can actually win — a single unlucky
// request behind a momentary queue, which today fails an entire multi-read
// command — and does NOT pretend to ride out a sustained load storm, which no
// sub-second backoff can. Re-sending once is still strictly cheaper than the
// operator re-running the whole command, which repeats every other read too.
const TIMEOUT_RETRY_MAX = 1;
const TIMEOUT_BACKOFF_MS = 500;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isServiceTimeout(err: unknown): boolean {
  return err instanceof FkanbanError && err.code === "service_timeout";
}

/**
 * True when a request is provably side-effect-free, i.e. safe to re-send after
 * the deadline expired with no reply.
 *
 * This is the line a timeout retry MUST respect, and it is why timeouts cannot
 * simply reuse the 503 policy. A busy-503 is proof the node REJECTED the
 * request, so it provably never applied — safe to re-send for reads and writes
 * alike. A deadline expiry proves nothing at all: the request may still be in
 * flight and may still land. Re-sending a mutation on that evidence is how a
 * retry turns into a double-apply.
 *
 * So writes (`/v1/write`) surface their timeout unretried and the error's
 * hint points the operator at re-running the command — which re-reads state
 * first — rather than the client silently re-sending behind their back.
 */
function isSideEffectFreeRequest(method: string, path: string): boolean {
  if (method === "GET") return true;
  return path === "/v1/read";
}

/**
 * Run `doFetch`, re-sending it once if the client's deadline expires and the
 * request is side-effect-free. Any other error, and any write, propagates
 * unchanged on the first attempt.
 */
async function withTimeoutRetry<T>(
  doFetch: () => Promise<T>,
  retryable: boolean,
  verbose: Verbose,
  label: string,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await doFetch();
    } catch (err) {
      if (!retryable || attempt >= TIMEOUT_RETRY_MAX || !isServiceTimeout(err)) throw err;
      const wait = TIMEOUT_BACKOFF_MS + Math.floor(Math.random() * 100);
      verbose(
        `node: no reply within the deadline on ${label} — ` +
          `retry ${attempt + 1}/${TIMEOUT_RETRY_MAX} after ${wait}ms`,
      );
      await sleep(wait);
    }
  }
}

// True when a node response is transient backpressure we should retry: a 503
// whose error/message clearly signals overload ("busy", "too many concurrent",
// "overloaded", or a "retry after" directive). Deliberately conservative — only
// clearly-transient signals retry. `node_not_provisioned` is a non-transient
// 503 (the node isn't set up; retrying never helps) and is explicitly excluded.
function isTransientBusy(status: number, body: unknown): boolean {
  if (status !== 503) return false;
  const errCode = bodyError(body);
  if (errCode === "node_not_provisioned") return false;
  const haystack = `${errCode ?? ""} ${bodyMessage(body) ?? ""}`.toLowerCase();
  return (
    haystack.includes("busy") ||
    haystack.includes("too many concurrent") ||
    haystack.includes("overloaded") ||
    haystack.includes("retry after")
  );
}

// If the node's message carries a "retry after Ns" directive, return that wait
// in ms (capped). Otherwise null — the caller falls back to the backoff table.
function retryAfterHintMs(body: unknown): number | null {
  const text = `${bodyError(body) ?? ""} ${bodyMessage(body) ?? ""}`;
  const m = text.match(/retry after\s+(\d+(?:\.\d+)?)\s*s/i);
  if (!m) return null;
  const secs = parseFloat(m[1]!);
  if (!Number.isFinite(secs) || secs <= 0) return null;
  return Math.min(secs * 1000, BUSY_RETRY_AFTER_CAP_MS);
}

// The wait before retry attempt `attempt` (1-based): honor the node's own
// "retry after" hint when present (capped), else the exponential table, plus a
// little jitter so concurrent clients don't re-stampede in lockstep.
function busyBackoffMs(attempt: number, body: unknown): number {
  const hinted = retryAfterHintMs(body);
  const base = hinted ?? BUSY_BACKOFF_MS[Math.min(attempt - 1, BUSY_BACKOFF_MS.length - 1)]!;
  return base + Math.floor(Math.random() * 100);
}

/** A range of a field marked as an alternate key. `hash` is the field's value as text. */
export type ViaRange = { hash?: string; prefix?: unknown[]; start?: unknown[]; end?: unknown[] };

export type RecordWrite = {
  schemaHash: string;
  fields: Record<string, unknown>;
  keyHash: string;
  /** HashRange range component; omit/null for Hash schemas. */
  rangeKey?: string | null;
  /** A guard the stored record must meet. A mismatch is a `cas_conflict`. */
  expected?: CasExpectation;
  /** Every write of the app API is on disk when it is acknowledged. Kept so callers need no change. */
  durability?: "durable";
};

export type NodeClient = {
  baseUrl: string;
  createRecord(opts: RecordWrite): Promise<void>;
  updateRecord(opts: RecordWrite): Promise<void>;
  deleteRecord(opts: { schemaHash: string; keyHash: string; rangeKey?: string | null }): Promise<void>;
  /** One atomic write of several records. Every `expected` is checked against the records as read. */
  updateRecords?(rows: RecordWrite[]): Promise<void>;
  deleteRecords?(rows: Array<{
    schemaHash: string;
    keyHash: string;
    rangeKey?: string | null;
  }>): Promise<void>;
  /** One page of the primary keys of a schema, without field values. */
  listRecordKeys?(schemaHash: string, opts?: { limit?: number; cursor?: string | null }): Promise<ListRecordKeysPage>;
  /** Records by exact key, or by the primary range of a HashRange schema. Rows hold the requested fields. */
  queryAll(opts: { schemaHash: string; fields: string[]; filter?: QueryFilter; rawKeyEvidence?: boolean }): Promise<QueryResponse>;
  /** One page of a read through a field the schema marks as an alternate key. `via` is the canonical field name. */
  readVia?(opts: {
    schemaHash: string;
    via: string;
    range: ViaRange;
    limit?: number;
    cursor?: string;
  }): Promise<{ rows: QueryRow[]; nextCursor: string | null }>;
  /** Semantic search is not part of the restricted app socket. Kept for the card-search fallback. */
  search?(query: string, opts?: AppSearchOptions): Promise<AppSearchHit[]>;
  /** Which socket the requests take right now. `socketPath` is the app socket the launcher passed. */
  nodeTransport(): { transport: "socket" | "unavailable"; socketPath?: string };
};

const APP_READ_BATCH = 64;
// A write list of up to 32 mutations is a safe batch; a longer list is sent in chunks.
export const APP_WRITE_BATCH = 32;
// The node waits up to 10 seconds for a fill, so a few attempts cover a long one.
const ALTERNATE_KEY_FILLING_ATTEMPTS = 12;
const WRITE_CONFLICT_ATTEMPTS = 5;
const QUERY_PAGE_LIMIT = 1000;

function isKeyFilling(problem: unknown): boolean {
  const text = problem instanceof Error ? problem.message
    : problem && typeof problem === "object" && "message" in problem ? String((problem as { message: unknown }).message)
    : "";
  return text.includes("alternate key filling");
}

type OwnedSchemaInfo = { definition: SchemaDefinition; integerFields: string[] };

let ownedByWireName: Map<string, OwnedSchemaInfo> | undefined;
function ownedInfo(wire: string): OwnedSchemaInfo | undefined {
  ownedByWireName ??= new Map(ownedSchemas().map(({ schema }) => [
    wireSchemaName(schema.name),
    {
      definition: schema,
      integerFields: Object.entries(schema.field_types).filter(([, type]) => type === "Integer").map(([field]) => field),
    },
  ] as const));
  return ownedByWireName.get(wire);
}

/** A saved hash pin cannot name a schema on the app API. The pins are `kanban/<Name>`. */
function wireName(schemaHash: string): string {
  const name = schemaHash.trim();
  if (name.length === 0 || /^[a-f0-9]{64}$/.test(name)) {
    throw new FkanbanError({
      code: "schema_name_required",
      message: "Kanban needs the exact schema name (kanban/<Name>). A saved hash pin cannot be used on the app API.",
      hint: "Run `kanban init` so the config stores kanban/<Name> for each schema.",
    });
  }
  return wireSchemaName(name);
}

/** Integer fields cross the wire as numbers. The app keeps them as decimal text. */
function toWireFields(info: OwnedSchemaInfo | undefined, fields: Record<string, unknown>): Record<string, unknown> {
  if (!info || info.integerFields.length === 0) return fields;
  const out = { ...fields };
  for (const name of info.integerFields) {
    const value = out[name];
    if (value === undefined || value === null || value === "") {
      delete out[name];
      continue;
    }
    const n = typeof value === "number" ? value : Number(String(value).trim());
    if (!Number.isSafeInteger(n) || (typeof value === "string" && String(n) !== value.trim())) {
      throw new FkanbanError({
        code: "invalid_integer_field",
        message: `${name} must be an integer (got ${JSON.stringify(value)}).`,
        hint: "Positions are integers. Use a whole number.",
      });
    }
    out[name] = n;
  }
  return out;
}

function fromWireFields(info: OwnedSchemaInfo | undefined, fields: Record<string, unknown>): Record<string, unknown> {
  if (!info || info.integerFields.length === 0) return fields;
  const out = { ...fields };
  for (const name of info.integerFields) {
    if (typeof out[name] === "number") out[name] = String(out[name]);
  }
  return out;
}

function projectRecord(fields: Record<string, unknown>, requested: readonly string[]): Record<string, unknown> {
  if (requested.length === 0) return fields;
  const out: Record<string, unknown> = {};
  for (const name of requested) {
    if (Object.hasOwn(fields, name)) out[name] = fields[name];
  }
  return out;
}

function textCursor(value: string | null | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readProblem(result: ReadResult): { code: string; message: string } | null {
  if ("error" in result) {
    return { code: result.error.code, message: result.error.message || "LastDB refused the read." };
  }
  return null;
}

function namedFilter(filter: object): string | null {
  const value = filter as Record<string, unknown>;
  for (const name of ["HashKey", "HashKeys", "HashRangeKey", "HashRangeKeys", "HashRangePrefix", "HashRangeRange"]) {
    if (value[name] !== undefined) return name;
  }
  return null;
}

function invalidQuery(message: string): never {
  throw new FkanbanError({ code: "invalid_query", message });
}

function asKey(value: unknown): { hash: string; range: string | null } | null {
  if (Array.isArray(value)) {
    const hash = value[0];
    const range = value[1];
    if (typeof hash !== "string" || hash.length === 0) return null;
    if (range === undefined || range === null || range === "") return { hash, range: null };
    if (typeof range !== "string") return null;
    return { hash, range };
  }
  if (!value || typeof value !== "object") return null;
  const body = value as Record<string, unknown>;
  if (typeof body.hash !== "string" || body.hash.length === 0) return null;
  if (body.range === undefined || body.range === null || body.range === "") return { hash: body.hash, range: null };
  if (typeof body.range !== "string") return null;
  return { hash: body.hash, range: body.range };
}

function pointRead(schema: string, hash: string, range: string | null): ReadItem {
  return { schema, key: { hash, range }, limit: 2 };
}

/** The range of a read through a marked field. Prefix and bounds are different forms. */
function viaRangeSpec(range: ViaRange): SdkRange {
  const out: Record<string, unknown> = {};
  if (range.hash !== undefined && range.hash.length > 0) out.hash = range.hash;
  if (range.prefix && range.prefix.length > 0) {
    out.prefix = range.prefix;
  } else {
    if (range.start && range.start.length > 0) out.start = range.start;
    if (range.end && range.end.length > 0) out.end = range.end;
  }
  return out as unknown as SdkRange;
}

type Plan =
  | { mode: "points"; reads: ReadItem[] }
  | { mode: "range"; read: ReadItem };

function planFilter(wire: string, info: OwnedSchemaInfo | undefined, filter: Record<string, unknown>): Plan {
  const kind = namedFilter(filter);
  const hashRange = info?.definition.schema_type === "HashRange";
  if (kind === "HashKey") {
    const hash = filter.HashKey;
    if (typeof hash !== "string" || hash.length === 0) invalidQuery("HashKey needs a non-empty hash.");
    if (hashRange) return { mode: "range", read: { schema: wire, range: { hash } } };
    return { mode: "points", reads: [pointRead(wire, hash, null)] };
  }
  if (kind === "HashKeys") {
    const listed = filter.HashKeys;
    if (!Array.isArray(listed)) invalidQuery("HashKeys needs a list of hashes.");
    const hashes: string[] = [];
    for (const hash of listed) {
      if (typeof hash !== "string" || hash.length === 0) invalidQuery("HashKeys needs a list of hashes.");
      hashes.push(hash);
    }
    return { mode: "points", reads: hashes.map((hash) => pointRead(wire, hash, null)) };
  }
  if (kind === "HashRangeKey") {
    const key = asKey(filter.HashRangeKey);
    if (key === null) invalidQuery("HashRangeKey needs a hash and a range.");
    return { mode: "points", reads: [pointRead(wire, key.hash, key.range)] };
  }
  if (kind === "HashRangeKeys") {
    const items = filter.HashRangeKeys;
    if (!Array.isArray(items)) invalidQuery("HashRangeKeys needs a list of keys.");
    const reads: ReadItem[] = [];
    for (const item of items) {
      const key = asKey(item);
      if (key === null) invalidQuery("HashRangeKeys needs pairs of hash and range.");
      reads.push(pointRead(wire, key.hash, key.range));
    }
    return { mode: "points", reads };
  }
  if (kind === "HashRangePrefix" || kind === "HashRangeRange") {
    const raw = filter[kind];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalidQuery(`${kind} needs a hash.`);
    const body = raw as Record<string, unknown>;
    const hash = body.hash;
    if (typeof hash !== "string" || hash.length === 0) invalidQuery(`${kind} needs a hash.`);
    if (kind === "HashRangePrefix") {
      const prefix = typeof body.prefix === "string" ? body.prefix : "";
      return { mode: "range", read: { schema: wire, range: prefix ? { hash, prefix } : { hash } } };
    }
    const start = typeof body.start === "string" ? body.start : "";
    const end = typeof body.end === "string" ? body.end : "";
    return { mode: "range", read: { schema: wire, range: start || end ? { hash, start, end } : { hash } } };
  }
  return invalidQuery("The query filter is not a key or a range.");
}

type WriteRow = {
  schemaHash: string;
  keyHash: string;
  rangeKey?: string | null;
  fields: Record<string, unknown>;
  mutationType: "create" | "update" | "delete";
  expected?: CasExpectation;
};

type Preimage = { fields: Record<string, unknown>; revision: string };

export function newNodeClient(opts: {
  baseUrl: string;
  verbose?: Verbose;
  warn?: Warn;
  timeoutMs?: number;
  /** The app socket the launcher passed in LASTDB_SOCKET_PATH (see `resolveSocketPath`). */
  socketPath?: string;
  // The `X-LastDB-Client` ops-attribution label. Defaults to DEFAULT_OPS_LABEL.
  // Diagnostic commands override it so their synthetic traffic is not pooled
  // with real board work in `lastdb ops`.
  opsLabel?: string;
}): NodeClient {
  const fieldProfiles: FieldAliasProfiles = applicationAliasProfiles();
  const url = stripTrailingSlash(opts.baseUrl);
  const verbose = opts.verbose ?? noopVerbose;
  const timeoutMs = opts.timeoutMs;
  const socketPath = opts.socketPath;
  const opsLabel = opts.opsLabel ?? DEFAULT_OPS_LABEL;

  const nodeHeaders = (): Record<string, string> => {
    // X-LastDB-Client is a best-effort ops label (not a security boundary).
    // Mini request telemetry ranks worst offenders by this header. It must
    // distinguish REAL board work from DIAGNOSTIC traffic.
    return { "X-LastDB-Client": opsLabel };
  };

  const rawTransport: SdkTransport = {
    target: socketPath ? `unix:${socketPath}` : url,
    async send(
      method: "GET" | "POST",
      path: string,
      options: { headers?: Record<string, string>; body?: unknown } = {},
    ): Promise<{ status: number; body: unknown }> {
      const sendOnce = async () => {
        const { res, readBody } = await verboseFetch({
          baseUrl: url,
          path,
          method,
          body: options.body,
          verbose,
          service: "node",
          headers: { ...nodeHeaders(), ...(options.headers ?? {}) },
          timeoutMs,
          socketPath,
        });
        const parsed = await readBody();
        return { status: res.status, body: parsed };
      };
      // A deadline expiry on a read is backpressure, not a verdict: re-send it once.
      // Writes are excluded: a timed-out write may still land.
      const doFetch = () =>
        withTimeoutRetry(sendOnce, isSideEffectFreeRequest(method, path), verbose, `${method} ${path}`);
      let result = await doFetch();
      for (
        let attempt = 1;
        attempt <= BUSY_RETRY_MAX && isTransientBusy(result.status, result.body);
        attempt++
      ) {
        const wait = busyBackoffMs(attempt, result.body);
        verbose(
          `node: transient 503 backpressure (${bodyError(result.body) ?? "busy"}) — ` +
            `retry ${attempt}/${BUSY_RETRY_MAX} after ${wait}ms`,
        );
        await sleep(wait);
        result = await doFetch();
      }
      return result;
    },
  };

  const sdk = new LastDbClient(KANBAN_APP_ID, fieldAliasTransport(rawTransport, fieldProfiles));

  const sdkRead = async (reads: ReadItem[]): Promise<ReadResult[]> => {
    if (reads.length === 0) return [];
    const out: ReadResult[] = [];
    for (let start = 0; start < reads.length; start += APP_READ_BATCH) {
      const chunk = reads.slice(start, start + APP_READ_BATCH);
      let results: ReadResult[] = [];
      // A read through a field whose key LastDB is still filling waits on the
      // node, then is refused with a retryable answer. Send it again.
      for (let attempt = 1; ; attempt += 1) {
        try {
          results = await sdk.read(chunk);
        } catch (err) {
          if (attempt < ALTERNATE_KEY_FILLING_ATTEMPTS && isKeyFilling(err)) continue;
          throw mapSdkDataError(err, url, "POST", "/v1/read", socketPath);
        }
        if (attempt < ALTERNATE_KEY_FILLING_ATTEMPTS && results.some((result) => isKeyFilling(readProblem(result)))) continue;
        break;
      }
      if (results.length !== chunk.length) {
        throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned an incomplete read." });
      }
      out.push(...results);
    }
    return out;
  };

  const sdkWrite = async (mutations: WriteItem[]): Promise<void> => {
    for (let start = 0; start < mutations.length; start += APP_WRITE_BATCH) {
      const chunk = mutations.slice(start, start + APP_WRITE_BATCH);
      try {
        verbose(`→ NODE POST /v1/write count=${chunk.length}`);
        const written = await sdk.write(chunk);
        if (written.status !== "applied") {
          throw new FkanbanError({
            code: "write_pending",
            message: "LastDB did not apply the write directly. This app writes only to the personal database.",
          });
        }
        verbose(`← NODE POST /v1/write written=${written.written}`);
      } catch (err) {
        throw mapSdkDataError(err, url, "POST", "/v1/write", socketPath);
      }
    }
  };

  /** Not found for a record is an empty result. A missing schema is a setup error. */
  const takeRecords = (
    result: ReadResult, wire: string, fields: readonly string[],
  ): { rows: QueryRow[]; nextCursor: string | null } => {
    const problem = readProblem(result);
    if (problem) {
      if (problem.code === "not_found" && !/schema/i.test(problem.message)) return { rows: [], nextCursor: null };
      throw mapNodeError(problem.code === "not_found" ? 404 : 400,
        { error: { code: problem.code, message: problem.message } }, `/v1/read (${wire})`);
    }
    if (!("records" in result)) {
      throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned keys for a record read." });
    }
    const info = ownedInfo(wire);
    return {
      rows: result.records.map((record: SdkRecord): QueryRow => ({
        fields: projectRecord(fromWireFields(info, record.record as Record<string, unknown>), fields),
        key: { hash: record.key.hash, range: record.key.range },
        revision: record.revision,
      })),
      nextCursor: textCursor(result.next_cursor),
    };
  };

  const drainRange = async (read: ReadItem, wire: string, fields: string[]): Promise<QueryRow[]> => {
    const rows: QueryRow[] = [];
    const seen = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < QUERY_PAGE_LIMIT; page++) {
      const request: ReadItem = cursor ? { ...read, limit: 100, cursor } : { ...read, limit: 100 };
      const [result] = await sdkRead([request]);
      if (!result) throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned an incomplete read." });
      const taken = takeRecords(result, wire, fields);
      for (const row of taken.rows) {
        const id = recordDedupKey(row);
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
      }
      if (!taken.nextCursor) return rows;
      if (seenCursors.has(taken.nextCursor) || taken.rows.length === 0) {
        throw new FkanbanError({ code: "query_pagination_stalled", message: "LastDB repeated a read cursor." });
      }
      seenCursors.add(taken.nextCursor);
      cursor = taken.nextCursor;
    }
    throw new FkanbanError({ code: "query_pagination_incomplete", message: `The query exceeded ${QUERY_PAGE_LIMIT} pages.` });
  };

  /** The stored records of the rows' keys, one batched read. */
  const readPreimages = async (rows: WriteRow[]): Promise<Map<string, Preimage>> => {
    const found = new Map<string, Preimage>();
    const distinct = new Map<string, WriteRow>();
    for (const row of rows) distinct.set(coordinateId(row), row);
    const entries = [...distinct.entries()];
    const results = await sdkRead(entries.map(([, row]) =>
      pointRead(wireName(row.schemaHash), row.keyHash, row.rangeKey ? row.rangeKey : null)));
    entries.forEach(([id, row], index) => {
      const wire = wireName(row.schemaHash);
      const taken = takeRecords(results[index]!, wire, []);
      if (taken.rows.length > 1) {
        throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned more than one record for a key." });
      }
      const hit = taken.rows[0];
      if (!hit) return;
      if (!hit.revision) throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned a record with no revision." });
      found.set(id, { fields: hit.fields, revision: hit.revision });
    });
    return found;
  };

  const casConflict = (row: WriteRow, current: Preimage | undefined): FkanbanError => {
    const expected = row.expected!;
    const actual = current ? current.fields[expected.field] ?? null : null;
    return new FkanbanError({
      code: "cas_conflict",
      message: `The ${row.schemaHash} ${row.mutationType} precondition did not hold ` +
        `(${current ? "record present" : "record absent"}, ${expected.type} ${expected.field}).`,
      cause: { schema: row.schemaHash, field: expected.field, expected: expected.type === "value" ? expected.value : null, actual },
    });
  };

  /** Read the records, check each guard, merge the fields, and write one atomic list. */
  const writeRows = async (rows: WriteRow[]): Promise<void> => {
    if (rows.length === 0) return;
    for (let attempt = 1; ; attempt += 1) {
      const preimages = await readPreimages(rows);
      const planned = new Map<string, { row: WriteRow; fields: Record<string, unknown>; deleting: boolean }>();
      for (const row of rows) {
        const id = coordinateId(row);
        const current = preimages.get(id);
        // Each guard is checked against the record as read, not against this list's earlier fields.
        if (row.expected?.type === "absent" && current?.fields[row.expected.field] != null) throw casConflict(row, current);
        if (row.expected?.type === "value" && !sameValue(current?.fields[row.expected.field], row.expected.value)) throw casConflict(row, current);
        const previous = planned.get(id);
        if (previous && (previous.deleting || row.mutationType === "delete")) {
          throw new FkanbanError({ code: "invalid_write_batch", message: "A delete cannot share a key with another write in one batch." });
        }
        if (row.mutationType === "delete") {
          planned.set(id, { row, fields: {}, deleting: true });
        } else {
          planned.set(id, { row: previous?.row ?? row, fields: { ...(previous?.fields ?? current?.fields ?? {}), ...row.fields }, deleting: false });
        }
      }
      const mutations: WriteItem[] = [];
      for (const [id, item] of planned) {
        const current = preimages.get(id);
        const wire = wireName(item.row.schemaHash);
        const key = { hash: item.row.keyHash, range: item.row.rangeKey ? item.row.rangeKey : null };
        if (item.deleting) {
          if (current) mutations.push({ op: "delete", schema: wire, key, revision: current.revision });
          continue;
        }
        const record = toWireFields(ownedInfo(wire), item.fields) as WriteItem extends { record: infer R } ? R : never;
        mutations.push(current
          ? { op: "replace", schema: wire, key, revision: current.revision, record }
          : { op: "create", schema: wire, key, record });
      }
      try {
        await sdkWrite(mutations);
        return;
      } catch (err) {
        // Another writer changed a record between the read and the write. Read again and merge again.
        if (attempt < WRITE_CONFLICT_ATTEMPTS && err instanceof FkanbanError && err.code === "cas_conflict"
            && isWriteConflict(err)) {
          await sleep(25 * attempt + Math.floor(Math.random() * 50));
          continue;
        }
        throw err;
      }
    }
  };

  const queryRows = async (
    { schemaHash, fields, filter, rawKeyEvidence }: { schemaHash: string; fields: string[]; filter?: QueryFilter; rawKeyEvidence?: boolean },
  ): Promise<QueryResponse> => {
    const wire = wireName(schemaHash);
    if (!filter) {
      throw new FkanbanError({
        code: "full_scan_not_allowed",
        message: `queryAll on schema ${wire} has no key filter. Name a key, a range, or list the keys first.`,
      });
    }
    if (rawKeyEvidence) {
      // Only a bounded known-key read may serve as raw key evidence.
      const keys = (filter as unknown as { HashRangeKeys?: unknown })?.HashRangeKeys;
      if (!Array.isArray(keys) || !keys.length || keys.length > 256
          || keys.some((k) => !Array.isArray(k) || k.length !== 2 || typeof k[0] !== "string" || !k[0] || k[1] !== "")) {
        throw new FkanbanError({ code: "guarded_read_scope", message: "Raw key evidence requires at most 256 exact canonical HashRangeKeys." });
      }
    }
    const plan = planFilter(wire, ownedInfo(wire), filter as Record<string, unknown>);
    let rows: QueryRow[];
    if (plan.mode === "points") {
      const results = await sdkRead(plan.reads);
      rows = [];
      const seen = new Set<string>();
      for (const result of results) {
        const taken = takeRecords(result, wire, fields);
        if (taken.rows.length > 1) {
          throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned more than one record for a key." });
        }
        for (const row of taken.rows) {
          const id = recordDedupKey(row);
          if (seen.has(id)) continue;
          seen.add(id);
          rows.push(row);
        }
      }
    } else {
      rows = await drainRange(plan.read, wire, fields);
    }
    return { ok: true, results: rows, total_count: rows.length, returned_count: rows.length };
  };

  return {
    baseUrl: url,
    async createRecord({ schemaHash, fields, keyHash, rangeKey, expected }) {
      await writeRows([{ schemaHash, fields, keyHash, rangeKey, expected, mutationType: "create" }]);
    },
    async updateRecord({ schemaHash, fields, keyHash, rangeKey, expected }) {
      await writeRows([{ schemaHash, fields, keyHash, rangeKey, expected, mutationType: "update" }]);
    },
    async deleteRecord({ schemaHash, keyHash, rangeKey }) {
      await writeRows([{ schemaHash, fields: {}, keyHash, rangeKey, mutationType: "delete" }]);
    },
    async updateRecords(rows) {
      await writeRows(rows.map((row) => ({
        schemaHash: row.schemaHash, fields: row.fields, keyHash: row.keyHash, rangeKey: row.rangeKey,
        expected: row.expected, mutationType: "update" as const,
      })));
    },
    async deleteRecords(rows) {
      await writeRows(rows.map((row) => ({
        schemaHash: row.schemaHash, fields: {}, keyHash: row.keyHash, rangeKey: row.rangeKey, mutationType: "delete" as const,
      })));
    },
    async listRecordKeys(schemaHash, listOpts = {}) {
      const wire = wireName(schemaHash);
      const limit = Math.max(1, Math.min(1000, Math.trunc(listOpts.limit ?? 1000)));
      const [result] = await sdkRead([{
        schema: wire, keys_only: true, limit, ...(listOpts.cursor ? { cursor: listOpts.cursor } : {}),
      }]);
      if (!result) throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned an incomplete key page." });
      const problem = readProblem(result);
      if (problem) {
        if (problem.code === "not_found" && !/schema/i.test(problem.message)) {
          return { schema: wire, keys: [], has_more: false, next_cursor: null, truncated: false };
        }
        throw mapNodeError(problem.code === "not_found" ? 404 : 400,
          { error: { code: problem.code, message: problem.message } }, `/v1/read (${wire})`);
      }
      if (!("keys" in result)) {
        throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned records for a keys-only read." });
      }
      const keys: RecordKey[] = result.keys.map((key, index) => {
        if (typeof key.hash !== "string" || key.hash.length === 0) {
          throw new FkanbanError({ code: "record_read_incomplete", message: `LastDB returned an invalid key at index ${index} for schema ${wire}.` });
        }
        return { hash: key.hash, range: typeof key.range === "string" && key.range.length > 0 ? key.range : null };
      });
      const next = textCursor(result.next_cursor);
      return { schema: wire, keys, has_more: next !== null, next_cursor: next, truncated: false };
    },
    async queryAll(request) {
      try {
        return await queryRows(request);
      } catch (err) {
        // The ONE place every kanban read can be seen refused. A 400 here means
        // the node understood us and rejected the query WE built, the only
        // failure class in this file that is a bug on this side. It is
        // recorded with the request shape before the error continues on
        // untouched. `await` above is load-bearing: the catch must be on the stack.
        if (isMalformedQuery(err)) {
          recordNodeRejection({
            code: String((err as { code?: unknown }).code),
            message: err instanceof Error ? err.message : String(err),
            schema: request.schemaHash,
            fields: [...request.fields],
            ...(request.filter !== undefined ? { filter: request.filter } : {}),
          });
        }
        throw err;
      }
    },
    async readVia({ schemaHash, via, range, limit, cursor }) {
      const wire = wireName(schemaHash);
      const [result] = await sdkRead([{
        schema: wire, via, range: viaRangeSpec(range),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      }]);
      if (!result) throw new FkanbanError({ code: "record_read_incomplete", message: "LastDB returned an incomplete read." });
      return takeRecords(result, wire, []);
    },
    nodeTransport() {
      const live = socketPath !== undefined && socketPath.length > 0 && existsSync(socketPath);
      return live ? { transport: "socket", socketPath } : { transport: "unavailable", socketPath };
    },
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === "object" && a !== null && JSON.stringify(a) === JSON.stringify(b));
}

function coordinateId(row: { schemaHash: string; keyHash: string; rangeKey?: string | null }): string {
  return JSON.stringify([wireName(row.schemaHash), row.keyHash, row.rangeKey ? row.rangeKey : null]);
}

/** A 409 from the node (a record changed since it was read), not a guard that failed here. */
function isWriteConflict(err: FkanbanError): boolean {
  const cause = err.cause as { reason?: unknown; node?: unknown } | undefined;
  return cause?.node === true;
}

function recordDedupKey(row: QueryRow): string {
  const key = row.key;
  if (!key || typeof key !== "object") return `__no_key__|${JSON.stringify(row.fields ?? null)}`;
  return `h:${key.hash ?? ""}|r:${key.range ?? ""}`;
}


// The app API answers `{ "error": { "code", "message" } }`. A plain node route answers
// `{ "error": "<code>", "message": "..." }`. Read both.
function bodyError(body: unknown): string | undefined {
  if (body && typeof body === "object" && "error" in body) {
    const e = (body as Record<string, unknown>).error;
    if (typeof e === "string") return e;
    if (e && typeof e === "object" && typeof (e as Record<string, unknown>).code === "string") {
      return (e as Record<string, string>).code;
    }
  }
  return undefined;
}

function bodyMessage(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const o = body as Record<string, unknown>;
    if (typeof o.message === "string") return o.message;
    const e = o.error;
    if (e && typeof e === "object" && typeof (e as Record<string, unknown>).message === "string") {
      return (e as Record<string, string>).message;
    }
  }
  return undefined;
}

// Pull a string[] field (e.g. `unknown_fields`, `available_fields`) out of a
// JSON error body, returning [] if absent or the wrong shape. Used to surface
// the node's full unknown-field detail in the mapped error.
function bodyStringArray(body: unknown, key: string): string[] {
  if (body && typeof body === "object" && key in body) {
    const v = (body as Record<string, unknown>)[key];
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  }
  return [];
}

// A `: <raw>` suffix for an error body that carries neither `error` nor
// `message` — a raw JSON object or a plain-text body — so a 400/500 with an
// unexpected shape still surfaces SOMETHING actionable instead of a bare
// status. Bounded so a huge body can't blow up the message.
function rawBodySuffix(body: unknown): string {
  if (body === null || body === undefined) return "";
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (text.length === 0 || text === "null" || text === "{}") return "";
  const clipped = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  return `: ${clipped}`;
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

// The result of a bounded request: the response headers, plus a `readBody`
// closure that drains the response body UNDER THE SAME DEADLINE as the fetch.
// The body read must be deadline-bounded too: the node returns headers as soon
// as it accepts the request, then can stall for the whole cold-schema-init
// window while streaming the body. A plain `await res.text()` after the fetch
// is NOT covered by the fetch's own abort, so that stall used to hang the CLI
// unbounded. Here a single AbortController governs both halves, and the timer
// is cleared the instant the body is fully read.
type ReadBody = {
  (opts: { asText: true }): Promise<string>;
  (opts?: { asText?: false }): Promise<unknown>;
};

type BoundedResponse = {
  res: Response;
  readBody: ReadBody;
};

// True when a fetch rejection is a *connect-class* failure (the socket vanished,
// the listener refused, the path is gone) rather than a real HTTP response or a
// deadline abort. Only these justify the socket-first → TCP fallback: an HTTP
// 4xx/5xx is a genuine answer from the node and must NOT trigger a fallback, and
// a timeout has its own mapping. Bun surfaces UDS connect failures as a plain
// Error whose message/code names ENOENT/ECONNREFUSED/"Unable to connect" etc.;
// match those loosely so a missing or refused socket falls back cleanly.
function isConnectError(err: unknown): boolean {
  if (isTimeoutError(err)) return false;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && /ENOENT|ECONNREFUSED|ECONNRESET|EPIPE|ENXIO|EACCES/.test(code)) {
    return true;
  }
  const msg = err.message.toLowerCase();
  return (
    msg.includes("unable to connect") ||
    msg.includes("connection refused") ||
    msg.includes("econnrefused") ||
    msg.includes("enoent") ||
    msg.includes("failed to connect") ||
    msg.includes("typo in the url or port") ||
    msg.includes("socket") ||
    msg.includes("connection closed")
  );
}

// A LOCAL node is reached only over its Unix socket — the loopback TCP listener
// is retired (fold `fold-retire-tcp-listener`), so there is no TCP fallback.
export function isLoopbackNodeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1" ||
      u.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

// The result of one `pingNode` liveness probe. `latency_ms` is wall time for
// the single request, measured even on failure so a slow-then-failing node is
// distinguishable from a fast connection refusal.
export type PingReport = {
  ok: boolean;
  latency_ms: number;
  socket_path?: string;
  error?: string;
  /**
   * True when the probe hit its own deadline instead of an answer. A deadline is
   * NOT unreachability: a busy node answers late. Callers retry or wait; they do
   * not restart anything.
   */
  timed_out?: boolean;
};

// One keys-only read of at most one Board key over the app socket. It is a
// liveness probe, not a board read: it costs the node one keyed request and
// touches no card. The app socket serves only the app API, so there is no status
// route to ask. Any HTTP 200 answer means the node served the request; a refusal
// that names the app (no grant, no schema) is reported with its reason so the
// caller can tell "node up, app not installed" from "node down".
// Errors are returned in the report, never thrown.
export async function pingNode(opts: {
  nodeUrl: string;
  socketPath?: string;
  timeoutMs?: number;
  verbose?: Verbose;
}): Promise<PingReport> {
  const verbose = opts.verbose ?? noopVerbose;
  const socketPath = opts.socketPath;
  const started = performance.now();
  const latency = () => Math.round(performance.now() - started);
  try {
    const app = process.env.LASTDB_APP;
    const { res, readBody } = await verboseFetch({
      baseUrl: stripTrailingSlash(opts.nodeUrl),
      path: "/v1/read",
      method: "POST",
      body: { reads: [{ schema: wireSchemaName("Board"), keys_only: true, limit: 1 }] },
      verbose,
      service: "node",
      headers: { "X-LastDB-Client": DEFAULT_OPS_LABEL, ...(app ? { "X-LastDB-App": app } : {}) },
      timeoutMs: opts.timeoutMs,
      socketPath,
    });
    // The body is still READ on both paths: `readBody` drains the response and
    // clears the request deadline timer.
    const text = await readBody({ asText: true });
    if (!res.ok) {
      return {
        ok: false,
        latency_ms: latency(),
        socket_path: socketPath,
        error: bodyMessage(parseJsonSafe(text)) ?? bodyError(parseJsonSafe(text)) ?? `node answered HTTP ${res.status}`,
      };
    }
    return { ok: true, latency_ms: latency(), socket_path: socketPath };
  } catch (err) {
    return {
      ok: false,
      latency_ms: latency(),
      socket_path: socketPath,
      error: err instanceof Error ? err.message : String(err),
      ...(isServiceTimeout(err) ? { timed_out: true } : {}),
    };
  }
}

// Exported for the deadline tests only; product callers go through the clients.
export async function verboseFetch(opts: {
  baseUrl: string;
  path: string;
  method: string;
  body: unknown;
  verbose: Verbose;
  service: "node" | "schema";
  headers: Record<string, string>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  // The app socket the launcher passed in LASTDB_SOCKET_PATH. A loopback node is
  // socket-only: the request goes over the socket and never over TCP.
  socketPath?: string;
}): Promise<BoundedResponse> {
  const tcpUrl = `${opts.baseUrl}${opts.path}`;
  const tag = opts.service === "node" ? "NODE" : "SCHEMA";
  const headers = { ...opts.headers };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const bodyStr =
    opts.body === undefined
      ? undefined
      : typeof opts.body === "string"
        ? opts.body
        : JSON.stringify(opts.body);
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs();

  // Socket-first selection. The one owner socket (`folddb.sock`) carries every
  // node route. The usual guards apply: only `service: node`, only when a
  // socketPath was threaded in and the file exists (a node without a socket, or
  // the schema service, transparently uses TCP). Bun's UDS fetch keeps the URL
  // as `http://localhost<path>` and routes the connection over `{ unix }`.
  // A LOCAL (loopback) node is socket-only: use the owner socket
  // unconditionally. A connect failure is mapped to a node-not-running diagnostic.
  const socketOnly =
    opts.service === "node" &&
    isLoopbackNodeUrl(opts.baseUrl) &&
    opts.socketPath !== undefined &&
    opts.socketPath.length > 0;
  const socketOnlyPath = socketOnly ? (opts.socketPath as string) : null;
  // Legacy socket-first WITH a TCP fallback, retained only for a NON-loopback
  // (remote) node that exposes a local socket file.
  const useSocket =
    !socketOnly &&
    opts.service === "node" &&
    opts.socketPath !== undefined &&
    opts.socketPath.length > 0 &&
    existsSync(opts.socketPath);
  const errorSocketPath = socketOnly
    ? (socketOnlyPath as string)
    : useSocket
      ? opts.socketPath
      : undefined;

  // One controller for the whole request lifecycle (headers + body). The timer
  // keeps running after the fetch resolves, so if the body read stalls past the
  // deadline the abort fires mid-`text()` and we map it to the same timeout
  // error. `done` is set once the body is fully read so the timer is cleared
  // and a slow *consumer* can never trip it after the I/O is already complete.
  const controller = new AbortController();
  let done = false;
  const timer = setTimeout(() => {
    if (!done) controller.abort(new DOMException("deadline exceeded", "TimeoutError"));
  }, timeoutMs);

  // Issue the request over a given transport: a socket path routes over Bun's
  // `{ unix }` option (URL stays `http://localhost<path>`); null uses plain TCP.
  const attempt = async (sock: string | null): Promise<Response> => {
    const url = sock ? `http://localhost${opts.path}` : tcpUrl;
    const transport = sock ? `unix:${sock}` : "tcp";
    opts.verbose(
      `→ ${tag} ${opts.method} ${url} [${transport}]` +
        (bodyStr !== undefined ? ` body=${bodyStr}` : ""),
    );
    const init: RequestInit & { unix?: string } = {
      method: opts.method,
      headers,
      body: bodyStr,
      signal: controller.signal,
    };
    if (sock) init.unix = sock;
    const r = await fetch(url, init);
    opts.verbose(`← ${tag} ${opts.method} ${url} [${transport}] status=${r.status}`);
    return r;
  };

  // Retry a socket connect a few times (it may be mid-startup), then give up.
  const attemptSocketWithRetries = async (sock: string): Promise<Response> => {
    let socketErr: unknown = null;
    for (let attemptNo = 1; attemptNo <= SOCKET_CONNECT_RETRY_MAX; attemptNo++) {
      try {
        return await attempt(sock);
      } catch (err) {
        socketErr = err;
        if (!isConnectError(err) || isTimeoutError(err)) throw err;
        if (attemptNo < SOCKET_CONNECT_RETRY_MAX) {
          const wait = SOCKET_CONNECT_BACKOFF_MS[attemptNo - 1]!;
          opts.verbose(
            `node: socket ${sock} connect failed (${
              err instanceof Error ? err.message : String(err)
            }) — retry ${attemptNo}/${SOCKET_CONNECT_RETRY_MAX - 1} after ${wait}ms`,
          );
          await sleep(wait);
        }
      }
    }
    throw socketErr;
  };

  let res: Response | undefined;
  try {
    if (socketOnly) {
      // Socket-only: never dial the retired loopback TCP port.
      res = await attemptSocketWithRetries(socketOnlyPath as string);
    } else if (useSocket) {
      try {
        res = await attemptSocketWithRetries(opts.socketPath as string);
      } catch (socketErr) {
        if (!isConnectError(socketErr) || isTimeoutError(socketErr)) throw socketErr;
        opts.verbose(
          `node: socket ${opts.socketPath} unreachable (${
            socketErr instanceof Error ? socketErr.message : String(socketErr)
          }) — falling back to TCP ${opts.baseUrl}`,
        );
        res = await attempt(null);
      }
    } else {
      res = await attempt(null);
    }
  } catch (err) {
    done = true;
    clearTimeout(timer);
    if (isTimeoutError(err)) {
      throw timeoutError(opts.path, opts.method, opts.service, timeoutMs, err);
    }
    throw connectionError(opts.baseUrl, opts.service, err, errorSocketPath, opts.method, opts.path);
  }
  if (res === undefined) {
    throw connectionError(opts.baseUrl, opts.service, new Error("no response"), errorSocketPath, opts.method, opts.path);
  }

  const readBody = (async (readOpts?: { asText?: boolean }): Promise<unknown> => {
    try {
      let text: string;
      if (opts.maxResponseBytes !== undefined && res.body) {
        const reader=res.body.getReader();const chunks:Uint8Array[]=[];let size=0;
        for (;;) {
          const part=await reader.read();if(part.done)break;size+=part.value.byteLength;
          if(size>opts.maxResponseBytes) {
            const refusal=new FkanbanError({code:"guarded_read_budget",message:"Bounded raw response exceeded its byte cap during body drain."});
            void reader.cancel().catch(()=>{});controller.abort(refusal);
            throw refusal;
          }
          chunks.push(part.value);
        }
        const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
        text=new TextDecoder().decode(bytes);
      } else text = await res.text();
      done = true;
      clearTimeout(timer);
      // Bun (1.3.x) does NOT reject `text()` when the signal aborted after the
      // headers arrived but BEFORE the body read began: it resolves with ""
      // (or whatever was buffered). Under load the event loop can easily lose
      // that race, and the empty string then parses to `null` — a 200 with no
      // rows — so a deadline miss silently reads as "the node answered
      // nothing". The signal is the source of truth: if it fired, this read
      // did not complete, whatever `text()` handed back.
      if (controller.signal.aborted) throw controller.signal.reason;
      if (readOpts?.asText) return text;
      return parseBody(text);
    } catch (err) {
      done = true;
      clearTimeout(timer);
      if (err instanceof FkanbanError) throw err;
      if (isTimeoutError(err)) {
        throw timeoutError(opts.path, opts.method, opts.service, timeoutMs, err);
      }
      throw connectionError(opts.baseUrl, opts.service, err, errorSocketPath, opts.method, opts.path);
    }
  }) as ReadBody;

  return { res, readBody };
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
}

function timeoutError(
  path: string,
  method: string,
  service: "node" | "schema",
  timeoutMs: number,
  cause: unknown,
): FkanbanError {
  const which = service === "node" ? "node" : "schema service";
  return new FkanbanError({
    code: "service_timeout",
    message: `${which} did not respond within ${timeoutMs}ms (${method} ${path}).`,
    hint:
      "The node may be under heavy load. Writes are upserts keyed by slug, so re-running the command is safe. Raise the deadline with FKANBAN_HTTP_TIMEOUT_MS if the node is just slow.",
    cause,
  });
}

function parseJsonSafe(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Parse an already-read response body: JSON when it parses, the raw text
// otherwise, null when empty. (The body read itself is deadline-bounded in
// `verboseFetch`; this is the pure parse step.)
function parseBody(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function connectionError(
  baseUrl: string,
  service: "node" | "schema",
  cause: unknown,
  socketPath?: string,
  method?: string,
  path?: string,
): FkanbanError {
  const which = service === "node" ? "node" : "schema service";
  // A local node is socket-only, so name the socket when one was configured.
  // A remote or non-socket target reports the base URL.
  const where = socketPath ? `over its Unix socket ${socketPath}` : `at ${baseUrl}`;
  const route = method && path ? ` during ${method} ${path}` : "";
  const routeKind = path === "/v1/write" ? "write" : path === "/v1/read" ? "read" : "request";
  return new FkanbanError({
    code: "service_unreachable",
    message: `${which} ${routeKind} route not reachable ${where}${route} — run \`kanban doctor\` for a diagnosis.`,
    hint:
      service === "node"
        ? "The app socket is not reachable. Start kanban through its launcher link (`~/.local/bin/kanban`, made by `lastdb app install kanban`), " +
          "which sets LASTDB_SOCKET_PATH. A node that is busy answers late; it is not down. Read `lastdb status` before you act. " +
          "Do not restart the node."
        : "Check the schema-service URL in ~/.kanban/config.json.",
    cause,
  });
}

function mapSdkDataError(
  err: unknown,
  baseUrl: string,
  method: string,
  path: string,
  socketPath?: string,
): FkanbanError {
  if (err instanceof FkanbanError) return err;
  // The app API refuses a write whose condition no longer holds with 409 `conflict`: another
  // writer changed the record after it was read. This is a contended write, not a failure.
  // The write path reads and merges again; a caller that guards on a field sees `cas_conflict`.
  if (err instanceof AppApiError) {
    if (err.status === 409 && err.code === "conflict") {
      return new FkanbanError({
        code: "cas_conflict",
        message: err.message,
        cause: { node: true, reason: err.reason, index: err.index },
      });
    }
    return mapNodeError(err.status, { error: { code: err.code, message: err.message } }, path);
  }
  // NB: NodeTooOldError subclasses RequestRejectedError, so it comes first.
  if (err instanceof NodeTooOldError) {
    return new FkanbanError({ code: "node_too_old", message: err.message, cause: err });
  }
  if (err instanceof PermissionDeniedError) {
    return mapNodeError(403, { kind: "permission_denied", error: err.reason }, path);
  }
  if (err instanceof RequestRejectedError) {
    return mapNodeError(400, err.body ?? { kind: err.kind, error: err.message }, path);
  }
  if (err instanceof UnexpectedResponseError) {
    return mapNodeError(err.status, err.body, path);
  }
  if (err instanceof TransportError) {
    return connectionError(baseUrl, "node", err, socketPath, method, path);
  }
  return new FkanbanError({
    code: "sdk_error",
    message: `SDK call to ${path} failed: ${err instanceof Error ? err.message : String(err)}.`,
    cause: err,
  });
}

function mapNodeError(status: number, body: unknown, path: string): FkanbanError {
  const errCode = bodyError(body);
  const msg = bodyMessage(body);
  if (status === 503 && errCode === "node_not_provisioned") {
    return new FkanbanError({
      code: "node_not_provisioned",
      message: `Node not set up.`,
      hint: "Run `kanban init` to bootstrap the node.",
    });
  }
  if (status === 409 && errCode === "cas_conflict") {
    return new FkanbanError({
      code: "cas_conflict",
      message: msg ?? `Node rejected ${path}: CAS precondition failed.`,
      cause: body,
    });
  }
  // A transient-busy 503 that survived the in-client retries (callJson tried
  // BUSY_RETRY_MAX times). The node is shedding load, not broken — say so
  // accurately instead of the catch-all "looks like a node-side bug" hint.
  if (isTransientBusy(status, body)) {
    return new FkanbanError({
      code: "node_overloaded",
      message: `Node is overloaded right now (HTTP 503: ${msg ?? "too many concurrent reads"}).`,
      hint:
        `fkanban retried ${BUSY_RETRY_MAX} times; the node is shedding load, not broken — ` +
        "re-run shortly, or raise FKANBAN_HTTP_TIMEOUT_MS.",
    });
  }
  if (errCode === "permission_denied" || (status === 403 && msg?.includes("registered app"))) {
    return new FkanbanError({
      code: "app_not_registered",
      message: `Node refused ${path}: ${msg ?? "the app has no grant for this schema"}.`,
      hint:
        "Kanban reaches LastDB only as an installed app. Run `lastdb app install kanban` (or " +
        "`lastdb app upgrade kanban`), and start kanban through its `~/.local/bin/kanban` link so " +
        "the launcher sets LASTDB_SOCKET_PATH and LASTDB_APP.",
    });
  }
  if (status === 404 && /schema/i.test(msg ?? "")) {
    return new FkanbanError({
      code: "schema_not_installed",
      message: `Node ${path}: ${msg}.`,
      hint: "The installer places kanban's schemas from lastdb-app.json. Run `lastdb app install kanban`.",
    });
  }
  if (status === 400 && (errCode === "unknown_fields" || msg?.includes("unknown"))) {
    // Surface the node's full, raw reason: the message already names which
    // fields aren't writable and which ARE available.
    const unknown = bodyStringArray(body, "unknown_fields");
    const available = bodyStringArray(body, "available_fields");
    const detail =
      msg ??
      (unknown.length > 0
        ? `fields ${unknown.join(", ")} not writable on schema${available.length > 0 ? ` (writable: ${available.join(", ")})` : ""}`
        : "unknown field name");
    return new FkanbanError({
      code: "unknown_fields",
      message: `Node rejected ${path}: ${detail}.`,
      hint:
        "The installed schema does not accept these fields. The installer places the schemas " +
        "from lastdb-app.json; run `kanban doctor`, then `lastdb app upgrade kanban`.",
    });
  }
  return new FkanbanError({
    code: `node_http_${status}`,
    // Include the full raw body when there's no structured message/error, so a
    // 400 with an unusual shape is never reduced to a bare status (fkanban #94).
    message: `Node ${path} returned HTTP ${status}${msg ? `: ${msg}` : errCode ? "" : rawBodySuffix(body)}${errCode ? ` [${errCode}]` : ""}.`,
    hint: status >= 500 ? "Check the node log; this looks like a node-side bug." : undefined,
  });
}

/**
 * Kept for the claim paths that name it. Every write of the app API is on disk
 * before the node answers, so a claim is durable without a flag and this
 * returns the node unchanged.
 */
export function withDurableWrites(node: NodeClient): NodeClient {
  return node;
}
