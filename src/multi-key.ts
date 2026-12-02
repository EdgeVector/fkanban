// One owned record per slug. A field marked as an alternate key gives a read by that field.
// LastDB computes the entries from the record in the transaction of each write; kanban sends
// no key value and names no key. A read names the marked field in `via`.
import { aliasesFor } from "./canonical-vocabulary.ts";
import { FkanbanError, type NodeClient, type QueryRow, type ViaRange } from "./client.ts";
import { EXTRA_SCHEMAS, OWNER_APP_ID, UNIQUE_SCHEMAS, type SchemaDefinition } from "./schemas.ts";

export const MULTI_KEY_MODEL = "multi-key-v1" as const;
export const multiKey = (cfg: { storageModel?: string }): boolean => cfg.storageModel === MULTI_KEY_MODEL;
/** `kanban init` writes MULTI_KEY_MODEL. A config without it pins schemas that this release does not read. */
export const MULTI_KEY_CONFIG_MESSAGE = "This config does not use the multi-key storage model.";
const MULTI_KEY_CONFIG_HINT = "Run `kanban init` again. Init rewrites the config with the owned schema names.";
export function requireMultiKey(cfg: { storageModel?: string }): void {
  if (!multiKey(cfg)) throw new FkanbanError({ code: "multi_key_config_required",
    message: MULTI_KEY_CONFIG_MESSAGE, hint: MULTI_KEY_CONFIG_HINT });
}

/** The exact schema name a request carries: `kanban/Card`. */
export function wireSchemaName(name: string): string {
  return name.includes("/") ? name : `${OWNER_APP_ID}/${name}`;
}

/** Every owned schema, with its marked fields and the kind of its primary key. */
export function ownedSchemas() {
  return [...UNIQUE_SCHEMAS, ...EXTRA_SCHEMAS].map((entry) => {
    const schema = structuredClone(entry.schema.schema);
    const rangeField = schema.key.range_field;
    const rangeType = rangeField ? schema.field_types[rangeField] : undefined;
    schema.record_keys = {
      primary: schema.schema_type === "HashRange"
        ? { kind: "hash_range", range_type: typeof rangeType === "string" ? rangeType : "String" }
        : { kind: "hash" },
      alternates: {},
    };
    return { key: entry.key, schema };
  });
}

/** The manifest form: the key fields are in `record_keys`, not beside the fields. */
export function explicitKeyDeclaration(schema: SchemaDefinition) {
  const { key: _key, ...definition } = schema;
  return definition;
}

function ownedDefinition(schema: string): SchemaDefinition | undefined {
  const wire = wireSchemaName(schema);
  return ownedSchemas().find((entry) => wireSchemaName(entry.schema.name) === wire)?.schema;
}

/** The fields a read can name in `via`. Each is marked in the schema above. */
export type ViaField = "board" | "milestone";

/** The canonical field name a read of this schema names in `via`. */
export function viaName(schema: string, field: ViaField): string {
  const definition = ownedDefinition(schema);
  if (!definition || !definition.field_keys || !Object.hasOwn(definition.field_keys, field)) {
    throw new FkanbanError({ code: "multi_key_read_failed", message: `The ${schema} schema has no marked field ${field}.` });
  }
  return aliasesFor(definition)[field]!;
}

export type NamedRow = QueryRow;

/**
 * What a key read covers. `all` is every record of the schema. A marked field
 * reads the records with one value in that field, in the order of the field's
 * `order_by` parts (ties come in primary-key order). `prefix` is a leading run
 * of whole parts.
 */
export type KeyScope =
  | { all: true }
  | { via: ViaField; hash: string; prefix?: Array<string | number> };

const PAGE_LIMIT = 100;
const MAX_PAGES = 100_000;

function projectFields(fields: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  if (names.length === 0) return fields;
  const out: Record<string, unknown> = {};
  for (const name of names) if (Object.hasOwn(fields, name)) out[name] = fields[name];
  return out;
}

/** The primary keys of every record of a schema, in key order. */
export async function allKeys(node: NodeClient, schema: string): Promise<string[]> {
  if (!node.listRecordKeys) {
    throw new FkanbanError({ code: "multi_key_read_failed", message: "The client cannot list the keys of a schema." });
  }
  const hashes: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply: Awaited<ReturnType<NonNullable<NodeClient["listRecordKeys"]>>> = await node.listRecordKeys(schema, {
      limit: 1000, ...(cursor ? { cursor } : {}),
    });
    for (const key of reply.keys) {
      if (seen.has(key.hash)) throw new FkanbanError({ code: "multi_key_duplicate", message: "The key pages repeat a primary record." });
      seen.add(key.hash);
      hashes.push(key.hash);
    }
    if (!reply.has_more) return hashes;
    if (!reply.next_cursor || reply.next_cursor === cursor) {
      throw new FkanbanError({ code: "multi_key_cursor_stalled", message: "The key cursor did not advance." });
    }
    cursor = reply.next_cursor;
  }
  throw new FkanbanError({ code: "multi_key_read_limit", message: "The key listing exceeded its page limit." });
}

/** Read exact primary keys in one list of reads (the client sends at most 64 for each request). */
export async function recordsByKeys(
  node: NodeClient, schema: string, hashes: readonly string[], fields: readonly string[],
): Promise<QueryRow[]> {
  if (hashes.length === 0) return [];
  const response = await node.queryAll({ schemaHash: schema, fields: [...fields],
    filter: { HashRangeKeys: hashes.map((hash) => [hash, ""]) } as never });
  return response.results;
}

export async function keyRows(
  node: NodeClient, schema: string, scope: KeyScope, fields: readonly string[], pageSize = PAGE_LIMIT,
): Promise<QueryRow[]> {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
    throw new FkanbanError({ code: "multi_key_page_size", message: "The key page size must be between 1 and 1000." });
  }
  if ("all" in scope) {
    return recordsByKeys(node, schema, await allKeys(node, schema), fields);
  }
  if (!node.readVia) {
    throw new FkanbanError({ code: "multi_key_read_failed", message: "The client cannot read a marked field." });
  }
  const via = viaName(schema, scope.via);
  const range: ViaRange = { hash: scope.hash, ...(scope.prefix && scope.prefix.length ? { prefix: scope.prefix } : {}) };
  const rows: QueryRow[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await node.readVia({ schemaHash: schema, via, range, limit: pageSize, ...(cursor ? { cursor } : {}) });
    for (const row of reply.rows) {
      if (!row.key?.hash) {
        throw new FkanbanError({ code: "multi_key_read_failed", message: `The ${schema}/${scope.via} read did not return a valid page.` });
      }
      const id = JSON.stringify(row.key);
      if (seen.has(id)) throw new FkanbanError({ code: "multi_key_duplicate", message: "The key pages repeat a primary record." });
      seen.add(id);
      rows.push({ ...row, fields: projectFields(row.fields, fields) });
    }
    if (reply.nextCursor === null) return rows;
    if (reply.nextCursor === cursor) throw new FkanbanError({ code: "multi_key_cursor_stalled", message: "The key cursor did not advance." });
    cursor = reply.nextCursor;
  }
  throw new FkanbanError({ code: "multi_key_read_limit", message: "The key read exceeded its page limit." });
}

export function primaryProjection(fields: readonly string[]): string[] {
  return [...new Set(["slug", "board", "column", "position", ...fields.filter((field) => !["sk", "layout"].includes(field))])];
}
