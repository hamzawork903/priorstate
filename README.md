# saas-backup (working name)

> **Status: in development, not released.** The HubSpot backup, the detectors and the command line all work and are covered by tests, including end-to-end tests against a fake HubSpot API. It has not yet been run against a real HubSpot portal, there is no published package, and the storage format may still change. See [DESIGN.md](DESIGN.md) and [PLAN.md](PLAN.md).

A self-hosted tool that backs up your HubSpot and Jira Cloud data to storage you own, keeps every version of every record, and alerts you when a run looks like a mass deletion or a bulk overwrite.

**Know within hours that a bot, a sync or a person wiped or overwrote your data, and have the copy to fix it.**

## The problem

SaaS vendors keep replicas so their service stays up. They generally do not restore your data after you, an integration or an attacker delete or corrupt it.

- **HubSpot** keeps deleted records in a recycle bin for 90 days and restores up to 10,000 at a time. Nothing undoes a bulk overwrite, such as an automation setting the amount of thousands of deals to zero.
- **Jira Cloud**'s built-in Backup Manager restores only backups 30 days old or less since January 2026. Atlassian's newer Backup and Restore add-on is paid and available only on Premium and Enterprise plans.

Deletions are visible. Bulk overwrites are silent: the records still exist, with wrong values, often for days before anyone notices.

## What works today

- Backs up HubSpot contacts, companies, deals and tickets, including the properties your portal defines rather than only HubSpot's defaults, plus pipeline and property configuration. Associations are opt-in per type.
- Stores every version as plain JSON in a [documented folder layout](FORMAT.md), on local disk or in any S3-compatible bucket (AWS, MinIO, Garage, Wasabi, R2), writing a new version only when a record's content actually changes.
- Encrypts with the open [age](https://age-encryption.org) format. The backup machine holds only the public key, so it can write backups but not read old ones.
- Detects mass deletion, bulk overwrite, unusual volume, actor spikes and its own failures; writes a report every run and sends a webhook alert, once per incident rather than once per run.
- Shows any record as it was at a point in time, and verifies that stored files match what each run recorded and that the run chain is unbroken, without needing the private key.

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

Exit codes: `0` clean, `1` failed, `2` finished with findings.

To encrypt, run `node dist/main.js keygen --out age.key`, put the printed
recipient in the config, and keep `age.key` off the backup host.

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

The bucket must support conditional writes (`If-None-Match`), because that is
how the run lock works. This is checked when the store is opened, not during an
incident.

## Still to come before v0.1

- A Docker image, and a run against a real HubSpot portal.
- Jira Cloud support is planned for v0.2.

## What it does not do

- **No restore.** `saas-backup restore` exists only to tell you it is not implemented. Undoing a bulk change in HubSpot is planned for v0.4. Until then the tool keeps the evidence and the old values; putting them back is manual.
- **Not yet run against a real HubSpot portal.** Everything is tested against a fake HubSpot API built from the published documentation. That catches a great deal, and it does not catch what the documentation gets wrong.
- **Not real time.** It runs on a schedule. An alert arrives after the next run, not the moment damage happens.
- **Not everything in each app.** v0.1 covers HubSpot's core CRM objects only. Marketing emails, workflows, dashboards and engagements are not backed up.
- **Not a hosted service.** You run it yourself. There is no account, no cloud backend and no telemetry.
- **Not a compliance product.**

## Related work

Checked 9 December 2026. Details and evidence depth are in [DESIGN.md](DESIGN.md#5-related-work).

| Project | What it is | How this project differs |
|---|---|---|
| [Plakar](https://github.com/PlakarKorp/plakar) (ISC) | General backup engine with about 45 integrations, mostly infrastructure | No HubSpot or Jira integration found. Binary store. No change alerts |
| [jira-project-backup-restore](https://github.com/davidmalko87/jira-project-backup-restore) (MIT) | Backs up and restores Jira Cloud projects | Jira only, and it already restores, which this project does not yet. If you need Jira restore today, use it |
| [Alih](https://github.com/rinorouu/alih) (Apache-2.0) | Verified local SaaS archive for ClickUp and Notion | Different apps; no alerts |
| Rewind, ProBackup, BackupLABS | Commercial hosted backup | Hosted, priced per user or per GB, and they restore. Whether they alert on mass changes has not been checked |

## Licence

[MIT](LICENSE).
