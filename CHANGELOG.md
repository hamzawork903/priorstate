# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

Nothing is released yet. The storage format is documented in
[FORMAT.md](FORMAT.md) and is at version 1, but it may still change before
v0.1.0; when it does, the change will be listed here.

### Added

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

### Not included

- Restore. The `restore` command exists only to say it is not implemented.
- S3-compatible storage, a Docker image, and Jira Cloud.
- Any run against a real HubSpot portal. Every test runs against a fake HubSpot
  API built from the published documentation.
