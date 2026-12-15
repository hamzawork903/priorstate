# Contributing

Thanks for looking. This is a small project, so the most useful contributions
are small and specific.

## Before you start

For anything beyond a bug fix, please open an issue first. The project has
deliberate limits — see "What it does not do" in the [README](README.md) and
the non-goals in [DESIGN.md](DESIGN.md) — and it is better to find out before
you write the code that something is out of scope.

Adding a connector for another application is the most useful thing anyone
could contribute, and [CONNECTORS.md](CONNECTORS.md) is the guide to doing it:
the contract, the six questions to answer from the vendor's documentation
before writing code, and why the fake vendor comes first.

## Running it

```bash
npm install
npm run hooks:install   # once: secret scan on commit, checks on push
npm run ci              # type check, lint, tests, secret scan
```

Node 24 or later. Every test runs against fake vendor APIs served on a
loopback port, so nothing contacts a real service.

| Command | What it runs |
|---|---|
| `npm run check` | Type check, lint, tests |
| `npm run ci` | The above, plus a gitleaks scan of the history |
| `npm test` | Tests only |
| `npm run secrets` | The secret scan on its own |
| `npm run hooks:install` | Points `core.hooksPath` at [`scripts/hooks/`](scripts/hooks/) |

`npm run ci` needs [gitleaks](https://github.com/gitleaks/gitleaks)
(`winget install Gitleaks.Gitleaks`, or `brew install gitleaks`). It fails
rather than skipping the scan if gitleaks is absent, because a scan that
quietly does nothing gets read as "no secrets found".

**Please run `npm run hooks:install` once.** It installs a `pre-commit` hook
that scans staged changes for secrets, and a `pre-push` hook that runs
`npm run check`. Both are in the repository rather than in `.git/hooks`, which
is not cloned — before this, a fresh clone had no secret scanning at all.
`git commit --no-verify` and `git push --no-verify` skip them when you mean to.

CI is parked at the moment: GitHub is not starting runners for this account,
so `.github/workflows/ci.yml` only runs when triggered by hand. Until that is
fixed, your local `npm run ci` is the only check there is. That is also why
the `pre-push` hook runs the full suite: nothing downstream will catch it.

## Rules that are not negotiable

These exist because of what the tool is trusted with. A change that breaks one
of them will be asked to change, however good the rest of it is.

1. **No real data, ever.** No real API tokens, no real record exports, no real
   customer names, emails, deal values or ticket contents — not in tests, not
   in fixtures, not in an issue, not in a screenshot. Every fixture is made up.
2. **No credential in output.** Tokens, webhook URLs and keys must not appear
   in an error message, a log line, a report, an alert or a stored file. There
   are tests for this; keep them passing and add one if you add an output path.
3. **No record values in run reports or alerts.** Those are stored unencrypted
   beside encrypted records and sent outside the user's infrastructure. Counts,
   field names and record ids only.
4. **Never advance a cursor before the records it covers are written.** Doing
   so loses records permanently, with no error and no way to notice.
5. **Licences.** Dependencies must be MIT, Apache-2.0 or BSD. Do not copy code
   from a GPL or AGPL project; reading one for ideas is fine.

## Tests

Every behaviour change needs a test. Two things are worth more here than
breadth of coverage:

- **Test what must not happen.** A detector that fires on a planned import is
  worse than one that misses an incident, because people mute the first. Most
  of the detector tests are cases where nothing should fire; please add to
  them.
- **Test against the fakes, not against mocks of our own code.** `test/fakes/`
  holds a fake HubSpot and a fake S3, both real HTTP servers. They model the
  awkward behaviour — paging caps, index lag, conditional writes — because that
  is where the bugs are.

## Adding a connector

Implement `Connector` in [src/connectors/types.ts](src/connectors/types.ts) and
write a fake vendor server alongside it. Be honest in the `Capabilities`
record: if the vendor cannot report deletions or actors, say so and let the
core adapt, rather than guessing and presenting the guess as fact.

Document, in the connector's own file, what the vendor's API cannot do. Future
readers need that more than they need a description of what the code does.

## The README's pictures

`assets/demo.svg` is generated, not drawn. `scripts/demo-capture.ts` runs the
CLI against the in-repo fake HubSpot and renders the lines it actually printed.
If you change a command's output, a finding's wording or the demo scenario,
re-run it so the picture keeps matching the tool:

```bash
npx tsx scripts/demo-capture.ts
```

The same script also writes `assets/example-alert.md`: it stands up an HTTP
server on loopback, points the tool's webhook at it, and records the request
that arrives. That file is therefore the payload the tool really sends, not a
description of one.

Both refuse to write anything containing a local filesystem path, since the
store they use lives in a temp directory named after whoever ran them.

`assets/banner.svg`, `assets/flow.svg` and `assets/social-card.svg` are hand-written (`social-card.png` is rendered from the SVG, 1280x640, for GitHub's social preview). All three are
self-contained: no external fonts, no network requests, and a
`prefers-reduced-motion` rule that leaves each one readable without animation.

## Style

TypeScript, strict, ESM. `npm run ci` must pass.

Comments should say why, not what. If a line looks odd, the comment explains
what goes wrong without it.

Commit messages: a short subject line, then prose explaining why the change is
right. Not a list of files.

## Licence

Contributions are accepted under the [MIT licence](LICENSE).
