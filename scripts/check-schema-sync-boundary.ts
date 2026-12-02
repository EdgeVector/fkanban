#!/usr/bin/env bun
/**
 * Architecture gate: Kanban is a restricted app. It reaches LastDB only through the app
 * API (`/v1/read`, `/v1/write`) on the app socket the launcher passes, and it declares no
 * schema: the installer places them from lastdb-app.json. Keys are fields marked in the
 * schema, so the app names no key and sends no key value. This is executable policy, not
 * a grep reminder.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

export type SourceFile = { path: string; content: string };
export type BoundaryViolation = { path: string; rule: string; detail: string };

export function findSchemaSyncBoundaryViolations(files: SourceFile[]): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    const content = file.content;
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    const banned: Array<[RegExp, string, string]> = [
      [/\/v1\/schemas(?:\b|\/)/, "direct-schema-service", "applications must not register with Schema Service"],
      [/\blocal_mint\b/, "local-mint", "durable local schema identities are forbidden"],
      [/\bcopy_rows\b/, "implicit-row-copy", "schema sync never copies rows; key-layout migrations are separate operations"],
    ];
    for (const [pattern, rule, detail] of banned) {
      if (pattern.test(content)) violations.push({ path, rule, detail });
    }

    // Code only: a comment may name a route it explains. A string that is sent may not.
    const ownerRoutes = /["'`]\/api\//;
    if (path.startsWith("src/") && path !== "src/situations.ts" && ownerRoutes.test(codeOnly)) {
      violations.push({
        path,
        rule: "owner-route",
        detail: "the app socket serves only /v1/read and /v1/write; an /api/ route is an owner-socket route",
      });
    }
    if (path.startsWith("src/") && /\b(?:folddb|apps)\.sock\b/.test(codeOnly)) {
      violations.push({
        path,
        rule: "hand-built-socket-path",
        detail: "the launcher passes the app socket in LASTDB_SOCKET_PATH; build no socket path",
      });
    }
    if (path.startsWith("src/") && /\balternates\s*:(?!\s*\{\s*\})/.test(codeOnly)
        && path !== "src/schemas.ts") {
      violations.push({
        path,
        rule: "named-alternate-key",
        detail: "LastDB computes the keys of marked fields; a write sends no `alternates`, a schema names no key",
      });
    }
    if (path.startsWith("src/") && /\b(?:alternate_keys|key_name|matched_key)\b/.test(codeOnly)) {
      violations.push({
        path,
        rule: "named-key-form",
        detail: "keys are fields marked in the schema (`field_keys`); a read names the field in `via`",
      });
    }
    if (path.startsWith("scripts/") && /(?:register.*schema|schema.*register)/i.test(path)) {
      violations.push({
        path,
        rule: "registration-script",
        detail: "one-off schema registration scripts are forbidden; the installer places the schemas",
      });
    }

    const importsOrCallsMilestonePayloadUpsert =
      /\bimport\s*{[^}]*\bupsertMilestoneCard\b[^}]*}/s.test(codeOnly) ||
      /\bupsertMilestoneCard\s*\(/.test(codeOnly);
    if (importsOrCallsMilestonePayloadUpsert) {
      violations.push({
        path,
        rule: "milestone-cards-hot-path-payload-write",
        detail:
          "The source Card mutation maintains the named milestone key; app request paths must not write separate payload copies",
      });
    }
  }
  return violations;
}

function productionSources(root: string): SourceFile[] {
  const files: SourceFile[] = [];
  for (const top of ["src", "scripts"]) walk(resolve(root, top));
  return files;

  function walk(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const absolute = resolve(dir, entry);
      if (statSync(absolute).isDirectory()) {
        walk(absolute);
      } else if (/\.(?:ts|js|mjs|sh)$/.test(entry)) {
        const path = relative(root, absolute).replaceAll("\\", "/");
        if (path === "scripts/check-schema-sync-boundary.ts") continue;
        files.push({ path, content: readFileSync(absolute, "utf8") });
      }
    }
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const violations = findSchemaSyncBoundaryViolations(productionSources(root));
  if (violations.length > 0) {
    console.error("Schema-sync architecture boundary FAILED:\n");
    for (const violation of violations) {
      console.error(`- ${violation.path}: ${violation.rule} — ${violation.detail}`);
    }
    process.exit(1);
  }
  console.log("schema-sync architecture boundary PASSED");
}
