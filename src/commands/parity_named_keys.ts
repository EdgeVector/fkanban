// Operational check: compare the records a marked-field read returns with the keyed primary values.
// Two complete reads separate stable differences from concurrent changes. This command never writes.
import { FkanbanError, type NodeClient, type QueryFilter, type QueryRow } from "../client.ts";
import { schemaHashFor, type Config } from "../config.ts";
import { keyRows, requireMultiKey, type NamedRow } from "../multi-key.ts";
import { mapWithConcurrency, PARTITION_READ_CONCURRENCY } from "../concurrency.ts";
import { findBoard, listBoards } from "../record.ts";

export type ParityCheckOptions = { cfg: Config; node: NodeClient; json?: boolean; board?: string };
type Issue = { schema: string; key: string; hash: string; range: string; slug: string; reason: string };
type Snapshot = { issues: Map<string, Issue>; partitions: number; records: number };
const cardFields = ["slug", "board", "column", "position", "milestone"];
const milestoneFields = ["slug", "board", "state", "position"];
const identity = (value: unknown) => JSON.stringify(value);
const address = (hash: string, range: string, slug: string) => identity([hash, range, slug]);

async function primaryRecords(node: NodeClient, schema: string, keys: readonly string[], fields: string[]) {
  const unique = [...new Set(keys)];
  const chunks = Array.from({ length: Math.ceil(unique.length / 128) }, (_, i) => unique.slice(i * 128, i * 128 + 128));
  const replies = await mapWithConcurrency(chunks, async chunk => {
    const response = await node.queryAll({ schemaHash: schema, fields,
      filter: { HashRangeKeys: chunk.map(hash => [hash, ""]) } as unknown as QueryFilter });
    if (response.results.some(row => !row.key?.hash || !chunk.includes(row.key.hash))) {
      throw new FkanbanError({ code: "parity_primary_scope_mismatch", message: "A primary read returned an unrequested key." });
    }
    return response.results;
  }, PARTITION_READ_CONCURRENCY);
  const result = new Map<string, QueryRow>();
  for (const row of replies.flat()) {
    const slug = row.key!.hash!;
    if (result.has(slug)) throw new FkanbanError({ code: "parity_primary_duplicate", message: "The primary read repeated one record." });
    result.set(slug, row);
  }
  return result;
}

async function snapshot(opts: ParityCheckOptions): Promise<Snapshot> {
  const cardSchema = schemaHashFor("card", opts.cfg);
  const milestoneSchema = schemaHashFor("milestone", opts.cfg);
  const [boards, allCards] = await Promise.all([
    listBoards(opts.node, opts.cfg),
    keyRows(opts.node, cardSchema, { all: true }, cardFields),
  ]);
  const boardNames = opts.board ? [opts.board] : [...new Set([
    ...boards.map(board => board.slug),
    ...allCards.map(row => row.fields.board).filter((board): board is string => typeof board === "string" && !!board),
  ])];
  const parts = await mapWithConcurrency(boardNames, async board => {
    const [cards, milestones] = await Promise.all([
      keyRows(opts.node, cardSchema, { via: "board", hash: board }, cardFields),
      keyRows(opts.node, milestoneSchema, { via: "board", hash: board }, milestoneFields),
    ]);
    return { board, cards, milestones };
  }, PARTITION_READ_CONCURRENCY);
  const cardsOnBoard = parts.flatMap(part => part.cards);
  const milestonesOnBoard = parts.flatMap(part => part.milestones);
  const scopedAll = opts.board ? allCards.filter(row => row.fields.board === opts.board) : allCards;
  const cardKeys = [...scopedAll, ...cardsOnBoard].map(row => row.key.hash!);
  const cards = await primaryRecords(opts.node, cardSchema, cardKeys, cardFields);
  const milestoneKeys = [...new Set([
    ...milestonesOnBoard.map(row => row.key.hash!),
    ...[...cards.values()].map(row => row.fields.milestone)
      .filter((slug): slug is string => typeof slug === "string" && !!slug),
  ])];
  const [milestones, milestoneParts] = await Promise.all([
    primaryRecords(opts.node, milestoneSchema, milestoneKeys, milestoneFields),
    mapWithConcurrency(milestoneKeys,
      slug => keyRows(opts.node, cardSchema, { via: "milestone", hash: slug }, cardFields),
      PARTITION_READ_CONCURRENCY),
  ]);
  const issues = new Map<string, Issue>();
  const add = (issue: Issue) => issues.set(identity(issue), issue);
  const checkFields = (schema: string, slug: string, row: QueryRow, required: string[]) => {
    if (row.fields.slug === slug && required.every(field => typeof row.fields[field] === "string")) return true;
    add({ schema, key: "primary", hash: slug, range: "", slug, reason: "invalid_primary_fields" });
    return false;
  };
  const expectedAll = new Set<string>();
  const expectedBoard = new Set<string>();
  const expectedMilestone = new Set<string>();
  const expectedMilestoneBoard = new Set<string>();
  for (const slug of new Set(cardKeys)) {
    const row = cards.get(slug);
    if (!row) {
      add({ schema: "Card", key: "primary", hash: slug, range: "", slug, reason: "missing_primary_record" });
      continue;
    }
    if (!checkFields("Card", slug, row, cardFields.filter(field => field !== "milestone"))) continue;
    if (row.fields.milestone != null && typeof row.fields.milestone !== "string") {
      add({ schema: "Card", key: "primary", hash: slug, range: "", slug, reason: "invalid_primary_fields" });
      continue;
    }
    if (opts.board && row.fields.board !== opts.board) continue;
    const fields = row.fields as Record<string, string>;
    expectedAll.add(address("all", "", slug));
    expectedBoard.add(address(fields.board!, "", slug));
    if (fields.milestone) expectedMilestone.add(address(fields.milestone, "", slug));
  }
  for (const slug of milestoneKeys) {
    const row = milestones.get(slug);
    if (!row) {
      add({ schema: "Milestone", key: "primary", hash: slug, range: "", slug, reason: "missing_primary_record" });
      continue;
    }
    if (!checkFields("Milestone", slug, row, milestoneFields)) continue;
    if (opts.board && row.fields.board !== opts.board) continue;
    const fields = row.fields as Record<string, string>;
    expectedMilestoneBoard.add(address(fields.board!, "", slug));
  }
  // A read through a marked field returns the record. The marked field's value is the address.
  const compare = (schema: string, key: string, expected: Set<string>, rows: NamedRow[], hashOf: (row: NamedRow) => string) => {
    const actual = new Set(rows.map(row => address(hashOf(row), "", row.key.hash!)));
    for (const encoded of expected) if (!actual.has(encoded)) {
      const [hash, range, slug] = JSON.parse(encoded) as [string, string, string];
      add({ schema, key, hash, range, slug, reason: "missing_from_marked_field_read" });
    }
    for (const encoded of actual) if (!expected.has(encoded)) {
      const [hash, range, slug] = JSON.parse(encoded) as [string, string, string];
      add({ schema, key, hash, range, slug, reason: "unexpected_in_marked_field_read" });
    }
  };
  compare("Card", "all", expectedAll, scopedAll, () => "all");
  compare("Card", "board", expectedBoard, cardsOnBoard, row => String(row.fields.board));
  compare("Milestone", "board", expectedMilestoneBoard, milestonesOnBoard, row => String(row.fields.board));
  compare("Card", "milestone", expectedMilestone, milestoneParts.flat().filter(row => !opts.board || row.fields.board === opts.board), row => String(row.fields.milestone));
  return { issues, partitions: 2 + 2 * boardNames.length + milestoneKeys.length, records: cards.size + milestones.size };
}

export async function parityCheckResult(opts: ParityCheckOptions) {
  requireMultiKey(opts.cfg);
  if (opts.board !== undefined && (!opts.board || !await findBoard(opts.node, opts.cfg, opts.board))) {
    throw new FkanbanError({ code: "board_not_found", message: "The requested parity-check board does not exist." });
  }
  const first = await snapshot(opts);
  const second = await snapshot(opts);
  const drift = [...second.issues].filter(([key]) => first.issues.has(key)).map(([, issue]) => issue);
  const changed = new Map([...first.issues, ...second.issues]);
  for (const issue of drift) changed.delete(identity(issue));
  return {
    ok: drift.length === 0,
    scope: "Card records, declared boards, and milestones named by those records, read through the board and milestone fields. This is not a count of unaddressed database data.",
    partitions_checked: second.partitions,
    rows_checked: second.records,
    reads_completed: 2,
    drift,
    churn: [...changed.values()],
  };
}

export async function parityCheckCmd(opts: ParityCheckOptions): Promise<{ text: string; ok: boolean }> {
  const report = await parityCheckResult(opts);
  if (opts.json) return { text: JSON.stringify(report, null, 2), ok: report.ok };
  const lines = [
    "parity-check: " + report.rows_checked + " primary records; " + report.partitions_checked + " marked-field reads per pass",
    report.ok ? "✓ No stable differences between the marked-field reads and the primary records in the addressed scope." : "✗ " + report.drift.length + " stable differences between the marked-field reads and the primary records.",
    ...report.drift.map(issue => JSON.stringify(issue)),
    report.churn.length ? "Concurrent changes: " + report.churn.length + " differences changed between the two reads." : "No differences changed between the two reads.",
    report.scope,
  ];
  return { text: lines.join("\n"), ok: report.ok };
}
