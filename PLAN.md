# Plan: building priorstate

**Written 9 December 2026. Progress updated as work lands.**

The design is in [DESIGN.md](DESIGN.md). This file covers the order of work, what each release contains, and how long it should take at about 8 hours a week.

## Where this is now

Stages 0, 1 and 2 are written and tested. What is outstanding in each is a run
against a real account, which this machine has no credentials for and must not
be claimed without.

| Stage | State |
|---|---|
| Stage 0: before code | **Done.** DESIGN.md section 18 worked through; two findings changed the project, see below |
| Stage 1: v0.1 | **Done; first live HubSpot run 11 Dec 2026.** Store, encryption, HubSpot connector, run loop, five detectors, reports, webhook alerts, S3 backend, CLI, Docker image, 365 tests |
| Going public | Not started. gitleaks runs on every commit and over history in CI; `CONTRIBUTING.md`, `SECURITY.md` and issue templates are written |
| Stage 2: v0.2 Jira | **Done; first live Jira run 15 Dec 2026.** Jira connector with a fake Jira site, attachments, configuration snapshots, `diff` and `export`. The live run found one real bug, now fixed |

### Open problem: GitHub Actions is never given a runner

Pushed to GitHub on 10 December 2026. Two distinct failures, in order:

1. **While private**, every push ended in `startup_failure` with an empty
   workflow name and `path=BuildFailed` — GitHub would not compile the
   workflow set at all. Ruled out at the time: the YAML (it parses), `ci.yml`
   itself (a four-line `echo ok` workflow failed identically), the action
   versions (all exist), and the repository settings (Actions enabled,
   `allowed_actions: all`, both files registered `active`).

2. **Since going public on 15 December 2026**, the workflow compiles and the
   jobs queue, so that part is fixed — it was private-repo Actions billing.
   But all three jobs now end in `failure` after two to three seconds with
   `runner_name` empty and zero steps executed. Nothing in the repository
   runs. Re-running does not help; attempt 3 behaved identically.

A job that is never assigned a runner and dies in seconds is GitHub refusing
to allocate one, which on a public repository with free minutes points at an
account-level block — a spending limit or a past-due payment, which blocks
Actions across every repository. Confirming it needs the `user` scope on the
token for the billing endpoint; two attempts to grant it were not completed.

**Nothing in this repository has ever been checked by CI.** Every test result
quoted anywhere was produced locally.

Three things are not done and cannot be done here:

- ~~**A run against a real Jira site.**~~ Done, 15 December 2026, against a
  site holding 2 projects and 12 issues. It earned its place immediately: the
  connector could not read any real site at all. See "What the live Jira run
  found" below.

- **A real HubSpot run big enough to mean something.** Done once, on
  11 December 2026, against a portal holding two companies: `check`, a first
  backup, an incremental second run and `verify` all behaved, and HubSpot's
  new service keys authenticate exactly like the old private-app tokens, so
  no code changed. What it did not test is everything interesting — no
  contacts, deals or tickets existed, nothing changed between runs, and no
  detector fired. The connector is proven; the detectors are not.
- **A run against a real S3 bucket.** The SigV4 implementation is tested
  against a fake that re-signs with the same code, so the tests prove internal
  consistency, not that AWS would accept the signature.

Both are recorded in DESIGN.md section 18 and stated in the README. Neither
should be claimed as working until someone does it.

Two findings from Stage 0 changed the project:

- **ProBackup already alerts on mass changes.** The prior-art verdict was
  wrong on its most load-bearing point. The claim is now "the first open,
  self-hosted tool to do this". See the correction in PRIOR-ART.md.
- **Conditional writes vary across S3-compatible stores.** Resolved by probing
  the bucket at open time rather than keeping a compatibility list.

One planned item was dropped after measurement: the index checkpoint. A
benchmark (`scripts/bench.ts`) showed the steady-state run is already fast and
the first run's cost is all in writes, which an index would not help.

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

| Step | State |
|---|---|
| gitleaks over the full history | Done, 9 December 2026: 30 commits scanned, no leaks |
| `CONTRIBUTING.md`, `SECURITY.md`, issue templates | Done, plus `CONNECTORS.md` |
| Clone into an empty folder and follow the README from scratch | Done, and it found two real faults — see below |
| Re-run the prior-art searches | Partly: the ProBackup correction is in. Worth redoing closer to the day |
| Publish to npm and the container registry | Not done, and not to be done without being asked |

The clean-clone test earned its place on first use:

- **The storage layer was never committed.** `.gitignore` carried `store/` for
  the local stores created while testing, and an unanchored pattern matches a
  directory at any depth, so it also matched `src/store/`. Seven files were
  missing from the repository and nothing noticed, because every build and
  test here ran against the working tree. The repo did not build from a clone.
- **The example config was invalid.** `example-config` printed
  `"identityFile": null` and the loader rejected null, so the README's own
  second command failed.

Both are fixed, with a test for the second. A fresh clone now installs,
builds, passes 451 tests, and runs `example-config`, `keygen`, `init`, `runs`,
`verify` and `export`. Everything past that needs a real credential.

### Stage 2: v0.2 Jira (weeks 8 to 11, about 32 hours)

| Week | Work | State |
|---|---|---|
| 8 | Jira fake server: `search/jql` with `nextPageToken`, minute-level JQL dates, changelog, attachments | Done |
| 9 | Jira connector: incremental search with overlap, issue fields, comments, worklogs, links | Done |
| 10 | Changelog (bulk fetch with per-issue fallback), attachments as blobs, full id listing and "missing" detection | Done. Audit-record confirmation was dropped: it is Premium-only and would make the tool's honesty about deletions depend on the plan someone is paying for |
| 11 | `diff` and `export`. Live test against a free Jira site with synthetic issues. Docs. **v0.2.0** | Done, including the live test on 15 December 2026 |

### What the live Jira run found

Run on 15 December 2026 against a real Atlassian site with 2 projects and 12
issues. `check`, a first backup, an incremental second backup and `verify` all
ran. Counts: 12 issue versions written, 7 configuration snapshots, 3
attachment blobs, 2 issues carrying links. The second run wrote nothing, which
is what an incremental run should do when nothing changed. `verify` checked 2
runs and 22 files and found no problems.

It found one real bug, and it was not a small one:

**The connector could not read any real Jira site.** A first run with no
project list in the config built the query `ORDER BY updated ASC` and nothing
else. Jira Cloud refuses that on `/rest/api/3/search/jql`: *"Unbounded JQL
queries are not allowed here."* Every real first run on a default config would
have failed. The fake Jira server accepted it, so 39 Jira tests passed against
a connector that could not do its job.

The fake's own documentation said why this was possible: *"a fake that is more
permissive than Jira lets the connector learn a query that would fail against
a real site."* It enforced every rule except this one.

Fixed by adding `project is not EMPTY` when there is no other restriction —
every issue is in a project, so it matches everything and changes no result.
`created >= "1970/01/01"` and `issuekey is not EMPTY` were also confirmed
accepted by the live site; this one was chosen because it involves no date and
so cannot interact with the timezone and minute-precision handling. The fake
now rejects an unbounded query with Atlassian's own message, which turns every
other Jira test into a guard against this returning.

Two things were checked and are not bugs. The stored records carry no
changelog, because the changelog is fetched only for issues a detector flags,
for actor attribution, and nothing claims otherwise. And
`/rest/api/3/changelog/bulkfetch` — marked experimental, and the reason the
per-issue fallback exists — is present on the live site and returns exactly
the shape the parser reads, with `accountType: "atlassian"` mapping to `user`.

Two things came out of this stage that were not planned. The run loop never
stored attachments or configuration, though the format spec described both, so
a HubSpot backup had been quietly storing no pipelines or property definitions
since the start. And listing record ids returned encoded path segments, which
would have reported any record with an unusual id as deleted on every run.

### Stage 3: v0.3 quieter alerts (weeks 12 to 14, about 24 hours)

| Work | State |
|---|---|
| Baselines by weekday | Done, with a floor on the volume detector: five times a quiet day is still a quiet day |
| Actor spike, allow lists, run health | Already done in Stage 1 |
| Retention and `prune` | Done, with a chained prune record so `verify` still passes on a tidied store |
| Graceful stop on `SIGTERM` | Done. Not planned; the Dockerfile claimed it and it was not true |
| Email alerts | **Dropped for now.** A webhook already reaches Slack, Teams, a relay or a script that sends mail, so an SMTP dependency buys a second delivery path and a second thing to get wrong. Revisit if someone asks for it with a case a webhook cannot cover |

**v0.3.0** is reached once a release has run against real accounts.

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

## Decisions taken

These were open questions at the start of Stage 0. Each is settled below, with
the reason, so a later change is a deliberate reversal rather than a drift.

1. **Name.** Keep `priorstate` for now. It is plain and it does not promise
   coverage the tool does not have, as long as the README keeps saying which
   two applications are supported. Revisit before the npm publish, not before.
2. **HubSpot before Jira.** Settled: HubSpot first. HubSpot has no maintained
   open-source backup, and its recycle bin does not undo bulk overwrites, which
   is the case the alerts exist for. Jira already has small open-source backup
   tools, so going there first would be the less useful half of the work.
3. **Email library.** Webhook-only alerts, and now beyond v0.1 as well. A
   webhook already reaches Slack, Teams, a relay or a script that sends mail,
   so adding SMTP buys a second delivery path and a second thing to get wrong.
   The MIT-0 question never needed answering. Revisit if someone asks with a
   case a webhook cannot cover.
4. **Live tests in CI.** Manual. Storing a vendor token as a GitHub secret puts
   a live credential in the blast radius of every workflow change in a repo
   that is about to go public. The live run is a release step a human does,
   recorded in the release notes as counts only.
5. **Restore scope.** No restore before going public. v0.1 claims to keep a
   copy you own in a documented format and to tell you when something bad
   happened; `restore` exits non-zero saying it is not implemented, which is
   honest and cheap. HubSpot bulk revert stays in v0.4, because writing back
   needs the conflict check and separate write credentials to be safe, and
   half of that is worse than none of it.
