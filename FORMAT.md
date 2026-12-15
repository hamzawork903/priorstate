# Storage format, version 1

**Draft, 9 December 2026.**

This specification exists so that a backup made by this tool can be read **without** this tool. If the project is abandoned, anyone with the files, this document and the standard `age` program can recover every record.

A copy of this file is written into every store when it is created, together with
`read-store.mjs`, a dependency-free reader described at the end of this document.
A store therefore carries everything needed to read it.

## Principles

1. **Plain JSON.** Every record is a JSON document. No custom binary container, no database file, no deduplication scheme to reverse.
2. **Write once.** Files are never modified after they are written. A change to a record creates a new file. Only `prune` deletes, and only by the retention policy.
3. **Self-describing.** The layout is predictable from this document alone. No index is needed to find a record; the index only makes listing faster.
4. **Standard encryption.** [age](https://age-encryption.org), an open format with several independent implementations.
5. **Verifiable.** Each run records the checksum of everything it wrote and the checksum of the run before it.

## Layout

```
<store root>/
  FORMAT.md
  read-store.mjs
  store.json
  lock.json                      present only while a run is in progress
  records/<connector>/<type>/<id>/<fetchedAt>.json[.age]
  blobs/sha256/<ab>/<full-hash>[.age]
  config/<connector>/<fetchedAt>/<name>.json[.age]
  runs/<runId>/manifest.json
  runs/<runId>/changes.json
  runs/<runId>/report.md
  runs/<runId>/alerts.json
  prunes/<prunedAt>.json
  state/<connector>.json
```

The `.age` suffix is present when encryption is on (the default). `FORMAT.md`, `read-store.mjs`, `store.json`, `lock.json`, `state/*.json`, `prunes/*.json` and everything under `runs/` are never encrypted: they hold counts, ids, checksums and timestamps, not record contents.

### Path encoding

Connector ids, type names and record ids appear in paths. Any character outside `A–Z a–z 0–9 . _ -` is percent-encoded (`%XX`, upper-case hex), and `.` and `..` are encoded whole. Encoded ids longer than 200 bytes are replaced by `h_<sha256 of the id>`, and the original id is always present inside the file. This keeps every path valid on Windows, Linux and S3.

Timestamps in paths are UTC ISO 8601 with `:` replaced by `-`: `2026-12-09T06-00-12Z`.

## `store.json`

```json
{
  "format": 1,
  "storeId": "01JF8Z3K7Q2M4N6P8R0T2V4X6Y",
  "createdAt": "2026-12-09T06:00:00Z",
  "createdBy": "priorstate 0.1.0",
  "encryption": { "scheme": "age", "recipients": ["age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"] },
  "connectors": ["hubspot"]
}
```

`recipients` holds age **public** keys only. The private key is never written to the store.

## Record version files

Path: `records/<connector>/<type>/<id>/<fetchedAt>.json`

```json
{
  "format": 1,
  "connector": "hubspot",
  "type": "deal",
  "id": "18446744073709551616",
  "fetchedAt": "2026-12-09T06:00:12Z",
  "modifiedAt": "2026-12-08T22:14:03Z",
  "apiVersion": "2026-03",
  "contentHash": "sha256:5f2c…",
  "previousVersion": "2026-12-02T06-00-09Z.json",
  "deleted": false,
  "changedBy": { "type": "integration", "id": "4410921", "label": "Acme Sync", "source": "API" },
  "data": { "...": "the vendor's response for this record, unmodified" },
  "related": [ { "type": "contact", "id": "501", "association": "deal_to_contact" } ],
  "attachments": [ { "name": "quote.pdf", "sha256": "sha256:9ab1…", "size": 48213 } ]
}
```

Field notes:

- **`data` is never normalised.** It is exactly what the vendor returned for that record, so a future restore has the original shape. Normalisation happens only when comparing versions.
- **`contentHash`** is the SHA-256 of `data` serialised with sorted keys, after removing the fields the connector lists as volatile (values that change on every read without a real change). Each connector documents its volatile fields.
- **A new version file is written only when `contentHash` differs** from the current stored version.
- **`previousVersion`** is the file name of the version before this one, or `null` for the first. It makes the chain walkable without an index.
- **`deleted`** marks a tombstone: a version written when the record was found to be gone. Its `data` is `null`, and `deletedKind` is `"confirmed"` (the vendor reports it as deleted or archived) or `"missing"` (it stopped appearing in listings, which may also mean moved or hidden by permissions).
- **`changedBy`** is present only when the vendor reports an actor. `type` is one of a small set the connector maps to (`user`, `contact`, `import`, `integration`, `automation`, `unknown`); `source` is the vendor's own word for it, kept unmapped. The mapping is ours, not the vendor's, so the raw value is preserved and a source a vendor adds later is never silently relabelled.

### Reading a record as it was at time T

List the directory, take the newest file whose name is at or before T, decrypt it, read `data`. If that version has `"deleted": true`, the record did not exist at T.

## Blobs

Attachments are stored once per content, at `blobs/sha256/<first two hex characters>/<full hash>`. Record versions refer to them by hash. Nothing else is stored about a blob; its name and size live in the record that refers to it.

Each entry in a record version's `attachments` array carries `name`, `sha256`, `size`, an optional `contentType`, and an optional `ref`: the vendor's own identifier for the file. `ref` exists so a later run can tell it is the same file and skip the download. A name and a size cannot answer that, and re-fetching every attachment because one field of a record changed would make a backup cost more than the data it protects.

A blob is written once and never rewritten, so a blob referenced by any version stays readable for as long as that version does.

## Configuration snapshots

Pipelines, property definitions, issue types, statuses and similar are written in full under `config/<connector>/<fetchedAt>/<name>.json`. They are small and change rarely, so no diffing is applied. A `<name>` may contain slashes, such as `properties/deals`; each segment is encoded as a path segment.

A run writes a snapshot only when its content differs from the last one written, which is recorded per object in the connector's state file. Backed up every fifteen minutes, an unchanged list would otherwise cost 96 identical copies a day.

## Prune records

`prune` removes old record versions, old run reports and unreferenced blobs. Every removal is written down at `prunes/<prunedAt>.json`:

```json
{
  "format": 1,
  "prunedAt": "2026-12-09T07:00:00Z",
  "tool": "priorstate",
  "previousPruneId": "prunes/2026-11-09T07-00-00Z.json",
  "previousPruneHash": "sha256:5e91…",
  "policy": { "keepVersionsForDays": 90 },
  "removed": [ { "path": "records/hubspot/deal/1844…/2026-06-01T06-00-12Z.json.age", "reason": "superseded-version" } ]
}
```

`reason` is `superseded-version`, `old-run-file` or `unreferenced-blob`. Prune records are kept forever and chain to the one before them: that is what lets `verify` tell a file removed on purpose from one that was lost, and makes a prune record edited or deleted afterwards visible.

Manifests are never removed, whatever the policy says. They are the integrity chain, and they are small.

Pruning never leaves a gap in what the store can answer. A record keeps every version inside the retention window **and** the newest version written before it, because that is the version in force at the window's start.

The record is written after the deletions, not before, so a prune interrupted halfway leaves files already gone and unrecorded — which `verify` reports, as it should. A record claiming a deletion that never happened would be worse.

## Run directory

`manifest.json` is the integrity record:

```json
{
  "format": 1,
  "runId": "2026-12-09T06-00-00Z",
  "startedAt": "2026-12-09T06:00:00Z",
  "finishedAt": "2026-12-09T06:04:51Z",
  "tool": "priorstate 0.1.0",
  "status": "complete",
  "previousRunId": "2026-12-08T06-00-00Z",
  "previousManifestHash": "sha256:7d31…",
  "files": [ { "path": "records/hubspot/deal/1844…/2026-12-09T06-00-12Z.json.age", "sha256": "sha256:a1b2…", "size": 2411 } ],
  "counts": { "hubspot": { "deal": { "created": 2, "updated": 41, "missing": 0, "deleted": 0 } } }
}
```

`status` is `complete`, `incomplete` (stopped at a quota or an error, with the cursor saved) or `failed`.

Because each manifest names the previous manifest's hash, the manifests form a chain. Removing or editing a run breaks it, and `verify` reports where.

`changes.json` holds per-type lists of created, updated, missing and deleted record ids, and for updates the fields that changed and counts per field and actor. `report.md` is the same information for a person to read. `alerts.json` records what was raised and where it was sent.

## Index

There is none, and the format no longer reserves a place for one.

An `index/checkpoint-<runId>.json` was specified here, listing every record id with its current version file and content hash. It was dropped after measurement: `scripts/bench.ts` showed a steady-state run already costs about 0.04ms per record, and a first run's cost is nearly all in writing files, which an index does not help. A format should not carry a file nothing writes.

## State

`state/<connector>.json` holds the cursors a connector needs to resume: the last modification timestamp seen per type, the time of the last full listing, and any opaque vendor cursor. Cursors advance only after the versions they cover are written and the manifest is saved, so an interrupted run repeats cleanly.

## Lock

`lock.json` holds the run id, host, process id and a refresh timestamp. It is created with a conditional write, so two runs cannot both hold it. A lock whose refresh is more than an hour old can be taken over, and the takeover is recorded in the run report.

## Encryption

With encryption on, each file is encrypted to the recipients in `store.json` using age, and `.age` is appended to its name. The backup host needs only the public key, so it can write backups but cannot read earlier ones.

To read any file by hand:

```sh
age -d -i /path/to/private-key.txt records/hubspot/deal/18446744073709551616/2026-12-09T06-00-12Z.json.age
```

## Reading a store without this tool

1. `records/<connector>/<type>/` lists every record id as a directory.
2. Each record directory lists its versions by time.
3. Decrypt a version file with `age` if encrypted; the result is JSON.
4. `data` holds the vendor's own record. `attachments[].sha256` points into `blobs/`.

### The reader script

Those four steps are implemented in `read-store.mjs`, which every store carries a
copy of, and which also lives in [`examples/`](examples/) in the source
repository. It uses nothing but Node's own modules: no `npm install`, no build
step, no dependency that can rot. It only reads.

```sh
node read-store.mjs <store> types
node read-store.mjs <store> ids <connector> <type>
node read-store.mjs <store> versions <connector> <type> <id>
node read-store.mjs <store> get <connector> <type> <id> [--at <ISO 8601>]
node read-store.mjs <store> export <connector> [--type <type>] [--at <ISO 8601>]
```

`--at` is the part that matters: it reads the store as it stood at that moment,
by taking the newest version written at or before it.

The script does not decrypt. Re-implementing age would be neither short nor
dependency-free, so on an encrypted file it prints the exact `age -d -i` command
to run instead of guessing.

It is covered by the test suite, which builds stores with this project's own
storage layer and then drives the script as a separate process — including the
copy found inside the store. So the instructions above stay true rather than
merely having been true once.

## Compatibility

`format` is 1. A reader must refuse a format number it does not know. New optional fields may be added within version 1; a field is never removed or given a new meaning without raising the version. Every release reads all earlier format versions.
