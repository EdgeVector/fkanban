// Pin every owned schema to its exact app name. The installer places the schemas
// from lastdb-app.json. Init does not declare, list, or read them.
import { FkanbanError } from "./client.ts";
import type { Config } from "./config.ts";
import { MULTI_KEY_MODEL, ownedSchemas, wireSchemaName } from "./multi-key.ts";

export function syncOwnedModel(
  base: Omit<Config, "storageModel" | "schemaHashes">,
  existing: Config | null,
): Config {
  const declarations = ownedSchemas();
  if (existing && Object.keys(existing.schemaHashes).some((key) => !declarations.some((entry) => entry.key === key))) {
    throw new FkanbanError({
      code: "unreviewed_schema_pin",
      message: "The saved config contains an unreviewed schema pin.",
    });
  }
  const schemaHashes = Object.fromEntries(
    declarations.map((entry) => [entry.key, wireSchemaName(entry.schema.name)]),
  );
  const next: Config = { ...base, storageModel: MULTI_KEY_MODEL, schemaHashes };
  if (existing?.nodeSocketPath && !next.nodeSocketPath) next.nodeSocketPath = existing.nodeSocketPath;
  return next;
}
