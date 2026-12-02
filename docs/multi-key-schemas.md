# Kanban schemas and fields marked as alternate keys

Each schema owns its record values. Canonical fields reuse only their definitions.
A field marked as an alternate key gives a read by that field. LastDB computes the entries from
the record in the transaction of each write, ordered by each field's type, with ties in
primary-key order. Kanban names no key and sends no key value. A read names the field in `via`.

| Schema | Marked field | Ordered by | Read |
|---|---|---|---|
| Card | `board` | `column`, `position` | a board's cards; one column is a whole-part prefix `[column]` |
| Card | `milestone` | `column`, `position` | a milestone's cards (a card with no milestone has no entry) |
| Milestone | `board` | `state`, `position` | a board's milestones |

`position` is an Integer field. The app reads and writes it as decimal text; the client converts at
the socket. A position that is not a whole number is refused when the record is written.
Board and FeatureFlowEvents have no marked field. The list of all cards and all boards is the key
listing of the schema (`keys_only`) followed by reads of exact keys, 64 to a request.
FeatureFlowEvents is keyed by milestone and event key (a HashRange primary key); a milestone's
events are one range read.

Card, Board and Milestone lists never repair data. Read failures stop the command. An incomplete
read cannot report an empty milestone. A read through a key that LastDB is still filling waits up
to 10 seconds, then is refused with a retryable answer; the client sends it again.

## Writing

Every write of the app API carries a condition. Kanban reads the stored record (one batched read),
merges the changed fields, and sends `create`, or `replace` with the revision it read, or `delete`
with the revision. A list of up to 32 mutations is one atomic commit. A guarded write (`expected`)
is checked against the record as read. If another writer changed a record in between, the node
answers `409 conflict`: an unguarded write reads and merges again, up to 5 times.

## Operational check

The `groom parity-check` command reads the marked fields and the primary values twice. It compares
each card's board and milestone with the records the marked-field reads return. It reports stable
differences separately from concurrent changes. An incomplete request fails the command. An unknown
board also fails. It does not write data.

## Existing installations

The manifest declares the key as a marked field and no named key. An install over a node that holds
no kanban data places four empty schemas. On a node that holds records written under the earlier
named-key declaration, the schema changed (named keys removed, `position` typed as an Integer, and
the namespace `kanban/` in place of `fkanban/`): it is a new schema with its own records. This
release converts nothing.

## Manifest

`lastdb-app.json` is generated from `src/schemas.ts` by `bun scripts/write-app-manifest.ts`.
`bun run check:manifest` (part of CI) fails when it differs, when any schema names a key in
`record_keys.alternates`, or when the marked fields are not exactly the marks above.
