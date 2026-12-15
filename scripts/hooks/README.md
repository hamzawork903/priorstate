# Git hooks

Versioned, so a clone gets them. `.git/hooks` is not cloned, which meant a
fresh clone of this repository had no secret scanning at all.

Install:

```sh
npm run hooks:install
```

That points `core.hooksPath` at this directory. To stop using them:

```sh
git config --unset core.hooksPath
```

| Hook | What it does | Skip with |
|---|---|---|
| `pre-commit` | Scans staged changes for secrets with gitleaks | `git commit --no-verify` |
| `pre-push` | Runs `npm run check` — type check, lint, full test suite | `git push --no-verify` |

`pre-push` takes about a minute. It exists because GitHub Actions is not
running for this repository, so nothing downstream catches a failure.

It skips the checks when a push only deletes refs — removing a merged branch
does not need the test suite. If it cannot tell what is being pushed, it runs
them anyway: skipping is only right when it positively saw refs and every one
was a deletion.
