# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

Nothing is released yet. The storage format is documented in
[FORMAT.md](FORMAT.md) and is at version 1, but it may still change before
v0.1.0; when it does, the change will be listed here.

### Changed

- **Renamed from `saas-backup` to `priorstate`.** The old name was generic
  enough to be unsearchable, overclaimed by implying SaaS in general when the
  tool covers two applications, and described the uninteresting half. The new
  name is the question the tool answers. The package, its `bin`, the default
  config filename (`priorstate.json`), the Docker image and every document
  moved with it.
- **The README was rebuilt around scanning rather than reading.** A commands
  table, a table of what each connector covers, and configuration folded into
  collapsed sections. No limit was softened: "What it does not do" keeps every
  item and now says why it exists.

### Fixed

- **A changed record could be reported as unchanged.** `flatten` marked the
  root of a record with an empty path prefix, but `""` is a key JSON allows.
  A top-level field named `""` therefore produced the empty path, was mistaken
  for the root and dropped: `{"": false}` flattened to nothing, exactly like
  `{}`, and `diffFields` found no change between them. `{"": {a: 1}}` collided
  with `{a: 1}` the same way. The content hash moved, so a new version was
  stored, with no field change to explain it — and `changedValues`, which
  feeds the run report and the detectors, shared the blind spot. A backup tool
  saying "nothing changed" about a record that did change fails at the one
  thing it exists to do. The root is now marked by a value no key can produce.
  Found by the property test asserting that a moved content hash always yields
  at least one field change; fast-check draws a new seed each run, so it sat
  latent until a run generated `""` as a key. The four counterexamples are now
  pinned as ordinary tests, so this no longer depends on a lucky seed.

- **The Jira connector could not read any real site.** A first run with no
  project list in the config built the query `ORDER BY updated ASC` and
  nothing else, and Jira Cloud refuses a query with no restriction on
  `/rest/api/3/search/jql`: "Unbounded JQL queries are not allowed here."
  Every real first run on a default config would have failed. The fake Jira
  server accepted it, so 39 tests passed against a connector that could not do
  its job — the one rule the fake did not enforce, despite its own comment
  warning that a fake more permissive than Jira lets the connector learn a
  query a real site rejects. The connector now adds `project is not EMPTY`
  when it has no other restriction: every issue is in a project, so it matches
  everything and changes no result. The fake now rejects an unbounded query
  with Atlassian's own message, which turns every other Jira test into a guard
  against this returning. Found by the first live Jira run, on 15 December
  2026.

### Added

- **A first live run against a real Jira site.** On 15 December 2026 the Jira
  connector ran against a real Atlassian site: credentials, a first backup, an
  incremental second run that wrote nothing, and `verify`. Counts: 2 projects,
  12 issue versions, 7 configuration snapshots, 3 attachment blobs, 2 issues
  carrying links; `verify` checked 2 runs and 22 files and found no problems.
  Two behaviours were confirmed rather than assumed:
  `/rest/api/3/changelog/bulkfetch`, which is experimental and the reason the
  per-issue fallback exists, is present and returns the shape the parser
  reads; and `accountType: "atlassian"` maps to `user`.

- **A dependency-free reader, and every store now carries one.** FORMAT.md
  promised two things it was not delivering: that a copy of the specification
  is written into every store, and that a short reader script ships alongside
  it. Neither was true. Both are now. `Store.create` writes `FORMAT.md` and
  `read-store.mjs` into the store root, and refuses to create a store it
  cannot write them into, so a packaging mistake fails loudly instead of
  producing a store that quietly breaks the promise. The script uses nothing
  but Node's own modules and can list types and ids, list a record's versions,
  print a record as it stood at any past moment, and stream the whole store as
  JSONL. It does not decrypt: on an `.age` file it prints the exact
  `age -d -i` command rather than re-implementing age. Eighteen tests drive it
  as a separate process against stores built by the real storage layer,
  including the copy found inside the store, covering percent-encoded record
  ids, tombstones, reading at a past moment, and an unknown format version.

- **A first live run against a real account.** On 11 December 2026 the HubSpot
  connector ran against a real portal: credentials, a first backup, an
  incremental second run that wrote no duplicate versions, configuration
  snapshots and `verify` all behaved. HubSpot's new service keys, which have
  replaced private apps on newer accounts, authenticate exactly like the
  tokens they replace, so no code changed. The portal held two companies and
  nothing else, so no detector has yet fired against real data.

- **An illustrated README.** A banner, an animated terminal and a diagram of
  the pipeline, all as self-contained SVGs under `assets/` — no external
  services, no tracking pixels, and each one still readable when a renderer
  honours `prefers-reduced-motion`. The terminal is not a mock-up:
  `scripts/demo-capture.ts` drives the CLI against the in-repo fake HubSpot
  and draws `assets/demo.svg` from the bytes it wrote, so the picture cannot
  drift from the tool without someone noticing. Re-run it after changing
  anything the demo shows.

- **Jira Cloud connector.** Issues with every field the site defines, whole
  comment and worklog threads (search truncates both), links and parents,
  attachments, change history by actor, and configuration. Cursors are
  formatted in the account's own timezone, because JQL datetimes carry none
  and a UTC query against a site in another zone skips or re-reads hours of
  changes. Jira Cloud cannot list deleted issues, so every Jira deletion is
  recorded as "missing" and never as confirmed.
- **Attachments.** Fetched only when a record's content hash says it changed,
  stored by content hash so a file attached to many records costs one copy,
  and never downloaded twice for the same vendor id. An attachment the vendor
  will no longer serve leaves a note instead of failing the run.
- **Configuration snapshots.** Written under `config/<connector>/<fetchedAt>/`
  as the format already specified; nothing wrote them before. An identical
  snapshot is not written again.
- **Volume baselines by weekday.** Once three runs on the same weekday exist
  inside the window, the volume detector compares a Wednesday against other
  Wednesdays. A weekly import otherwise makes every Monday look like an
  incident, and buries a real Sunday one. Weekdays are taken in UTC, so a
  finding does not depend on the timezone of whichever machine ran the backup.
- **A floor on the volume detector** (`unusualVolumeMinChanges`, default 50).
  Five times a quiet day is still a quiet day, and a detector that fires on
  twelve records gets muted.
- **`prune` and a retention policy.** Removes record versions outside the
  retention window, old run reports and attachments nothing refers to. It
  shows its plan and deletes nothing without `--yes`; it never removes a
  record's only version, a run's manifest, or the version in force at the
  start of the window; and it writes a chained prune record of what went, so
  `verify` still passes on a tidied store and a file that went missing on its
  own is still reported. There is no default retention window, on purpose.
- **`diff` and `export`.** `diff` prints the values that changed between two
  stored versions of a record; `export` streams every record as it stood at a
  moment, one JSON object per line. These are the only places field values
  leave the store, and both are asked for by a person who already holds the
  private key — run reports still carry hashes only.
- **Storage.** A content-addressed store of record versions on local disk, with
  atomic writes, a run lock that survives a crashed run, and a manifest chain
  that makes a deleted or edited run visible.
- **Encryption.** Optional age encryption. The backup host holds only a public
  key, so a stolen host or bucket yields nothing readable. Manifests and run
  reports stay in the clear so a store can be verified without the private key.
- **HubSpot connector.** Contacts, companies, deals and tickets. Reads the
  portal's own property schema rather than storing only HubSpot's defaults,
  reads past the 10,000-result search cap by narrowing the window, rewinds its
  cursor to cover the search index lag, and reads deletions from the archived
  listing so a deletion is a fact with a date rather than an inference.
- **Run loop.** Incremental runs with resumable cursors, saved only after the
  records they cover are written. A run stopped by a vendor quota reports
  "incomplete" and the next run continues from where it stopped.
- **Detectors.** Mass deletion, bulk overwrite, unusual volume, actor spike and
  run health. Fixed thresholds until four weeks of history exist. Findings
  report what was observed and show the arithmetic; they do not claim damage.
- **Reports and alerts.** A markdown report per run and a generic JSON webhook
  that Slack and Mattermost render. No field values leave the user's
  infrastructure. One message per run, with repeats suppressed for twelve hours.
- **Command line.** `init`, `keygen`, `check`, `backup`, `runs`, `show`,
  `verify`. Exit codes: 0 clean, 1 failed, 2 finished with findings.
- **Config.** Credentials are read from the environment via `${NAME}`, and the
  loader refuses a value that looks like a real credential written into the
  file.

### Fixed

- **The actor-spike finding reported a sample size as if it were the whole
  run.** Actors are attributed from a sample of the changed records, so a run
  that changed 300 of them announced "100% of the 200 changes". It now says
  the share is of a sample and gives the run's real total alongside. Found by
  reading the output the README demo captures.
- **Deletion detection for ids that are not path-safe.** The store listed
  record ids as encoded path segments, so an id containing a slash, a space or
  a non-ASCII character never matched the vendor's own id and the record would
  have been reported deleted on every run. Ids now come back as the vendor
  spells them, read from inside the file for ids too long to keep in a path.
  Neither HubSpot nor Jira issues such ids today, so nothing in practice was
  affected.

### Not included

- Restore. The `restore` command exists only to say it is not implemented.
- S3-compatible storage, a Docker image, and Jira Cloud.
- Any run against a real HubSpot portal. Every test runs against a fake HubSpot
  API built from the published documentation.
