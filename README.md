<p align="center">
  <img src="assets/banner.svg" width="920" alt="priorstate — what did this record look like before? Self-hosted backup for HubSpot and Jira Cloud. Every version kept.">
</p>

<p align="center">
  <b><a href="#the-problem">Why</a></b> ·
  <b><a href="#see-it-work">Demo</a></b> ·
  <b><a href="#quick-start">Quick start</a></b> ·
  <b><a href="#commands">Commands</a></b> ·
  <b><a href="#how-it-works">How it works</a></b> ·
  <b><a href="#what-it-does-not-do">Limits</a></b> ·
  <b><a href="#common-questions">FAQ</a></b> ·
  <b><a href="#related-work">Related work</a></b>
</p>

<p align="center">
  <sub>
    <a href="DESIGN.md">Design</a> ·
    <a href="FORMAT.md">Storage format</a> ·
    <a href="CONNECTORS.md">Writing a connector</a> ·
    <a href="PRIOR-ART.md">Prior art</a> ·
    <a href="PLAN.md">Plan</a> ·
    <a href="SECURITY.md">Security</a>
  </sub>
</p>

---

**`priorstate` answers one question: what did this record look like before?**

It copies your HubSpot and Jira Cloud data into storage you own, keeps every
version of every record, and tells you when a run looks like someone deleted
or overwrote data in bulk.

<sub><b>Status:</b> v0.1 in development · no restore yet · 452 tests ·
<a href="#what-it-does-not-do">read the limits</a> before making it your only copy.</sub>

---

## The problem

SaaS vendors keep replicas so *their service* stays up. They generally do not
restore *your data* after you, an integration or an attacker destroys it.

| | What you actually get |
|---|---|
| **HubSpot** | A 90-day recycle bin, restoring ≤10,000 records at a time. Nothing undoes a bulk *overwrite* |
| **Jira Cloud** | Backup Manager restores only backups ≤30 days old (since Jan 2026). The newer Backup and Restore add-on is paid, Premium and Enterprise only |

Deletions are loud. **Bulk overwrites are silent** — the records still exist,
holding wrong values, often for days before anyone notices.

---

## See it work

A workflow sets `amount` to `0` on 300 of 400 deals. Nothing is deleted, so
nothing in HubSpot looks wrong. The next run names what happened, who did it,
and what the value used to be.

<p align="center">
  <img src="assets/demo.svg" width="920" alt="Terminal session: priorstate notices that a workflow set the amount to zero on 300 of 400 deals, and the previous value is still readable in the store.">
</p>

<p align="center">
  <sub>
    Recorded against the in-repo fake HubSpot with invented records — no account was contacted.<br>
    Not a mock-up: <code>scripts/demo-capture.ts</code> drives the real CLI and draws the frame from the bytes it printed.
  </sub>
</p>

---

## Quick start

```bash
git clone https://github.com/hamzawork903/priorstate.git
cd priorstate && npm install && npm run build
```

```bash
node dist/main.js example-config > priorstate.json   # then edit it
export HUBSPOT_TOKEN=...                             # a service key or private app token

node dist/main.js init      # create the store
node dist/main.js check     # validate credentials and scopes — reads no data
node dist/main.js backup    # first run
```

After a bad change, the two commands that answer *"what did this look like before?"*:

```bash
node dist/main.js diff hubspot deals 1844123
node dist/main.js export hubspot --at 2026-12-08T06:00:00Z > before.jsonl
```

> **Exit codes** — `0` clean · `1` failed · `2` finished with findings.
> A scheduler can tell the three apart.

---

## Commands

| Command | What it does |
|---|---|
| `init` | Create a store, optionally encrypted |
| `check` | Validate credentials and scopes. Reads no record data |
| `backup` | Run every connector, detect, report, alert |
| `show` | Print a record as it stood at a point in time |
| `diff` | Show the values that changed between two stored versions |
| `export` | Stream every record as it stood at a moment, as JSONL |
| `verify` | Check stored files against what each run recorded. No private key needed |
| `prune` | Apply retention. Shows its plan; deletes nothing without `--yes` |
| `keygen` | Generate an age keypair |
| `restore` | **Not implemented.** Exists to say so |

---

## What it backs up

| | Covered |
|---|---|
| **HubSpot** | Contacts, companies, deals, tickets — including properties *your portal* defines, not just HubSpot's defaults. Pipelines and property configuration. Associations opt-in per type |
| **Jira Cloud** | Issues with every field the site defines, whole comment and worklog threads, links, parents, attachments, and the configuration a restore would need |

**And underneath:**

- **Write-once versions.** A new version is written only when a record's content actually changes. Nothing is ever overwritten in place.
- **Plain JSON, [documented layout](FORMAT.md).** Local disk or any S3-compatible bucket.
- **Every store carries its own reader.** A copy of the format specification and a
  dependency-free [`read-store.mjs`](examples/) are written into the store when it is
  created. If this project disappears, your backup is still readable with Node and
  nothing else — and that script is covered by the test suite, including the copy
  found inside the store.
- **Content-addressed attachments.** One file attached to twenty issues costs one copy, and is never downloaded twice.
- **[age](https://age-encryption.org) encryption.** The backup host holds only the public key — it can write backups but cannot read old ones.
- **Five detectors.** Mass deletion, bulk overwrite, unusual volume, actor spikes, and the backup's own health. One alert per incident, not per run.
- **Retention that cannot cut history.** `prune` never removes a record's only version or a run's manifest, and keeps the version in force at the start of the window. What it removed is recorded, so `verify` still passes.

---

## How it works

<p align="center">
  <img src="assets/flow.svg" width="920" alt="Pipeline: the vendor API is read by a connector, written to a store you own as write-once encrypted versions, examined by detectors for mass deletes and bulk overwrites, and reported as a webhook, a run report and exit code 2.">
</p>

### What an alert looks like

When a detector fires, this is the request that goes to your webhook —
captured from a real delivery, not written by hand
([full example, with the run report](assets/example-alert.md)):

```json
{
  "text": "[WARNING] hubspot: 1 finding in run 2026-12-15T08-40-36Z\n\n• [warning] 81 of 400 deals (20%) are gone since the last run...",
  "runId": "2026-12-15T08-40-36Z",
  "connector": "hubspot",
  "status": "complete",
  "findings": [
    {
      "detector": "mass-deletion",
      "severity": "warning",
      "summary": "81 of 400 deals (20%) are gone since the last run: 81 confirmed deleted, 0 no longer listed.",
      "evidence": { "deleted": 81, "totalBefore": 400, "share": 0.2025, "triggeredBy": "share" },
      "examples": ["deals-320", "deals-321", "deals-322"]
    }
  ]
}
```

Counts, field names, actor labels and record ids. **No field values, ever** —
so an alert can go to a shared channel without carrying your CRM into it.

**Only the last box leaves your machine**, and only if you configure a webhook.
Findings carry counts, field names and hashes — never the values themselves —
so an alert can go to a Slack channel without carrying your CRM into it.

`diff` and `export` are the deliberate exception: they print values, locally,
to whoever holds the private key.

---

## Configuration

<details>
<summary><b>Adding Jira Cloud</b></summary>

<br>

Add a second connector. The token is an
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
needs **Browse Projects** and nothing more; configuration it cannot read is
skipped rather than failing the run.

</details>

<details>
<summary><b>Encrypting the store</b></summary>

<br>

```bash
node dist/main.js keygen --out age.key
```

Put the printed recipient in the config and **keep `age.key` off the backup
host**. The host then holds only the public key: it can write new backups but
cannot read old ones.

</details>

<details>
<summary><b>Keeping the copy off the backup host (S3)</b></summary>

<br>

Replace `store.path` with `store.s3`:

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
builds may not support it either.

Rather than rely on a compatibility list, `priorstate` **probes the bucket** when
it opens the store: it refuses one that rejects a conditional write, and also
one that *accepts* a conditional write over an object that already exists,
since that would make the lock appear to work while two runs wrote at once.

> This page used to recommend MinIO. It no longer does: as of 11 December 2026
> `dl.min.io` answers `410 Gone` for every community build, and says the
> open-source MinIO Server, client and KES projects are archived, unmaintained,
> and receive no security updates or advisories. Don't put backups behind it.

**No live S3 run has happened yet.** See [SECURITY.md](SECURITY.md).

</details>

<details>
<summary><b>Running on a schedule (cron / Docker)</b></summary>

<br>

```cron
0 2 * * * cd /opt/priorstate && node dist/main.js backup --log-json >>/var/log/priorstate.log 2>&1
```

Or in Docker, with the store and config mounted in:

```bash
docker run --rm \
  -v /srv/backups/crm:/store \
  -v /etc/priorstate.json:/app/priorstate.json:ro \
  -e HUBSPOT_TOKEN -e JIRA_API_TOKEN -e ALERT_WEBHOOK_URL \
  priorstate backup --log-json
```

Two runs cannot write to one store at once: the first takes a lock, and the
second says so and exits rather than interleaving. On `SIGTERM` a run finishes
the page it is on, saves its cursor and releases the lock — a container stopped
mid-run loses nothing and the next run resumes where it left off. A second
`SIGTERM` exits immediately.

Add `prune` on a slower schedule once the store has history worth trimming:

```cron
0 4 * * 0 cd /opt/priorstate && node dist/main.js prune --keep-days 90 --yes
```

</details>

---

## Performance

Measured against the fake HubSpot on a laptop, writing to local disk
(`npx tsx scripts/bench.ts`):

| | Per record | 50,000 records |
|---|---:|---:|
| First run, every record new | ~7.9 ms | ~6.5 min |
| Later runs, nothing changed | ~0.04 ms | a few seconds |

The first run is dominated by writing and flushing one file per record. Later
runs ask the vendor only for records changed since the last run, so their cost
follows how much actually changed, not how large the portal is. **Against a
real API the vendor's rate limit will dominate both.**

---

## What it does not do

This section is the point. A backup tool that overstates itself is worse than
none, because you stop checking.

- **No restore.** `priorstate restore` exists only to tell you it is not implemented. Undoing a bulk change in HubSpot is planned for v0.4. Until then `diff` and `export` get the old values *out*; putting them back into the vendor is manual.
- **Barely tested against real APIs.** One live HubSpot run against a nearly empty portal (11 December 2026) and one live Jira run against a site of 2 projects and 12 issues (15 December 2026). No live S3 run, and no live run yet large enough to trigger a single detector. Everything else is tested against fakes built from published documentation — which catches a great deal, and cannot catch what the documentation gets wrong. The Jira run proved that point immediately: it found that the connector could not read *any* real site, because it sent a query Jira refuses and the fake accepted ([what happened](PLAN.md)). That is fixed. How the enhanced search endpoint signals its last page is still coded defensively rather than assumed.
- **Jira deletions can only ever be "missing".** Jira Cloud has no issue-level trash and no endpoint listing deleted issues, and answers `404` both for an issue that is gone and for one your account cannot see. So it reports issues that stopped appearing, and does not claim to know why.
- **Not real time.** It runs on a schedule. An alert arrives after the next run, not the moment damage happens.
- **Not everything in each app.** HubSpot core CRM objects and Jira issues only. Not HubSpot marketing emails, workflows, dashboards or engagements; not Jira boards, sprints, filters, dashboards or anything from Jira Service Management.
- **Not a hosted service.** You run it. No account, no cloud backend, no telemetry.
- **Not a compliance product.**

### Still to come before v0.1

- [ ] A real HubSpot run with enough data to exercise the detectors
- [x] A run against a real Jira site — done 15 December 2026; it found a bug that stopped the connector reading any real site
- [ ] A run against a real S3 bucket
- [ ] One green CI run — the workflow starts, but jobs are not being allocated a runner ([why](PLAN.md))

---

## Common questions

**Does HubSpot back up my data?**
HubSpot keeps replicas so *its service* stays available, plus a 90-day recycle
bin you can restore from, up to 10,000 records at a time. It does not undo a
bulk **overwrite**. If an automation writes the wrong value to 5,000 deals,
the previous values are not recoverable from HubSpot.

**Can I restore deleted HubSpot records?**
From the recycle bin, within 90 days, yes. After that — or if the records were
*changed* rather than deleted — no. `priorstate` keeps your own copy so the old
values survive either way, though it does not yet write them back into HubSpot
(see [What it does not do](#what-it-does-not-do)).

**How do I back up Jira Cloud?**
Atlassian's Backup Manager produces a site export, and since January 2026
restores only from backups 30 days old or less. The newer Backup and Restore
add-on is paid and limited to Premium and Enterprise plans. `priorstate` copies
issues, comments, worklogs, links and attachments to storage you own, on
whatever schedule you set.

**Is there an open-source alternative to Rewind, ProBackup or BackupLABS?**
This is one, for HubSpot and Jira Cloud specifically. The honest difference:
those are hosted services that **restore**, and this does not restore yet. If
restoring today matters more than owning the data, use one of them. See
[Related work](#related-work).

**Where does my data actually go?**
A directory on your disk, or an S3-compatible bucket you control. Plain JSON in
a [documented layout](FORMAT.md), optionally encrypted with [age](https://age-encryption.org).
There is no account, no vendor copy and no telemetry.

**Will it notice if a sync or integration corrupts records overnight?**
That is what it is for. Five detectors look at each run for mass deletion, bulk
overwrite, unusual volume, actor spikes and the backup's own health, and send
one alert per incident. It is **not real time** — a finding arrives with the
next scheduled run.

---

## Related work

Checked 9 December 2026. Evidence depth, and a correction to an earlier claim
of mine, are in [PRIOR-ART.md](PRIOR-ART.md).

> **This is not the first tool to alert on mass changes.** ProBackup does it
> commercially. What appears to be unclaimed is doing it in an **open,
> self-hosted** tool, where the data stays in storage you own.

| Project | What it is | How this differs |
|---|---|---|
| [Plakar](https://github.com/PlakarKorp/plakar) <sub>ISC</sub> | General backup engine, ~45 integrations, mostly infrastructure | No HubSpot or Jira integration found. Binary store. No change alerts |
| [jira-project-backup-restore](https://github.com/davidmalko87/jira-project-backup-restore) <sub>MIT</sub> | Backs up and restores Jira Cloud projects | Jira only — and it already restores, which this does not. **If you need Jira restore today, use it** |
| [Alih](https://github.com/rinorouu/alih) <sub>Apache-2.0</sub> | Verified local SaaS archive for ClickUp and Notion | Different apps; no alerts |
| [ProBackup](https://www.probackup.io/integration/hubspot) <sub>commercial</sub> | Hosted backup, 22 platforms | **Its "Smart Alerts" already flag unusual numbers of changed or deleted records**, on paid tiers — the closest thing to these detectors. Hosted, so the vendor holds a copy of your data. It restores; this does not |
| Rewind, BackupLABS <sub>commercial</sub> | Hosted backup | Hosted, priced per user or per GB, and they restore. No alerting feature found in Rewind's materials, though its pages were not read in full |

---

## Contributing

Issues and pull requests welcome — see [CONTRIBUTING.md](CONTRIBUTING.md), and
[CONNECTORS.md](CONNECTORS.md) if you want to add an application.

Found a security problem? [SECURITY.md](SECURITY.md) explains how to report it.

## Licence

[MIT](LICENSE) © hamzawork903
