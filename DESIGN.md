# Design: backup and mass-change alerts for HubSpot and Jira Cloud

**Draft, 9 December 2026. Working name: `saas-backup`. No code exists yet.**

This document describes what the tool does, how it is built, and why. The build order and schedule are in [PLAN.md](PLAN.md). Facts about vendor APIs are marked **(verified)** when they were read in official docs on 9 December 2026, and **(to verify)** when they still need checking before the code depends on them.

---

## 1. Summary

A self-hosted command-line tool that runs on a schedule. It:

1. copies a company's HubSpot and Jira Cloud data to storage the company owns (a local disk or an S3-compatible bucket);
2. keeps every version of every record, in a documented format of plain JSON files that can be read without this tool;
3. compares each run with the previous one, and sends an alert when something looks like a mass deletion or a bulk overwrite;
4. later, reverses a bulk change in HubSpot from the stored copy (stage 3).

The headline is the alert, not the backup: **know within hours that a bot, a sync or a person wiped or overwrote your data, and have the copy to fix it.**

## 2. The problem

### 2.1 Vendors don't restore what you lose

SaaS vendors keep replicas so their service stays up. They generally do not restore one customer's data after that customer, an integration or an attacker deletes or corrupts it. This point is made consistently by backup vendors and analysts. Most of the sources have an interest in the answer, but none contradicts it.

### 2.2 What the vendors offer today

**HubSpot (verified):**
- A recycle bin keeps deleted records for 90 days and restores up to 10,000 records at a time ([HubSpot](https://knowledge.hubspot.com/records/restore-deleted-records)).
- Some associated data is lost even after a restore. Permanent (GDPR) deletions skip the bin.
- Exporting from the bin is a public beta.
- The bin covers deletions only. Nothing in it undoes a bulk overwrite, such as an automation setting the amount of 5,000 deals to zero. Per-record property history exists, but there is no bulk undo. *(The bulk-undo point is my reading of the docs, not a statement from HubSpot.)*

**Jira Cloud (verified):**
- Since 22 January 2026 the built-in Backup Manager restores only backups 30 days old or less ([Atlassian](https://support.atlassian.com/jira-cloud-administration/docs/export-issues/)).
- The newer Atlassian Backup and Restore is a paid add-on for Premium and Enterprise plans only. It is sold through sales and restores only into an empty Jira in the same organisation and region ([Atlassian](https://support.atlassian.com/organization-administration/docs/overview-of-atlassian-backups/)).
- Atlassian describes it as for recent, individual mistakes, not long-term retention.
- Free and Standard customers have no supported way to get a usable, long-lived copy.

### 2.3 How data gets lost

- A misconfigured workflow, sync or integration bulk-edits thousands of records.
- An admin deletes or merges the wrong records, pipeline or project.
- A departing employee or a compromised account deletes work.
- A bulk import overwrites good values with bad ones.

Deletions are visible: the records are gone. **Bulk overwrites are silent.** The records still exist with wrong values, often for days before anyone notices. That is the case the alerts are built for.

## 3. Goals and non-goals

### Goals

| # | Goal |
|---|---|
| G1 | A complete, versioned copy of the chosen HubSpot and Jira data, on storage the user controls |
| G2 | A format readable without this tool: plain JSON, a documented layout, an open encryption format |
| G3 | Point-in-time lookup: "this deal as it was on 3 November" |
| G4 | A per-run change report, and alerts for mass deletion and bulk overwrite |
| G5 | Tamper-evident and verifiable: a `verify` command proves the copy is complete and unchanged |
| G6 | Safe by default: read-only credentials, encryption on, no telemetry, nothing leaves the user's infrastructure except alerts they configure |
| G7 | Runs unattended in Docker or cron, and resumes after interruption |

### Non-goals (for all stages unless noted)

- **Not a hosted service.** No multi-tenant mode, no accounts, no billing.
- **Not real time.** Runs are scheduled, every 1 to 24 hours. Alerts arrive after the next run, not the moment the damage happens.
- **No restore in v0.1.** HubSpot bulk revert is stage 3. Jira restore is stage 4 and may stay partial.
- **Not a migration tool.** It does not copy data between accounts or vendors.
- **Not everything in each app.** Stage 1 covers the core CRM objects in HubSpot and issues in Jira. Marketing emails, workflows, dashboards, Confluence pages, Jira automation rules and similar are out of scope until listed in a later stage.
- **Not a compliance product.** It can produce evidence an auditor asks for (stage 5). It does not make anyone compliant.
- **Not a full Atlassian or HubSpot replacement for disaster recovery.** If a whole account is lost, this tool holds the data, but rebuilding an account with its configuration is not something it automates.

## 4. Users and scenarios

| Who | What they need |
|---|---|
| Operations or RevOps lead at a 20 to 500 person company on HubSpot | To know if a bad import or workflow damaged deals or contacts, and to put values back |
| Jira admin on a Free or Standard plan | A long-lived, browsable copy of all projects that Atlassian no longer provides on their plan |
| IT or platform engineer | A backup that runs in their own infrastructure, with keys they hold and logs they can audit |
| Agency managing tools for several clients | One instance per client, each writing to the client's own bucket |

**Scenario A: a bulk overwrite.** At 02:00 a sync tool maps the wrong field and sets `amount` to 0 on 4,200 deals. The 06:00 run sees 4,200 deals changed, all on one field, all to the same value, all by one integration. It sends an alert listing the field, the count, the actor and ten example deal ids. The admin opens the run report, confirms the damage, and (from stage 3) runs `saas-backup revert --run <id> --field amount --dry-run`.

**Scenario B: a mass deletion.** A departing user deletes 600 Jira issues in one project. The next run's full id listing finds them missing. The alert says 600 issues, 18% of project OPS, disappeared since the last run. The admin uses `show` to read any of them as they were.

**Scenario C: an ordinary busy day.** 2,000 contacts are updated by a planned import. Field changes are spread across many fields with different values, the count is within the usual range for that weekday, and the import user was added to the allow list. No alert is sent. The change report still records it.

## 5. Related work

Checked 9 December 2026. "Code" means repository code or metadata was read; "docs" means the README or official docs; "summary" means search results only.

| Project | What it is | Licence | Activity | Evidence | How this project differs |
|---|---|---|---|---|---|
| [Plakar](https://github.com/PlakarKorp/plakar) | General backup engine (encrypted, deduplicated store) with about 45 integrations, almost all infrastructure | ISC | 2,495 stars, active | Code (org repos, integration recipes, bounty list) | No Jira, HubSpot, Slack or Confluence integration or bounty found. Its Office 365 integration is proprietary. Binary store, not readable without the tool. No change alerts |
| [jira-project-backup-restore](https://github.com/davidmalko87/jira-project-backup-restore) | Python CLI that backs up and restores Jira Cloud projects | MIT | 12 stars, Oct 2026 | Docs | Jira only, no HubSpot, no schedule or storage layer, no alerts. It already restores, which this project does not until stage 4. Cite it, and point Jira restore users to it |
| [Alih](https://github.com/rinorouu/alih) | Local, verified SaaS archive with a recovery report. ClickUp, experimental Notion | Apache-2.0 | 0 stars, alpha | Docs | Different apps. Shares the "verifiable, readable archive" idea. No alerts |
| [slackdump](https://github.com/rusq/slackdump) | Slack export | AGPL-3.0 | 2.9k stars | Summary | Different app. AGPL: read for ideas only, never copy |
| [jira-backup-py](https://github.com/datreeio/jira-backup-py) | Triggers Atlassian's own backup file and uploads it to S3 | MIT | 81 stars | Summary | Depends on the Backup Manager that Atlassian restricted in 2026 |
| go-hubspot-backup | HubSpot dump to disk | GPL-3.0 | 2 stars | Summary | Copyleft; no versions, no alerts |
| Rewind, ProBackup, BackupLABS, SimpleBackups | Commercial hosted backup | Closed | — | Summary | Hosted, per-user or per-GB pricing, data held by the vendor. They restore; this project mostly does not yet. Whether they offer mass-change alerts was **not checked** |
| Atlassian Backup and Restore, HubSpot recycle bin | Vendor features | Closed | — | Docs | See section 2.2 |

GitHub searches for `backup jira hubspot`, `saas backup jira slack notion`, `backup saas apps s3 self-hosted` and `saas data backup open source` returned no results.

**Claim this project can make:** no open-source tool found backs up HubSpot and Jira Cloud together to user-owned storage with mass-change alerts. **Claims it must not make:** that it is the only Jira backup (it is not), or that it replaces commercial tools that restore.

## 6. Architecture

```
                 ┌───────────────────────── saas-backup run ─────────────────────────┐
                 │                                                                    │
  HubSpot API ◀──┤  Connector: hubspot ─┐                                             │
                 │                      │   records,      ┌──────────┐   versions,    │
                 │                      ├─  attachments ─▶│   Core   │── manifests ──▶│──▶ Store
  Jira API   ◀──┤  Connector: jira ────┘   id listings   │          │   blobs        │    (local disk
                 │                                        │ - run    │                │     or S3)
                 │                                        │ - diff   │── run report ─▶│
                 │                                        │ - detect │                │
                 │                                        └────┬─────┘                │
                 │                                             │ alert (counts, ids)  │
                 └─────────────────────────────────────────────┼──────────────────────┘
                                                               ▼
                                                     webhook / email
```

Three layers with one-way dependencies:

- **Connectors** talk to one vendor API. They know nothing about storage, formats or alerts. They yield records and attachments as streams.
- **Core** runs a backup: it calls connectors, compares what it gets with the index of what is stored, writes new versions, detects suspicious change, and writes the run report.
- **Store** writes and reads files in the documented layout, applies encryption, and checks integrity. It knows nothing about vendors.

The core never imports a vendor client and a connector never touches the store. That keeps connectors small enough for others to write, and the format independent of any vendor.

### 6.1 Runtime

- TypeScript on Node.js (the current LTS line at build time). One binary-like package installed from npm, and a Docker image.
- A single process per run. No daemon in stage 1; scheduling is cron, a Kubernetes CronJob or Docker's own scheduler. A built-in scheduler can come later.
- One run at a time per store, enforced by a lock object in the store (section 8.6).

## 7. Connectors

### 7.1 Interface

```ts
interface Connector {
  id: "hubspot" | "jira" | string
  // Describes what the connector can back up and how it detects change.
  describe(): Promise<ConnectorInfo>
  // Checks credentials and scopes without reading data. Used by `saas-backup check`.
  check(): Promise<CheckResult>
  // Records changed since the cursor, oldest first. Ends with the next cursor.
  changes(scope: Scope, cursor: Cursor | null): AsyncIterable<RecordEvent | CursorEvent>
  // Every id that currently exists in the scope. Used to detect deletions.
  listIds(scope: Scope): AsyncIterable<string>
  // Records the vendor reports as deleted, if it has such a view (HubSpot archive).
  listDeleted?(scope: Scope, since: Date): AsyncIterable<DeletedRecord>
  // Streams one attachment's bytes.
  fetchAttachment(ref: AttachmentRef): Promise<ReadableStream>
  // Small configuration objects backed up in full every run (fields, pipelines, statuses).
  snapshotConfig(scope: Scope): AsyncIterable<ConfigObject>
}

interface RecordEvent {
  type: string                  // "contact", "deal", "issue"
  id: string                    // the vendor's stable id, never a display key
  modifiedAt: string            // vendor timestamp, ISO 8601
  data: unknown                 // the record as the vendor returns it, unmodified
  related?: RelatedRef[]        // associations, links, parent
  attachments?: AttachmentRef[]
  changedBy?: Actor             // who made the latest change, if the vendor says
}
```

Rules every connector follows:

- **Store what the vendor returns.** The `data` field is the raw response for that record. Normalisation happens only when comparing, never when storing. A future restore needs the original shape.
- **Stable ids only.** Jira issue keys change when an issue moves project; the numeric issue id does not. HubSpot record ids are stable; merges are recorded as a deletion plus an update of the surviving record.
- **Read-only.** Stage 1 connectors make only GET requests, plus POST to search endpoints that do not change data.
- **Own HTTP client.** Connectors use the platform `fetch` with a shared rate limiter and retry policy, not vendor SDKs. This keeps the dependency list short and permissive (the official HubSpot Node SDK is ISC, outside the allowed list) and gives exact control over rate limits.

### 7.2 Rate limiting and retries

- A token bucket per connector and per endpoint class, configured from the vendor's published limits.
- Honour `Retry-After` and the vendor's rate-limit headers. Back off exponentially with jitter on 429 and 5xx.
- A run that hits a daily quota stops cleanly, records its cursor, and reports "incomplete: quota". It never records partial data as complete.

### 7.3 HubSpot connector

**API version.** HubSpot's v1 to v3 APIs become unsupported in September 2027 and v4 in March 2027 (verified, HubSpot changelog). The connector targets the date-based API from day one, for example `GET /crm/objects/2026-03/contacts` (verified path pattern), and records the API version in every stored record.

**Auth.** An account service key with read-only object scopes such as `crm.objects.contacts.read` (verified: service keys are in public beta since February 2026, are scoped per object, rotate with a 7-day grace period, and do not support webhooks, which this tool does not need). A legacy private app token is accepted as a fallback until HubSpot's 2027 cut-off.

**Objects in stage 1:** contacts, companies, deals, tickets, and the associations between them. Owners, pipelines and stages, and property definitions are backed up as configuration every run.

**Stage 2 additions:** notes, calls, emails, meetings and tasks (engagements); line items and products; custom objects.

**Detecting change:**
- *Incremental:* the CRM search endpoint, filtered on last-modified date greater than the cursor, sorted ascending.
  - Limits (verified): search returns at most 10,000 results per query, up to 200 per page, and five requests per second per account.
  - Newly changed records may take a few moments to appear in search.
- *Working round the 10,000 cap:* when a query reaches 10,000 results, the connector restarts the search from the last timestamp it saw, de-duplicating by id and version. A cursor overlap of a few minutes covers search lag.
- *Full listing:* `GET /crm/objects/2026-03/<type>` pages through every record with the `after` cursor (verified in the 2026-03 OpenAPI spec: cursor paging, no 10,000 cap; that cap applies to search only). It also accepts `associations`, `properties` and `propertiesWithHistory`. This runs on a schedule (default daily) and on the first run.
- *Deletions (verified, and the design depends on this):*
  - Search never returns archived records.
  - The list and get endpoints take `archived=true`, and every object carries `archived` and `archivedAt`. So deleted records can be listed directly, with the time they were deleted, rather than inferred.
  - The connector does both: it compares the full id listing with the index to find what disappeared, then lists archived records to confirm each one and record `archivedAt`. A record that is missing but not archived is reported as `missing`, not `deleted`, because it may have been merged or permanently deleted.
- *Who changed it (verified):* `propertiesWithHistory` returns each value with `timestamp`, `sourceType`, `sourceId` and `sourceLabel`, which identifies a user, an integration or an import. This is what the bulk-overwrite and actor-spike detectors use. It reduces the number of objects returned per request, so stage 1 requests history only for records the detectors flag.

### 7.4 Jira Cloud connector

**Auth.** An Atlassian API token for a dedicated read-only user. OAuth 2.0 (3LO) with read scopes is the second option; points-based quotas introduced on 2 March 2026 apply to OAuth and Forge apps but "API token-based traffic is not affected" (verified, Atlassian rate-limiting docs). Whether scoped, read-only API tokens are available is **to verify**.

**Data in stage 1:** issues (all fields), comments, worklogs, issue links, the changelog, and attachments, for the projects listed in the configuration. Projects, issue types, statuses, fields, versions and components are backed up as configuration every run.

**Detecting change:**
- *Incremental:* `POST /rest/api/3/search/jql` with JQL `project in (...) AND updated >= "<cursor>" ORDER BY updated ASC`, paging with `nextPageToken` (verified: the old `/search` endpoint is removed, and the new one has no total count or offset).
  - JQL date filters work to the minute, so the cursor overlaps by two minutes and results are de-duplicated by id and `updated`.
  - Known bugs with `nextPageToken` loops are guarded by a page limit and a repeat check.
- *Changelog:* `POST /rest/api/3/changelog/bulkfetch` for many issues at once. It was marked experimental when last reported, so it falls back to the per-issue changelog endpoint if it fails.
- *Comments and worklogs:* read from the issue fields. The connector pages the sub-resource endpoints only when the embedded list is truncated.
- *Deletions:* Jira has no endpoint that lists deleted issues (verified: community answers and Atlassian docs point to the audit log). So:
  - A scheduled full id listing (`fields=id`) is compared with the index. That gives "missing", which can mean deleted, moved to an unbacked-up project, or hidden by a permission change.
  - The audit records API can confirm deletions. Atlassian has proposed deprecating it (RFC-160, discussion scheduled for 14 December 2026), so it is optional and the tool works without it.
  - The report says "missing" unless deletion is confirmed.
- *Who changed it:* the changelog author on each change.

### 7.5 What a connector must document

Each connector ships a page listing exactly what it backs up, what it does not, the API version used, the scopes needed, the quota a typical run uses, and known gaps. The README links to these pages. Nothing is claimed that is not listed there.

## 8. Storage format

The format is the product's promise. If this project disappears, a user with the files, the documented layout and the standard `age` tool can read every record.

### 8.1 Layout

```
<store root>/
  FORMAT.md                         copy of the format spec, written on init
  store.json                        format version, connector list, encryption recipients (public keys)
  lock.json                         present only while a run is active
  records/
    hubspot/deal/123456789/
      2026-12-09T06-00-12Z.json.age one immutable file per stored version
      2026-12-10T06-00-08Z.json.age
    jira/issue/10042/
      2026-12-09T06-01-30Z.json.age
  blobs/
    sha256/ab/abcdef0123….age       attachments, stored once per content hash
  config/
    hubspot/2026-12-09T06-00-12Z/pipelines.json.age
  runs/
    2026-12-09T06-00-00Z/
      manifest.json                 what this run wrote, with checksums
      changes.json                  created, updated, missing, deleted, per type
      report.md                     human-readable summary
      alerts.json                   alerts raised, if any
  index/
    checkpoint-2026-12-07T06-00-00Z.json.age   full index: every record id and its current version
  state/
    hubspot.json                    cursors and last full listing time
    jira.json
```

Rules:

- **Immutable.** Files are written once and never overwritten. A new version of a record is a new file. Only `prune` deletes, and only by the retention policy.
- **One version file per change.** A version is stored only if the record's content hash differs from the stored current version, after removing fields that change on every read (to be listed per connector, such as computed counters).
- **Version file contents:** `{ "format": 1, "connector", "type", "id", "fetchedAt", "modifiedAt", "apiVersion", "changedBy", "data": <raw vendor record>, "related": [...], "attachments": [{ "name", "sha256", "size" }] }`.
- **Point-in-time lookup:** the version for time T is the newest version file with `fetchedAt` ≤ T. No index is needed to answer this for one record; the index makes listing fast.
- **Index:** a full checkpoint of every record id and its current version is written every N runs (default 7). Runs in between are deltas in `changes.json`. Any point in time can be rebuilt from the nearest checkpoint plus deltas.
- **Names are safe:** ids are encoded so that any vendor id is a valid file and S3 key.

### 8.2 Encryption

- **On by default.** Every file except `FORMAT.md`, `store.json`, `lock.json`, `manifest.json` and `state/*.json` is encrypted with [age](https://age-encryption.org), an open format with independent implementations. Those exceptions hold no record data.
- **Public-key encryption.** The backup machine holds only the recipient public key, so it can write backups but cannot read old ones. The private key is kept offline, or in a secrets manager, and is needed only to read or restore. A stolen backup host does not leak the archive.
- **Readable without this tool:** `age -d -i key.txt file.json.age` gives plain JSON.
- Encryption can be turned off for users who rely on encrypted storage instead; `check` warns when it is off.
- Library: the reference TypeScript age implementation (licence to verify; must be BSD, MIT or Apache-2.0, or encryption shells out to the `age` binary instead).

### 8.3 Integrity

- `manifest.json` lists every file the run wrote with its SHA-256, and includes the SHA-256 of the previous run's manifest. The chain makes silent edits or deletions detectable.
- `saas-backup verify` checks the chain, the checksums, that every version referenced by the index exists, and (with the private key) that files decrypt.
- With S3, the docs explain how to turn on bucket versioning and Object Lock so even the backup credentials cannot delete history.

### 8.4 Retention

`prune` keeps, by default, every version for 90 days, then one version per record per week for a year, then one per month. Deleted records are kept for the full retention period after deletion. Policies are configurable. Prune writes its own manifest of what it removed.

### 8.5 Storage backends

- **Local disk.** For a NAS, a mounted volume or testing.
- **S3-compatible.** AWS S3, Cloudflare R2, Backblaze B2, Garage and others through the AWS SDK for S3 (Apache-2.0). Not MinIO: its open-source builds were archived and withdrawn in 2026. Write-once behaviour uses conditional writes where the backend supports them (to verify per backend).

### 8.6 Concurrency and resume

- A run creates `lock.json` with a conditional write and refreshes it while running. A second run sees the lock and exits. A stale lock (no refresh for 1 hour) can be taken over, and the takeover is reported.
- Cursors in `state/` move only after the versions they cover are written and the manifest is saved. An interrupted run is repeated from the last saved cursor. Writing the same version twice is harmless because files are content-checked.

## 9. Change detection and alerts

### 9.1 The change report

Every run writes `changes.json` and `report.md` with, per connector and type:

- counts of created, updated, missing and confirmed-deleted records;
- for updates, how many records changed each field;
- the top actors by number of changes, where the vendor reports them;
- quota used, duration, and whether the run was complete.

### 9.2 Detectors

Each detector looks at one run's changes against recent history and produces findings with a severity.

| Detector | Fires when | Example |
|---|---|---|
| **Mass deletion** | Missing or deleted records in a scope exceed a share (default 5%) or a count (default 200) since the last run | 600 issues missing from project OPS (18%) |
| **Bulk overwrite** | One field changed on many records in one run (default 200 or 10% of the type) **and** the new values are concentrated (default: one value on 80% of them, or values set to empty) | `amount` set to 0 on 4,200 deals |
| **Unusual volume** | Total changes for a type exceed the median of the same weekday over the last four weeks by a factor (default 5×) | 31,000 contacts updated; usual Tuesday is 2,000 |
| **Actor spike** | One actor made most of a run's changes (default 80%) and is not on the allow list | Integration "Sync Bot" made 95% of 5,000 changes |
| **Run health** | A run failed, was incomplete, or no run completed within the expected interval | No successful run for 26 hours |

Design choices:

- **Static thresholds first, then baselines.** Until four weeks of history exist, only the fixed thresholds apply. The report says so.
- **Allow lists.** Known bulk actors (a nightly import user, a known integration) and planned windows can be excluded per detector.
- **Findings, not verdicts.** An alert says what was observed and gives examples. It does not claim damage. Users tune thresholds from the reports.
- **No machine learning in stage 1.** The rules must be explainable in one sentence each.

### 9.3 Alerts

- **Channels:** a generic JSON webhook (with a `text` field, so Slack and Mattermost incoming webhooks display it) and SMTP email.
- **Content:** detector, scope, counts, actor, run id, up to ten record ids, and the command to open the report. By default **no record contents** (no names, emails or deal titles) leave the user's infrastructure in an alert. Titles can be turned on.
- **One alert per finding per run**, grouped into one message per run, with a repeat suppression window so a long incident does not page every hour.

## 10. Command-line interface

| Command | What it does |
|---|---|
| `saas-backup init` | Writes a config file, creates the store, generates an age key pair and tells the user where to keep the private key |
| `saas-backup check` | Verifies credentials and scopes, store access and the lock, prints what a run would back up and an estimate of quota use. Changes nothing |
| `saas-backup run` | One backup run, then detection and alerts |
| `saas-backup report [run]` | Prints a run's report |
| `saas-backup show <connector> <type> <id> [--at <time>]` | Prints a record as it was at a time, and lists its versions |
| `saas-backup diff <connector> <type> <id> <time1> <time2>` | Field-level differences between two versions |
| `saas-backup verify` | Integrity check, section 8.3 |
| `saas-backup prune [--dry-run]` | Applies retention |
| `saas-backup export <connector> <type> --at <time> --to <dir>` | Writes decrypted plain JSON or CSV of a type at a point in time |
| `saas-backup revert ...` | Stage 3: section 12 |

Exit codes distinguish success, success with alerts, incomplete run, and failure, so cron or a monitoring system can act on them.

## 11. Configuration and secrets

- One JSON config file describes connectors, scopes (which HubSpot objects, which Jira projects), schedule-related settings (full listing interval), store, encryption recipients, detectors and alert channels.
- **Secrets never go in the config file.** Tokens and SMTP passwords come from environment variables or a file path (for Docker and Kubernetes secrets). `check` refuses to run if a secret appears in the config.
- A JSON Schema for the config is published, and the config is validated on every start.

## 12. Restore (later stages)

### 12.1 Stage 3: HubSpot bulk revert

The narrowest restore with the highest value, and the natural next step after an alert:

```
saas-backup revert hubspot --run 2026-12-10T06-00-00Z --type deal --field amount --dry-run
```

- Takes the records a run saw changing on the given fields, and sets those fields back to the values in the previous stored version.
- **Dry run by default.** It prints every change it would make, and writes the plan to the store.
- **Conflict check.** If a record changed again after the damaging run, it is skipped and listed, unless `--force` is given per record.
- **Separate credentials.** Revert needs a second service key with write scopes, configured separately, so the scheduled backup never holds write access.
- **Re-creating deleted records** is out of scope at first. Inside 90 days, HubSpot's recycle bin is the better tool, and the docs say so.

### 12.2 Stage 4: Jira

Restoring single issue fields, then single issues with comments, into the same site. The existing open-source tool `jira-project-backup-restore` already restores whole projects, so this project would only add what that tool lacks, if anything. To be decided after stage 3.

## 13. Security

| Concern | Design |
|---|---|
| Credentials | Read-only scopes for backup. Write credentials only for `revert`, configured separately. Secrets only from environment or secret files. Tokens redacted from logs and reports |
| Data at rest | age encryption on by default, public key on the backup host, private key offline |
| Data in alerts | Counts and ids only by default |
| Tampering | Manifest hash chain, `verify`, and documented S3 Object Lock |
| Supply chain | Few dependencies, all MIT, Apache-2.0 or BSD. Lockfile committed. Release builds reproducible from a tag. npm provenance on publish |
| Telemetry | None |
| Test data | Synthetic records only. Live tests run only against the maintainer's own free or developer test accounts, never customer accounts |
| Reporting | `SECURITY.md` with a private reporting route before the repo goes public |

## 14. Testing

| Level | What |
|---|---|
| Unit | Format writer and reader, hashing, the index, each detector, cursor logic, the rate limiter |
| Fake servers | Small in-repo HTTP servers that imitate the subset of the HubSpot and Jira APIs the connectors use, including pagination, the 10,000 search cap, minute-level JQL dates, `nextPageToken`, 429 responses and search lag. Driven by a scenario script: create, update, delete, bulk overwrite |
| End to end | Run the tool against the fake servers through a series of scenarios. Check stored versions, point-in-time lookups, `verify`, and that the right alerts fire, and no others |
| Fault injection | Kill a run midway and rerun; corrupt a file and expect `verify` to fail; lose the lock; quota exhaustion |
| Live (opt-in) | Against the maintainer's own HubSpot developer test account and free Jira site, filled with synthetic records. Never run in CI by default. Used to refresh the fake servers when APIs change |

All fixtures are synthetic. Recorded responses from live test accounts are reviewed before commit, and gitleaks runs on every commit.

## 15. Operations

- **Docker image** with a non-root user and a read-only root filesystem. An example `docker-compose.yml` with a scheduler, and a Kubernetes CronJob example.
- **Logs** are JSON lines to stdout, with a run id on every line.
- **Monitoring:** the exit code plus the run-health detector. A dead-man's-switch URL can be pinged on success.
- **Upgrades:** the format version is in `store.json`. A new release reads all older format versions. Format changes come with a migration note in `CHANGELOG.md`.

## 16. Dependencies (planned)

All licences are to be confirmed in week 1; anything outside MIT, Apache-2.0 or BSD is replaced.

| Need | Candidate | Licence (to verify) |
|---|---|---|
| S3 | `@aws-sdk/client-s3` | Apache-2.0 |
| Encryption | `age-encryption` 0.3.1 | BSD-3-Clause (verified) |
| CLI parsing | `commander` 15 | MIT (verified) |
| Config validation | `zod` 4 | MIT (verified) |
| Logging | `pino` 10 | MIT (verified) |
| Tests | `vitest` 5, `fast-check` 4 | MIT (verified) |
| Build and types | `typescript` 7, `tsx`, `@types/node`, `eslint` 10, `typescript-eslint` | Apache-2.0 and MIT (verified) |

HTTP uses the built-in `fetch`. No vendor SDKs.

**Two libraries were rejected on licence grounds (checked on npm, 9 December 2026):**

- `yaml` is ISC, which is outside the allowed MIT, Apache-2.0 and BSD list. **The config file is JSON**, validated with `zod`, which also gives a published JSON Schema for free.
- `nodemailer` is MIT-0, also outside the list as written. **v0.1 sends alerts by webhook only.** Email needs either a decision to allow MIT-0 or an SMTP client written against Node's `net` and `tls` modules, which is deferred to v0.3.

Runtime: Node.js 24 (current LTS line). `age-encryption` brings five `@noble` and `@scure` packages, all MIT, and they are the only third-party code that touches record bytes.

## 17. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Trust: a tool from one unknown author holding all company data | Slow adoption | Small dependency list, public-key encryption, read-only scopes, clear security policy, honest docs |
| HubSpot API churn (date-based versions, service keys still beta) | Connector breaks | Target the newest stable date version; record the version in every file; fake servers updated from live tests |
| Jira deletion detection is indirect | Missing vs deleted is ambiguous | Report "missing" honestly; confirm through audit records where available |
| Alert noise | Users mute the tool | Conservative defaults, allow lists, baselines after four weeks, every alert explainable |
| Quota use on large accounts | First runs take hours or hit daily limits | Resume from cursors; `check` estimates quota; full listings scheduled daily, not every run |
| No restore until stage 3 | Weaker than commercial tools | Say so plainly; stage 3 restore targets the most common damage (bulk overwrite) first |
| Atlassian widens its backup add-on to all plans | Jira half less needed | HubSpot is first for this reason; the alert value remains |
| Vendor API terms on bulk export and storage | Legal risk | Read HubSpot's and Atlassian's API terms before the first release |

## 18. Facts to verify

### Verified on 9 December 2026

Read in HubSpot's own 2026-03 OpenAPI specification (`GET /crm/objects/2026-03/contacts` and `/{contactId}`):

1. **List endpoints take `archived=true`**, and every object carries `archived` and `archivedAt`. Deleted records can be listed directly with their deletion time. *The design's deletion detection depends on this and now holds.*
2. **List endpoints page with an `after` cursor** and take `associations`, `properties` and `propertiesWithHistory`. No 10,000 cap applies to them; that limit is search-only.
3. **`propertiesWithHistory` returns `timestamp`, `sourceType`, `sourceId` and `sourceLabel` per value.** This gives the actor behind each change, which the bulk-overwrite and actor-spike detectors need. It reduces the objects returned per request, so it is requested only for flagged records.
4. **Dependency licences** (npm registry): `age-encryption` 0.3.1 is BSD-3-Clause; `commander`, `zod`, `pino`, `vitest`, `fast-check` and `tsx` are MIT; `typescript` 7 is Apache-2.0; `@aws-sdk/client-s3` is Apache-2.0. `yaml` is ISC and `nodemailer` is MIT-0, both outside the allowed list; see section 16 for what replaced them.

### Checked later, during implementation

10. **Conditional writes on S3-compatible stores.** Cloudflare R2 documents
    `If-None-Match` on `PutObject`, and MinIO's S3 compatibility page lists it.
    Backblaze B2 has been reported to answer `501 Not Implemented`, and older
    MinIO and Ceph builds may ignore it. Community reports, not vendor
    documentation, in the B2 case. *Resolved by not depending on the answer:
    `S3Backend.checkCapabilities` probes the bucket at open time and refuses
    both a store that rejects a conditional write and one that accepts a
    conditional write over an existing object. A compatibility list in a README
    goes stale; a probe does not.* Vindicated sooner than expected: on
    11 December 2026 `dl.min.io` began answering `410 Gone` for every
    community build, the open-source MinIO projects having been archived with
    no further security updates. The README recommendation was wrong within
    weeks of being written; the probe needed no change.

12. **Whether Rewind or ProBackup alert on mass changes.** **Yes, ProBackup
    does.** Its "Smart Alerts", on Pro and Premium plans, flag an unusual
    number of changed or deleted records — a sudden drop in contacts is the
    example given. *This falsified the original prior-art verdict.* The README
    and PRIOR-ART.md have been corrected: the claim is now "the first open,
    self-hosted tool to do this", not "the first tool to do this". Whether a
    field-level overwrite judged by value concentration raises a Smart Alert is
    not stated anywhere found, and the sources are vendor marketing rather than
    documentation, so that distinction is recorded as unconfirmed rather than
    used as a differentiator.

15. **Jira Cloud has no way to list deleted issues.** Checked 9 December 2026.
    There is no issue-level trash and no deleted-issue endpoint; the only
    trash Atlassian documents is at project level
    (`/rest/api/3/project/search?status=deleted`, 60 days). A request for a
    native issue recycle bin was rejected. *So the connector declares
    `listsDeleted: false` and every Jira deletion is recorded as "missing".
    Jira also answers `404` both for an issue that is gone and for one the
    account cannot see, which is the second reason not to call it confirmed.*
    Evidence is community answers and Atlassian's project-trash
    documentation, not a statement in the REST reference that the endpoint
    does not exist — an absence is hard to cite. If one appears, this becomes
    a capability change and nothing else.

16. **JQL datetimes have minute precision and carry no timezone.** Accepted
    formats are `yyyy/MM/dd HH:mm`, `yyyy-MM-dd HH:mm` and the date-only
    forms; seconds are a syntax error. The value is read in the authenticated
    account's timezone, while `updated` comes back in UTC. *So the connector
    reads the account's timezone from `/rest/api/3/myself`, formats the cursor
    in it with `Intl`, rewinds by the search lag and then floors to the
    minute, so every rounding error reads too much rather than too little.
    `check` also warns when this machine's clock disagrees with Jira's, since
    the rewind assumes they roughly agree.* An unquoted number is documented
    as milliseconds since the epoch, which would sidestep the whole problem;
    that is documented for JQL's field syntax generally rather than for
    `updated`, so it is not relied on.

### Still to verify

5. The maximum `limit` on 2026-03 list endpoints, and how far `propertiesWithHistory` reduces it.
6. HubSpot associations under date-based versioning, since the v4 associations API is unsupported from March 2027.
7. Rate limits that apply to HubSpot service keys specifically.
8. Whether Atlassian offers scoped, read-only API tokens for Jira Cloud.
9. Status of Jira's changelog bulk fetch endpoint, and the outcome of RFC-160 on audit records. *Partly settled: `POST /rest/api/3/changelog/bulkfetch` exists, takes `issueIdsOrKeys` and returns `issueChangeLogs`, and was marked experimental, with at least one report of a 404 on a site that should have had it. The connector treats a 404 as a fact about the site and falls back to one request per issue. Its page-size cap is not documented and a related v2 bug reported duplicate results at low `maxResults`, so no page size is assumed.*
11. HubSpot and Atlassian API terms on storing exported data.
17. **Whether the enhanced search endpoint's last page is signalled by `isLast`, by the absence of `nextPageToken`, or both.** Atlassian's reference pages could not be read (they render client-side), and third-party sources disagree. The connector stops on either signal. A reported fault where the endpoint returns the *same* token twice is treated as a vendor fault and stops the type with a clear message, rather than looping forever.
18. **Whether a run against a real Jira site matches the fake**, as item 14 asks for HubSpot.
13. **Whether the SigV4 implementation produces signatures AWS accepts.** The
    fake S3 re-signs with the same code, so the tests prove internal
    consistency, not compatibility. Only a run against a real endpoint settles
    this, and nothing should claim S3 support without one.
14. **Whether a run against a real HubSpot portal matches the fake.** Every
    test runs against a fake built from HubSpot's published specification. That
    catches a great deal and cannot catch what the specification gets wrong.
