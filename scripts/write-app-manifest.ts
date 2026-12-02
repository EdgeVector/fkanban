#!/usr/bin/env bun
// Write, or with --check compare, the owned schemas and access block of lastdb-app.json
// from the source definitions. It reads source only. It never contacts a node and never
// declares a schema: the installer places the schemas from this manifest.
//
// --check fails when the manifest differs from the source, when any schema names a key in
// `record_keys.alternates`, or when the marked fields are not exactly the marks in src/schemas.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalSchema } from "../src/canonical-vocabulary.ts";
import { explicitKeyDeclaration, ownedSchemas, wireSchemaName } from "../src/multi-key.ts";

const path = fileURLToPath(new URL("../lastdb-app.json", import.meta.url));
const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const manifest = JSON.parse(readFileSync(path, "utf8"));
const pkg = JSON.parse(readFileSync(packagePath, "utf8"));

const schemas = ownedSchemas();
const names = schemas.map(({ schema }) => wireSchemaName(schema.name));
const expected = {
  ...manifest,
  version: pkg.version,
  dependencies: [],
  schemas: schemas.map(({ schema }) => explicitKeyDeclaration(canonicalSchema(schema))),
  access: { read: names, write: [...names], extensions: [] },
};
// Key order in the file: the access block follows the install block.
const ordered = Object.fromEntries(Object.keys({ ...manifest, dependencies: 0, schemas: 0, access: 0 })
  .map((key) => [key, (expected as Record<string, unknown>)[key]]));

if (process.argv.includes("--check")) {
  const problems: string[] = [];
  const actual = JSON.stringify(manifest);
  if (actual !== JSON.stringify(ordered)) problems.push("lastdb-app.json differs from the source definitions; run `bun scripts/write-app-manifest.ts`");
  for (const schema of manifest.schemas ?? []) {
    const named = Object.keys(schema.record_keys?.alternates ?? {});
    if (named.length > 0) problems.push(`${schema.name}: names alternate keys (${named.join(", ")}); mark fields instead`);
  }
  const marked = Object.fromEntries((manifest.schemas ?? []).map((schema: { name: string; field_keys?: unknown }) => [schema.name, schema.field_keys ?? {}]));
  const wanted = Object.fromEntries(schemas.map(({ schema }) => [schema.name, canonicalSchema(schema).field_keys ?? {}]));
  if (JSON.stringify(marked) !== JSON.stringify(wanted)) problems.push("the marked fields differ from the marks in src/schemas.ts");
  if (manifest.version !== pkg.version) problems.push(`manifest version ${manifest.version} differs from package.json ${pkg.version}`);
  if (!manifest.access || manifest.access.read?.length !== names.length) problems.push("the access block does not list every owned schema");
  if (problems.length > 0) {
    console.error("Manifest check FAILED:\n" + problems.map((problem) => `- ${problem}`).join("\n"));
    process.exit(1);
  }
  console.log(`manifest check PASSED (${names.length} schemas, marks: ${Object.entries(marked).map(([n, k]) => `${n}=${Object.keys(k as object).length}`).join(" ")})`);
} else {
  writeFileSync(path, JSON.stringify(ordered, null, 2) + "\n");
  console.log(`Updated the kanban manifest with ${names.length} canonical owned schemas.`);
}
