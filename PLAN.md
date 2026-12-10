# Plan: building saas-backup

**Draft, 9 December 2026. Needs approval before any code is written.**

The design is in [DESIGN.md](DESIGN.md). This file covers the order of work, what each release contains, and how long it should take at about 8 hours a week.

## Principles

- **Every release is useful alone.** If work stops after any release, what exists still does a job.
- **Public early.** CLAUDE.md says a repo goes public when v0.1 works, within 2 to 4 weeks. So v0.1 is deliberately small: one connector, done properly.
- **HubSpot first, Jira second.** HubSpot has no maintained open-source backup, and its recycle bin does not undo bulk overwrites, which is exactly what the alerts catch. Jira already has a small open-source backup and restore tool.
- **Honest limits in every README version.** Each release says what it does not do yet.

## Releases

| Release | Contains | Useful because |
|---|---|---|
| **v0.1** | HubSpot: contacts, companies, deals and tickets, with associations and configuration. Local and S3 storage, open format, age encryption, change report, mass-deletion and bulk-overwrite alerts by webhook. Commands `init`, `check`, `run`, `report`, `show`, `verify`. Docker image | A HubSpot account gets a versioned copy it owns, plus a warning when a bulk change happens |
| **v0.2** | Jira Cloud connector: issues, comments, worklogs, links, changelog, attachments, configuration. `diff` and `export` commands | Jira Free and Standard users get the long-lived copy Atlassian no longer gives them, with the same alerts |
| **v0.3** | Detector baselines (unusual volume, actor spike), allow lists, run-health detector, email alerts, `prune` with retention policy | Fewer false alarms; safe to leave running for months |
| **v0.4** | HubSpot bulk revert with dry run, conflict check and separate write credentials. HubSpot engagements (notes, calls, emails, meetings, tasks) | Closes the loop: detect a bulk overwrite, then undo it |
| Later | Web UI for browsing and reports, an audit evidence report, Jira restore if still needed, more connectors (Slack, GitHub, Confluence), community connector guide | Decided after v0.4, based on what users ask for |

## Schedule at 8 hours a week

### Stage 0: before code (weeks 1 to 2, about 14 hours)

| Task | Hours |
|---|---|
| Work through DESIGN.md section 18 (facts to verify), especially the HubSpot 2026-03 list, archive and history endpoints and the Rewind/ProBackup alert check | 4 |
| Write PRIOR-ART.md from DESIGN.md section 5, with evidence depth per row | 2 |
| Write README.md first screen: problem, what v0.1 does, what it does not do, related work | 2 |
| Write FORMAT.md: the storage format spec from DESIGN.md section 8, with an example store | 3 |
| Confirm dependency licences; decide on email library and age implementation | 1 |
| Create a HubSpot developer test account and fill it with synthetic records using a seed script design (no code yet, just the record shapes) | 2 |

**Exit:** go or no-go. If the HubSpot list or archive endpoints do not work as the design assumes, the deletion-detection design is revised before any code.

### Stage 1: v0.1 (weeks 3 to 6, about 32 hours)

| Week | Work | Result |
|---|---|---|
| 3 | Repo setup per CLAUDE.md: `.gitignore`, MIT `LICENSE`, `.env.example`, gitleaks pre-commit hook, TypeScript, lint, vitest, CI. Store layer: local backend, layout, version files, manifest with hash chain, age encryption | Can write and read an encrypted store |
| 4 | HubSpot fake server (pagination, 10,000 search cap, search lag, 429s). HubSpot connector: full listing, incremental search with cursor windows, associations, configuration | Backs up the fake HubSpot correctly |
| 5 | Core run loop: cursors, resume, lock, index checkpoint and deltas. Change report. Mass-deletion and bulk-overwrite detectors. Webhook alerts | `run` works end to end against the fake server, and alerts fire on the bulk-overwrite scenario |
| 6 | S3 backend. `check`, `show`, `verify`. Docker image. Live test against the developer test account. README, connector page, `CHANGELOG.md` | **v0.1.0** |

### Going public (week 7, about 8 hours)

- gitleaks over the full history.
- `CONTRIBUTING.md`, `SECURITY.md`, issue templates.
- Clone into an empty folder and follow the README from scratch.
- Re-run the prior-art searches and update PRIOR-ART.md and the README's dated related-work section.
- Publish to npm and the container registry, only when you ask for it.

### Stage 2: v0.2 Jira (weeks 8 to 11, about 32 hours)

| Week | Work |
|---|---|
| 8 | Jira fake server: `search/jql` with `nextPageToken`, minute-level JQL dates, changelog, attachments |
| 9 | Jira connector: incremental search with overlap, issue fields, comments, worklogs, links |
| 10 | Changelog (bulk fetch with per-issue fallback), attachments as blobs, full id listing and "missing" detection, optional audit-record confirmation |
| 11 | `diff` and `export`. Live test against a free Jira site with synthetic issues. Docs. **v0.2.0** |

### Stage 3: v0.3 quieter alerts (weeks 12 to 14, about 24 hours)

Baselines by weekday, actor spike, allow lists, run health, email, retention and `prune`. **v0.3.0.**

### Stage 4: v0.4 HubSpot revert (weeks 15 to 19, about 40 hours)

Revert planning and dry run, conflict check, write path with separate credentials, fault-injection tests (partial failure, rate limits mid-revert), engagements connector. **v0.4.0.**

### Totals

| Milestone | Week | Cumulative hours |
|---|---|---|
| Go or no-go | 2 | 14 |
| v0.1.0 | 6 | 46 |
| Public | 7 | 54 |
| v0.2.0 | 11 | 86 |
| v0.3.0 | 14 | 110 |
| v0.4.0 | 19 | 150 |

Add about 25% for things going wrong: v0.1 by week 7 or 8, v0.4 in about six months.

**Riskiest estimates:**
- Week 4: the HubSpot 10,000 search cap and search lag may need more work than planned.
- Week 10: Jira deletion detection and the changelog fallback.
- Stage 4: writing back to HubSpot safely is where most of the hidden work is.

## Definition of done for each release

- All tests pass in CI; end-to-end scenarios run against the fake servers.
- One live run against the maintainer's own test account with synthetic data, recorded in the release notes (counts only).
- README states what the release does and does not do; connector pages updated.
- `CHANGELOG.md` entry; semantic version tag.
- No secrets in history (gitleaks clean).

## Decisions needed from you

1. **Name.** `saas-backup` is a working name. A name should not overclaim (it covers two apps, not "all SaaS").
2. **HubSpot before Jira?** Recommended for the reasons above. Jira first would show better to engineers, who use Jira more than HubSpot.
3. **Email library.** `nodemailer` is MIT-0, which is more permissive than MIT but not on the allowed list as written. Allow MIT-0, or ship webhook-only alerts in v0.1 (recommended) and decide later.
4. **Live tests in CI.** Keep live tests manual (recommended), or store test-account tokens as GitHub secrets for a nightly run.
5. **Restore scope.** Is HubSpot bulk revert in v0.4 the right first restore, or should a basic restore move earlier, before going public?
