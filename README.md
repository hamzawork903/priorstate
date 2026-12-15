<p align="center">
  <img src="assets/hero.svg" width="920" alt="saas-backup — self-hosted backup for HubSpot and Jira Cloud. Every version kept. Mass deletes and bulk overwrites flagged before you need the restore.">
</p>

<p align="center">
  <a href="#the-problem">Why</a> ·
  <a href="#what-it-looks-like">Demo</a> ·
  <a href="#try-it">Try it</a> ·
  <a href="#how-a-run-moves">How it works</a> ·
  <a href="#what-it-does-not-do">Limits</a> ·
  <a href="DESIGN.md">Design</a> ·
  <a href="FORMAT.md">Format</a> ·
  <a href="PRIOR-ART.md">Prior art</a>
</p>

> **Status: in development, not released.** `saas-backup` is a working name. The HubSpot and Jira Cloud backups, the detectors and the command line all work and are covered by tests, including end-to-end tests against fake HubSpot and Jira APIs. It has been run against a real HubSpot portal once, on 11 December 2026: credentials, first backup, incremental second run and `verify` all behaved. That portal was nearly empty, so the change detectors have still only ever seen synthetic data. It has not been run against a real Jira site or a real S3 bucket, there is no published package, and the storage format may still change. See [DESIGN.md](DESIGN.md) and [PLAN.md](PLAN.md).

A self-hosted tool that backs up your HubSpot and Jira Cloud data to storage you own, keeps every version of every record, and alerts you when a run looks like a mass deletion or a bulk overwrite.

**Know within hours that a bot, a sync or a person wiped or overwrote your data, and have the copy to fix it.**

## The problem

SaaS vendors keep replicas so their service stays up. They generally do not restore your data after you, an integration or an attacker delete or corrupt it.

- **HubSpot** keeps deleted records in a recycle bin for 90 days and restores up to 10,000 at a time. Nothing undoes a bulk overwrite, such as an automation setting the amount of thousands of deals to zero.
- **Jira Cloud**'s built-in Backup Manager restores only backups 30 days old or less since January 2026. Atlassian's newer Backup and Restore add-on is paid and available only on Premium and Enterprise plans.

Deletions are visible. Bulk overwrites are silent: the records still exist, with wrong values, often for days before anyone notices.

## What it looks like

A workflow sets `amount` to `0` on 300 of 400 deals. Nothing is deleted, so
nothing in HubSpot looks wrong. The next run says what happened, who did it,
and what the value used to be.

<p align="center">
  <img src="assets/demo.svg" width="920" alt="Terminal session: saas-backup notices that a workflow set the amount to zero on 300 of 400 deals, and the previous value is still readable in the store.">
</p>

<p align="center">
  <sub>Recorded against the in-repo fake HubSpot with invented records — no account was contacted.<br>
  The picture is generated from the bytes the CLI actually wrote: <code>npx tsx scripts/demo-capture.ts</code>.</sub>
</p>

## What works today

- Backs up HubSpot contacts, companies, deals and tickets, including the properties your portal defines rather than only HubSpot's defaults, plus pipeline and property configuration. Associations are opt-in per type.
- Backs up Jira Cloud issues with every field the site defines, their whole comment and worklog threads, links and parents, attachments, and the configuration a restore would need. Jira Cloud cannot list deleted issues, so a deletion is always reported as "missing", never as confirmed — the README for the connector says why.
- Stores attachments by content hash, so the same file attached to twenty issues costs one copy, and does not download a file it already has.
- Stores every version as plain JSON in a [documented folder layout](FORMAT.md), on local disk or in an S3-compatible bucket, writing a new version only when a record's content actually changes.
- Encrypts with the open [age](https://age-encryption.org) format. The backup machine holds only the public key, so it can write backups but not read old ones.
- Detects mass deletion, bulk overwrite, unusual volume, actor spikes and its own failures; writes a report every run and sends a webhook alert, once per incident rather than once per run.
- Shows any record as it was at a point in time, and verifies that stored files match what each run recorded and that the run chain is unbroken, without needing the private key.
- `diff` prints the values that changed between two stored versions of a record, and `export` streams every record as it stood at a given moment, one JSON object per line. Together they are the honest answer to "get my old values back" until a real restore exists.
- `prune` keeps a long-running store from growing forever. It shows its plan and deletes nothing until you pass `--yes`, it never removes a record's only version or a run's manifest, and it keeps the version in force at the start of the retention window so every record stays readable at every moment inside it. What it removed is written down, so `verify` still passes and a file that went missing on its own is still reported.

## How a run moves

<p align="center">
  <img src="assets/flow.svg" width="920" alt="Pipeline: the vendor API is read by a connector, written to a store you own as write-once encrypted versions, examined by detectors for mass deletes and bulk overwrites, and reported as a webhook, a run report and exit code 2.">
</p>

Only the last box leaves your machine, and only if you configure a webhook.
Findings carry counts, field names and hashes — never the values themselves —
so an alert can go to a channel without carrying your CRM into it. `diff` and
`export` are the deliberate exception: they print values, locally, to whoever
holds the private key.

## Try it

```bash
npm install && npm run build

node dist/main.js example-config > saas-backup.json   # then edit it
export HUBSPOT_TOKEN=...                              # a private app token
node dist/main.js init
node dist/main.js check                               # credentials and scopes, reads no data
node dist/main.js backup
node dist/main.js show
```

After a bad change, the two commands that answer "what did this look like
before?":

```bash
node dist/main.js diff hubspot deals 1844123          # what changed, with values
node dist/main.js export hubspot --at 2026-12-08T06:00:00Z > before.jsonl
```

Exit codes: `0` clean, `1` failed, `2` finished with findings.

### Adding Jira Cloud

To back up Jira Cloud, add a second connector. The token is an
[Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens);
the email is the account it belongs to, and is not a secret.

```json
{
  "kind": "jira",
  "site": "https://example.atlassian.net",
  "email": "you@example.com",
  "token": "${JIRA_API_TOKEN}",
  "projects": ["ENG"]
}
```

Leave `projects` out to back up every project the account can read. The account
needs Browse Projects on them, and nothing more; configuration it cannot read
is skipped rather than failing the run.

### Encrypting the store

To encrypt, run `node dist/main.js keygen --out age.key`, put the printed
recipient in the config, and keep `age.key` off the backup host.

### Keeping the copy off the backup host

To keep the backup somewhere other than the machine HubSpot's token lives on,
replace `store.path` with `store.s3`:

```json
"store": {
  "s3": {
    "bucket": "crm-backups",
    "region": "eu-west-2",
    "prefix": "hubspot-prod",
    "accessKeyId": "${AWS_ACCESS_KEY_ID}",
    "secretAccessKey": "${AWS_SECRET_ACCESS_KEY}"
  }
}
```

The bucket must support conditional writes (`If-None-Match: *`), because that
is how the run lock works. AWS S3 and Cloudflare R2 document support for it.
Backblaze B2 has been reported to answer `501 Not Implemented`, and older Ceph
builds may not support it either. Rather than rely on a compatibility list,
`saas-backup` probes the bucket when it opens the store: it refuses one that
rejects a conditional write, and also one that *accepts* a conditional write
over an object that already exists, since that would make the lock appear to
work while two runs wrote at once.

This page used to recommend MinIO. It no longer does: as of 11 December 2026
`dl.min.io` answers `410 Gone` for every community build, and says the
open-source MinIO Server, client and KES projects are archived, unmaintained,
and receive no security updates or advisories. Don't put backups behind it.

This has not yet been run against a real bucket of any kind. See
[SECURITY.md](SECURITY.md).

## Running it on a schedule

`backup` exits `0` clean, `1` failed, `2` finished with findings, so a
scheduler can tell the three apart. A cron line:

```cron
0 2 * * * cd /opt/saas-backup && node dist/main.js backup --log-json >>/var/log/saas-backup.log 2>&1
```

Or in Docker, with the store and config mounted in:

```bash
docker run --rm \
  -v /srv/backups/crm:/store \
  -v /etc/saas-backup.json:/app/saas-backup.json:ro \
  -e HUBSPOT_TOKEN -e JIRA_API_TOKEN -e ALERT_WEBHOOK_URL \
  saas-backup backup --log-json
```

Two runs cannot write to one store at once: the first takes a lock, and the
second says so and exits rather than interleaving. On `SIGTERM` a run finishes
the page it is on, saves its cursor and releases the lock, so a container
stopped mid-run loses nothing and the next run resumes where it left off. A
second `SIGTERM` exits immediately.

Add `prune` on a slower schedule once the store has history worth trimming:

```cron
0 4 * * 0 cd /opt/saas-backup && node dist/main.js prune --keep-days 90 --yes
```

## Speed

Measured against the fake HubSpot on a laptop, writing to local disk
(`npx tsx scripts/bench.ts`):

| | Per record | 50,000 records |
|---|---:|---:|
| First run, every record new | ~7.9ms | ~6.5 minutes |
| Later runs, nothing changed | ~0.04ms | a few seconds |

The first run is dominated by writing and flushing one file per record. Later
runs are incremental: they ask the vendor only for records changed since the
last run, so their cost follows how much actually changed, not how large the
portal is. Against a real API the vendor's rate limit will dominate both.

## Still to come before v0.1

- A run against a real HubSpot portal with enough data to exercise the detectors. The first live run, on 11 December 2026, backed up a portal holding two companies and nothing else, so it proved the connector, the store and the incremental path, and proved nothing about mass-change detection.
- A run against a real Jira site.
- A run against a real S3 bucket.
- A single green CI run. GitHub Actions has never started on this repository; see PLAN.md.

## What it does not do

- **No restore.** `saas-backup restore` exists only to tell you it is not implemented. Undoing a bulk change in HubSpot is planned for v0.4. Until then `diff` and `export` get the old values out of the store; putting them back into the vendor is manual.
- **Barely tested against real APIs.** One live HubSpot run against a nearly empty portal, on 11 December 2026. No live Jira run, no live S3 run, and no live run large enough to trigger a single detector. Everything else is tested against fake APIs built from the published documentation. That catches a great deal, and it does not catch what the documentation gets wrong. Two Jira behaviours the documentation does not settle — whether `changelog/bulkfetch` exists on every site, and how the enhanced search endpoint signals its last page — are coded defensively rather than assumed.
- **Jira deletions can only ever be "missing".** Jira Cloud has no issue-level trash and no endpoint that lists deleted issues, and it answers `404` both for an issue that is gone and for one your account cannot see. So the tool reports issues that stopped appearing, and does not claim to know why.
- **Not real time.** It runs on a schedule. An alert arrives after the next run, not the moment damage happens.
- **Not everything in each app.** HubSpot's core CRM objects and Jira issues. HubSpot marketing emails, workflows, dashboards and engagements are not backed up, and neither are Jira boards, sprints, filters, dashboards or anything from Jira Service Management.
- **Not a hosted service.** You run it yourself. There is no account, no cloud backend and no telemetry.
- **Not a compliance product.**

## Related work

Checked 9 December 2026. Details, evidence depth and a correction to an earlier
claim are in [PRIOR-ART.md](PRIOR-ART.md).

**This is not the first tool to alert on mass changes.** ProBackup does it
commercially. What appears to be unclaimed is doing it in an open, self-hosted
tool, where the data stays in storage you own.

| Project | What it is | How this project differs |
|---|---|---|
| [Plakar](https://github.com/PlakarKorp/plakar) (ISC) | General backup engine with about 45 integrations, mostly infrastructure | No HubSpot or Jira integration found. Binary store. No change alerts |
| [jira-project-backup-restore](https://github.com/davidmalko87/jira-project-backup-restore) (MIT) | Backs up and restores Jira Cloud projects | Jira only, and it already restores, which this project does not yet. If you need Jira restore today, use it |
| [Alih](https://github.com/rinorouu/alih) (Apache-2.0) | Verified local SaaS archive for ClickUp and Notion | Different apps; no alerts |
| [ProBackup](https://www.probackup.io/integration/hubspot) | Commercial hosted backup, 22 platforms | **Its "Smart Alerts" already flag an unusual number of changed or deleted records**, on paid tiers. The closest thing to this project's detectors. It is hosted, so the vendor holds a copy of your data, and it restores, which this does not |
| Rewind, BackupLABS | Commercial hosted backup | Hosted, priced per user or per GB, and they restore. No alerting feature found in Rewind's materials, though its pages were not read in full |

## Licence

[MIT](LICENSE).
