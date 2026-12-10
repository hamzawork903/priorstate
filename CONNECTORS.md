# Writing a connector

A connector is the only part of this project that knows about a vendor. It
knows nothing about storage, encryption, detectors or alerts, and it must stay
that way: everything below the connector layer assumes it is being told the
truth about what the vendor can do, and adapts.

Two exist, and they are deliberately unalike, because the differences are the
interesting part:

| | HubSpot | Jira Cloud |
|---|---|---|
| Incremental read | Search by `hs_lastmodifieddate`, offset paging, capped at 10,000 results | JQL `updated >=`, opaque token paging, no documented cap |
| Cursor precision | Milliseconds | Minutes, in the account's timezone |
| Deletions | Archived records stay listable with a date — **confirmed** | No deleted-issue endpoint at all — **missing**, always |
| Embedded lists | Properties come back whole once you ask for them | Comments and worklogs come back truncated with an honest total |

Read [src/connectors/hubspot.ts](src/connectors/hubspot.ts) and
[src/connectors/jira.ts](src/connectors/jira.ts) side by side before starting.
Between them they show most of what a vendor can do to you.

## The contract

[src/connectors/types.ts](src/connectors/types.ts) is the whole interface.
`check`, `changes`, `listIds`, `get` and `snapshotConfig` are required;
`listDeleted`, `fetchChangeHistory` and `fetchAttachment` are optional and the
core adapts when they are absent.

`Capabilities` is not documentation. The core reads it and behaves differently:

- `listsDeleted: false` makes every run do a full id listing, and every
  disappearance is recorded as `"missing"` rather than `"deleted"`.
- `reportsActor: false` turns the actor-spike detector off for that connector
  rather than letting it compare against nothing.
- `incrementalLagMs` is how far the cursor is rewound.

Declaring a capability the vendor does not really have is the one mistake here
that produces confidently wrong output rather than an error.

## The six questions to answer first

Answer these from the vendor's documentation, in writing, before coding. Where
the documentation does not answer one, write that down too — it belongs in
DESIGN.md section 18 and in a comment at the top of the connector, and it
changes the code: an unknown gets handled defensively, not assumed away.

1. **What identifies a record for ever?** Use the immutable id, never a display
   key. A Jira issue key changes when the issue moves project; a backup keyed
   on it records the move as a deletion and a creation, which is exactly the
   shape of the incident this tool exists to catch.
2. **How do you ask for only what changed, and what does that read miss?**
   Every incremental read has a hole in it: an index that lags, a cap on
   results, a timestamp with coarse precision. Find the hole and rewind the
   cursor past it. Erring towards re-reading costs requests; erring the other
   way loses records silently.
3. **Can the vendor tell you something was deleted?** If it cannot, say so in
   `Capabilities` and do not pretend otherwise. A `404` usually means both
   "gone" and "not yours", which is why `"missing"` exists as a separate word.
4. **Does a list endpoint return the whole record?** HubSpot returns only its
   own default properties unless you ask for the portal's; Jira truncates
   comment threads. Both look like success. Ask the vendor what fields exist
   rather than hardcoding a list, and check embedded lists against the total
   the vendor reports.
5. **What moves on every read without the record changing?** Those paths go in
   `volatileFields`, or every run stores a new version of every record and the
   detectors drown. Signed attachment URLs and "last modified" fields are the
   usual culprits.
6. **What does the vendor do when you go too fast?** `429` with `Retry-After`
   is handled by the shared HTTP client. A vendor that answers `200` with an
   error in the body, or that silently truncates, is not, and needs handling
   in the connector.

## Writing the fake first

Every connector is tested against a fake vendor served over real HTTP on a
loopback port — see [test/fakes/jira.ts](test/fakes/jira.ts). A real server,
not a stubbed `fetch`, so URL building, headers, redirects, paging and error
handling are all exercised.

Model the awkward behaviours, not the happy path. The fakes implement the
10,000-result cap, the search index lag, truncated comment threads, a page
token that repeats, and endpoints that 403 or 404. Each of those exists
because a backup gets it wrong, and the test that matters is the one that
fails without the handling.

Be stricter than the vendor where you can. The Jira fake's JQL parser
understands only the queries the connector sends and rejects everything else,
because a fake that is more permissive than the real thing teaches the
connector a query that fails in production.

Everything in a fake is invented for this repo. No vendor fixture, no captured
response, no real account, ever.

## Wiring it in

1. `src/connectors/<vendor>.ts`, implementing `Connector`.
2. `test/fakes/<vendor>.ts`, the fake server.
3. `test/<vendor>.test.ts` for the connector and `test/<vendor>-run.test.ts`
   for a run end to end against the fake.
4. A variant in `connectorConfigSchema` in [src/config.ts](src/config.ts), and
   a case in `build()` in [src/cli.ts](src/cli.ts).
5. If the vendor issues literal credentials with a recognisable prefix, add it
   to `CREDENTIAL_SHAPES` so nobody commits one.
6. README, CHANGELOG, and DESIGN.md section 18 for what you verified and what
   you could not.

`npm run check` runs the typecheck, the lint and the tests.

## What not to do

- Do not add a vendor SDK. An SDK decides retry and rate-limit behaviour for
  you, and those decisions are the difference between a backup that finishes
  and an account that gets throttled. Dependencies must be MIT, Apache-2.0 or
  BSD in any case.
- Do not let a record value out of the connector into anything but `data`.
  Reports and findings carry counts, ids, field names and hashes; they sit
  unencrypted beside the encrypted records.
- Do not guess at a vendor behaviour in a comment. Say it is unverified, and
  write the code so being wrong is survivable.
