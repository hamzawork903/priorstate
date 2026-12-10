# Prior art: open-source backup for business SaaS tools

**Checked 9 December 2026.** This file records what exists, how deeply each item was checked, and what is still missing.

## Verdict

**The gap is real for the combination this project targets.**

No open-source tool was found that backs up HubSpot and Jira Cloud to user-owned storage with mass-change alerts. But three narrower claims must not be made:

- **Jira backup alone is taken.** `jira-project-backup-restore` (MIT) already backs up *and restores* Jira Cloud projects. This project must not present Jira backup as new.
- **Backup engines exist.** Plakar is a mature, active backup engine with a plugin SDK. It has no HubSpot, Jira, Slack or Confluence integration today, but it could add them.
- **Mass-change alerting is not new.** See the correction below. ProBackup ships it commercially.

What is unclaimed: **HubSpot backup on the open side** (effectively empty), and **mass-change detection in any open-source tool** (none found, for any SaaS app).

### Correction, 9 December 2026

The original verdict said mass-change detection was unclaimed outright. That
was wrong, and it was the single most load-bearing claim in this file.

**ProBackup has "Smart Alerts"**, on its Pro and Premium plans, described as
flagging an unusual number of changed or deleted records — the example given is
a sudden drop in backed-up contacts, so a mass deletion is caught in hours.
That is the same idea as this project's mass-deletion detector.

What this changes:

- The README and any description of this project **must not** say that alerting
  on mass changes is something nothing else does. It must say "open-source" or
  "self-hosted" when making that claim.
- What still appears unclaimed, on the evidence found: alerting on a **bulk
  overwrite** judged by how concentrated the new values are, rather than by
  volume alone. ProBackup's published descriptions are about counts of changed
  or deleted records; none states that a field-level overwrite raises an alert,
  or gives a threshold. **This is vendor marketing copy, not documentation, and
  it is not strong evidence either way.** Treat the distinction as unconfirmed
  rather than as a differentiator, until someone reads ProBackup's product
  documentation or tests it.
- Rewind: no alerting feature found in its materials. Absence of evidence only;
  its product pages were not read in full.

## How this was checked

| Source | What was done |
|---|---|
| GitHub repository search (public API) | 14 queries, top 15 by stars: `jira backup`, `hubspot backup`, `saas backup`, `saas backup self-hosted`, `slack backup`, `confluence backup`, `notion backup`, `github backup`, `plakar`, `kloset integration`, `backup jira hubspot`, `saas backup jira slack notion`, `backup saas apps s3 self-hosted`, `saas data backup open source` |
| Plakar organisation | All 39 repos listed; integration build recipes read file by file; the bounty programme and its funded issues read; the whole organisation's issues searched for `jira`, `hubspot`, `slack`, `confluence`, `salesforce`, `google workspace` |
| Vendor documentation | HubSpot restore docs, HubSpot 2026-03 OpenAPI specs, Atlassian backup and export docs, Atlassian Backup and Restore overview |
| npm registry | Licence and dependency checks for every planned dependency |

Evidence labels: **Code** = repository files or API metadata read. **Docs** = README or official documentation read. **Summary** = search result or listing only.

Limits: GitHub search ranks by stars and only the top 15 per query were examined, so smaller repositories certainly exist. Nothing was installed or run. No commercial product was trialled.

## Open-source projects

| Project | What it really does | Licence | Activity | Evidence | What is missing versus this project |
|---|---|---|---|---|---|
| [Plakar](https://github.com/PlakarKorp/plakar) | Backup engine with an encrypted, deduplicated, immutable store (Kloset) and a Go plugin SDK. About 45 integrations | ISC | 2,495 stars, active daily | Code (all org repos, every integration recipe, bounty issues) | Integrations are almost all infrastructure: databases, VMs, Kubernetes, cloud storage, LDAP. The only SaaS ones are Notion (official), GitHub (community, by `tienou`), IMAP, n8n (in development) and Office 365 — and the Office 365 one is **proprietary**, in the enterprise tier. No Jira, HubSpot, Slack or Confluence integration or bounty. Funded bounties are Ceph, Longhorn, Harbor, OpenSearch, InfluxDB, MongoDB. Binary store, so backups are not readable without the tool. No change detection or alerts |
| [jira-project-backup-restore](https://github.com/davidmalko87/jira-project-backup-restore) | Python CLI, on PyPI. Backs up Jira Cloud projects (issues with all fields and changelog, comments, worklogs, attachments, boards, sprints) and restores them in five phases, resumably | MIT | 12 stars, created Mar 2026, last push Oct 2026 | Docs (README read in full) | Jira only. No HubSpot, no storage backends, no scheduling, no encryption, no versioning across runs, no change detection or alerts. **It restores, which this project will not until v0.4.** Its README cites Atlassian's March 2026 Backup Manager change as its reason to exist, the same change this project cites |
| [Alih](https://github.com/rinorouu/alih) | Go CLI. Local, portable, independently verified SaaS archives: SQLite data, raw API evidence, checksums, a recovery report. Read-only, local-first, fail-closed | Apache-2.0 | 0 stars, alpha, active Dec 2026 | Docs | Different apps (ClickUp reference connector, experimental Notion). No HubSpot or Jira. No change detection or alerts. Shares this project's "verifiable, readable archive" goal, and is worth watching |
| [slackdump](https://github.com/rusq/slackdump) | Slack export of messages, threads, files and users without admin rights | **AGPL-3.0** | 2,901 stars, active | Summary | Different app. Copyleft: read for ideas only, never copy code |
| [jira-backup-py](https://github.com/datreeio/jira-backup-py) | Python script that triggers Atlassian's own site backup and uploads the file to S3 | MIT | 81 stars, Aug 2026 | Summary | Depends on the Backup Manager whose restores Atlassian limited to 30 days in January 2026. One opaque archive file, not records. No versioning, no alerts |
| [go-hubspot-backup](https://github.com/patrykkalinowski/go-hubspot-backup) | Dumps a HubSpot account to disk | **GPL-3.0** | 2 stars, May 2025 | Summary | Copyleft. No versioning, storage backends, encryption or alerts. The only HubSpot backup tool found with any activity |
| [OpenUnlock](https://github.com/IK-Lv7/OpenUnlock) | Converts SaaS export files (ChatGPT, Notion, Slack) into readable formats. 11 services, 8 output formats | MIT | 0 stars, Sep 2026 | Docs | Converts exports you already have. It does not fetch, schedule or detect change |
| [notion-backup](https://github.com/darobin/notion-backup) and similar | Single-app export scripts for Notion, Confluence and Atlassian | Mixed | 439 stars (darobin), author says not actively maintained | Summary | One app each, no shared storage, versioning or alerts |
| [steampipe-plugin-jira](https://github.com/turbot/steampipe-plugin-jira), `-hubspot`, `-slack` | SQL query interface over live SaaS APIs | Apache-2.0 | 26, 1, 18 stars, active | Summary | Queries live data. It stores nothing and is not a backup |

**GitHub searches returning zero results:** `backup jira hubspot`, `saas backup jira slack notion`, `backup saas apps s3 self-hosted`, `saas data backup open source`.

## Commercial products

| Product | Covers | Pricing found | Evidence | Note |
|---|---|---|---|---|
| Rewind | Jira, Confluence, GitHub, HubSpot, Miro and others | About $4.00 per user per month for Jira at launch in 2022; AWS Marketplace listings around $4,000 a year for 100 Jira users | Summary | Hosted. Restores. No alerting feature found, but its product pages were not read in full |
| ProBackup | 22 platforms including Jira, HubSpot, Notion, Slack, GitHub | Sources conflict: $29 per user per month, or about $69 a month flat | Summary | Broadest coverage found. **Has "Smart Alerts" on Pro and Premium: an unusual number of changed or deleted records, such as a sudden drop in contacts.** The closest thing to this project's detectors |
| BackupLABS | GitHub, GitLab, Jira, Bitbucket, Trello, Notion, Shopify | Not found | Summary | Restores to source or as a ZIP |
| SimpleBackups | GitHub, GitLab, Notion, Linear | Not found | Summary | Hosted |
| CloudAlly (OpenText) | Microsoft 365, Google Workspace, Salesforce, Box, Dropbox | Not found | Summary | Enterprise. No Jira or HubSpot |

All are hosted: the vendor holds a copy of the customer's data. All restore, which this project will not do until v0.4.

## What the vendors themselves offer

| Vendor feature | What it is | Evidence |
|---|---|---|
| **HubSpot recycle bin** | Deleted records restorable for 90 days, up to 10,000 at a time. Some associated data is lost even after restore. A contact cannot be restored if an active contact now uses its email. GDPR deletions skip the bin and are purged within 30 days. Exporting from the bin is a public beta | Docs ([HubSpot](https://knowledge.hubspot.com/records/restore-deleted-records), updated 7 Oct 2026) |
| **HubSpot property history** | Every property value carries `sourceType`, `sourceId` and `sourceLabel`, available through `propertiesWithHistory` | Code (2026-03 OpenAPI spec) |
| **Atlassian Backup Manager** | Free site backup. Since 22 January 2026 it restores only backups 30 days old or less. Attachments need 48 hours between backups. Jira Cloud no longer produces a file restorable to Server or Data Center | Docs ([Atlassian](https://support.atlassian.com/jira-cloud-administration/docs/export-issues/)) |
| **Atlassian Backup and Restore** | Paid add-on, Premium and Enterprise plans only, priced by apps and users through a sales contact. Restores only into an empty app in the same organisation and region. Covers up to 300 GB and 7 million attachments. Atlassian describes it as for recent individual mistakes, not long-term retention or compliance | Docs ([Atlassian](https://support.atlassian.com/organization-administration/docs/overview-of-atlassian-backups/)) |

**Neither vendor undoes a bulk overwrite.** HubSpot's bin covers deletions; its per-record history is not a bulk undo. Atlassian's add-on restores into an empty site. This is the gap the alerts and the planned v0.4 revert aim at.

*The "no bulk undo" reading is mine, from the documentation. Neither vendor states it directly.*

## What is still missing

Nothing found has all of these together:

1. HubSpot and Jira Cloud in one tool.
2. Data on storage the user owns, in a format readable without the tool.
3. Every version kept, with point-in-time lookup.
4. **Detection of mass deletion and bulk overwrite, with alerts.**
5. A permissive licence and visible maintenance.

Item 4 is the one nothing **open-source** does, for any SaaS app. ProBackup
does something like it commercially; see the correction at the top of this
file. The honest claim is "the first open, self-hosted tool to do this", not
"the first tool to do this".

## Not checked

- Whether Rewind, ProBackup or BackupLABS alert on mass changes. **This decides whether the README can call the alerts unique or only "open and self-hosted".** It needs their feature pages read, and it is the most important open item.
- HubSpot's and Atlassian's API terms on bulk export and storing exported data.
- Whether HubSpot's top plans alert on bulk changes through audit logs.
- Plakar's SDK in depth; its Notion integration code.
- GitHub results beyond the top 15 per query; GitLab, Codeberg and other hosts.
- PyPI and other registries, beyond the packages named above.
- Whether any of these tools works when run. Nothing was installed.

Recheck before the repository goes public, and at each release.
