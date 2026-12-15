#!/usr/bin/env node
/**
 * Run gitleaks, wherever it happens to be installed.
 *
 * CONTRIBUTING.md's first non-negotiable rule is "no real data, ever", and
 * `npm run check` did not enforce it: it ran the type checker, the linter and
 * the tests, none of which can see a token. With CI parked, the only thing
 * standing between a credential and a public repository was a hook in
 * `.git/hooks`, which is not version controlled, so a fresh clone had none.
 *
 * This is that check, in the repository, where a clone gets it too.
 *
 *   node scripts/secret-scan.mjs            scan the whole history
 *   node scripts/secret-scan.mjs --staged   scan what is staged (pre-commit)
 *
 * Exits non-zero if gitleaks is missing, rather than passing quietly. A
 * secret scan that silently does nothing is worse than no secret scan, because
 * the green tick is read as "checked".
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where gitleaks ends up on a machine that did not put it on PATH. */
function candidates() {
  const home = homedir();
  return [
    join(
      home,
      "AppData/Local/Microsoft/WinGet/Packages",
      "Gitleaks.Gitleaks_Microsoft.Winget.Source_8wekyb3d8bbwe/gitleaks.exe",
    ),
    "/usr/local/bin/gitleaks",
    "/usr/bin/gitleaks",
    "/opt/homebrew/bin/gitleaks",
    join(home, "go/bin/gitleaks"),
  ];
}

function onPath() {
  try {
    execFileSync("gitleaks", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function find() {
  if (onPath()) return "gitleaks";
  return candidates().find((path) => existsSync(path));
}

const INSTALL = `
gitleaks is not installed, so secrets cannot be checked for.

  Windows   winget install Gitleaks.Gitleaks
  macOS     brew install gitleaks
  Linux     see https://github.com/gitleaks/gitleaks#installing

This check refuses to pass without it. A scan that quietly does nothing is
worse than none, because the result is read as "no secrets found".
`;

const gitleaks = find();
if (gitleaks === undefined) {
  process.stderr.write(INSTALL);
  process.exit(1);
}

const staged = process.argv.includes("--staged");
const args = staged
  ? ["git", "--pre-commit", "--staged", "--redact", "--verbose"]
  : ["git", "--redact", "--verbose"];

try {
  execFileSync(gitleaks, args, { stdio: "inherit" });
} catch (error) {
  // gitleaks exits 1 when it finds something. That is the point; just carry
  // the code out, and say nothing it has not already said better.
  process.exit(typeof error.status === "number" ? error.status : 1);
}
