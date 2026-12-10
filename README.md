# saas-backup (working name)

> **Status: design stage. There is no code yet and nothing can be installed.** This README describes what the first release is planned to do. See [DESIGN.md](DESIGN.md) and [PLAN.md](PLAN.md).

A self-hosted tool that backs up your HubSpot and Jira Cloud data to storage you own, keeps every version of every record, and alerts you when a run looks like a mass deletion or a bulk overwrite.

**Know within hours that a bot, a sync or a person wiped or overwrote your data, and have the copy to fix it.**

## The problem

SaaS vendors keep replicas so their service stays up. They generally do not restore your data after you, an integration or an attacker delete or corrupt it.

- **HubSpot** keeps deleted records in a recycle bin for 90 days and restores up to 10,000 at a time. Nothing undoes a bulk overwrite, such as an automation setting the amount of thousands of deals to zero.
- **Jira Cloud**'s built-in Backup Manager restores only backups 30 days old or less since January 2026. Atlassian's newer Backup and Restore add-on is paid and available only on Premium and Enterprise plans.

Deletions are visible. Bulk overwrites are silent: the records still exist, with wrong values, often for days before anyone notices.

## What v0.1 is planned to do

- Back up HubSpot contacts, companies, deals and tickets, with their associations and pipeline and property configuration.
- Store every version as plain JSON in a documented folder layout, on a local disk or an S3-compatible bucket.
- Encrypt with the open [age](https://age-encryption.org) format. The backup machine holds only the public key, so it can write backups but not read old ones.
- Write a change report for every run, and send a webhook alert on mass deletion or bulk overwrite.
- Show any record as it was at a point in time, and verify that the stored copy is complete and unchanged.

Jira Cloud support is planned for v0.2.

## What it does not do

- **No restore in v0.1.** Undoing a bulk change in HubSpot is planned for v0.4. Until then, the tool keeps the evidence and the old values; putting them back is manual.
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
