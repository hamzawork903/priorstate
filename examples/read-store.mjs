#!/usr/bin/env node
/**
 * Read a priorstate store without priorstate.
 *
 * This is the promise FORMAT.md makes: if this project is abandoned, the
 * backup is still readable with the files, that specification, and standard
 * tools. This script is the worked example of that specification. It uses
 * nothing but Node's own modules — no npm install, no build step — so it
 * keeps working for as long as Node does.
 *
 * It reads. It never writes to the store, and it has no network access.
 *
 * Encrypted stores:
 *   Files ending in `.age` are encrypted with age (https://age-encryption.org),
 *   which has several independent implementations. Re-implementing it here
 *   would be neither short nor dependency-free, so this script tells you the
 *   exact `age` command to run instead of guessing.
 *
 * Usage:
 *   node read-store.mjs <store> types
 *   node read-store.mjs <store> ids <connector> <type>
 *   node read-store.mjs <store> versions <connector> <type> <id>
 *   node read-store.mjs <store> get <connector> <type> <id> [--at <ISO 8601>]
 *   node read-store.mjs <store> export <connector> [--type <type>] [--at <ISO 8601>]
 *
 * `--at` reads the store as it stood at that moment. Without it you get the
 * newest version of each record.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// ---- the parts of FORMAT.md this script has to re-implement --------------

const SAFE = /^[A-Za-z0-9._-]+$/;
const MAX_ENCODED_BYTES = 200;

/**
 * Encode one path segment, per FORMAT.md "Path encoding".
 *
 * Vendor ids are opaque: they can hold slashes, spaces or non-ASCII text, be
 * `.` or `..`, or be long enough to break a filesystem. So anything outside
 * `A-Z a-z 0-9 . _ -` becomes `%XX`, and anything still too long becomes a
 * hash of the original.
 */
function encodeSegment(value) {
  if (value === "") throw new RangeError("path segment must not be empty");
  if (value === ".") return "%2E";
  if (value === "..") return "%2E%2E";

  let encoded;
  if (SAFE.test(value)) {
    encoded = value;
  } else {
    encoded = "";
    for (const byte of Buffer.from(value, "utf8")) {
      const char = String.fromCharCode(byte);
      encoded += SAFE.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }

  if (Buffer.byteLength(encoded, "utf8") > MAX_ENCODED_BYTES) {
    return `h_${createHash("sha256").update(value, "utf8").digest("hex")}`;
  }
  return encoded;
}

/**
 * Reverse it. A hashed segment cannot be reversed, so this returns null and
 * the caller falls back to the `id` field inside the file, which FORMAT.md
 * guarantees is always present.
 */
function decodeSegment(encoded) {
  if (encoded.startsWith("h_")) return null;
  return Buffer.from(
    encoded.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
    "binary",
  ).toString("utf8");
}

/** Version file names are ISO 8601 with `:` replaced by `-`. */
function timeFromFileName(name) {
  const iso = name.replace(/\.json(\.age)?$/, "").replace(/-(\d{2})-(\d{2})Z$/, ":$1:$2Z");
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

// ---- reading -------------------------------------------------------------

function listDir(path) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function subdirectories(path) {
  return listDir(path)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Open the store and refuse a format this script does not know.
 *
 * FORMAT.md requires this: a reader that guesses at an unknown format version
 * can report a record wrongly, which is worse than refusing to read it.
 */
function openStore(root) {
  let raw;
  try {
    raw = readFileSync(join(root, "store.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      fail(`${root} does not look like a store: no store.json in it.`);
    }
    throw error;
  }

  const store = JSON.parse(raw);
  if (store.format !== 1) {
    fail(
      `This store is format ${String(store.format)}; this script only reads format 1.\n` +
        "Reading it anyway could report a record wrongly, so it stops here.",
    );
  }
  return store;
}

/** Every version of one record, oldest first. */
function versionsOf(root, connector, type, id) {
  const dir = join(root, "records", encodeSegment(connector), encodeSegment(type), encodeSegment(id));
  return listDir(dir)
    .filter((entry) => entry.isFile() && /\.json(\.age)?$/.test(entry.name))
    .map((entry) => ({
      name: entry.name,
      path: join(dir, entry.name),
      at: timeFromFileName(entry.name),
      encrypted: entry.name.endsWith(".age"),
    }))
    .filter((version) => version.at !== null)
    .sort((a, b) => a.at - b.at);
}

/**
 * The version in force at a moment: the newest one written at or before it.
 * Without a moment, the newest there is.
 */
function versionInForce(versions, at) {
  if (at === undefined) return versions.at(-1) ?? null;
  let found = null;
  for (const version of versions) {
    if (version.at <= at) found = version;
  }
  return found;
}

function readVersion(version, store) {
  if (version.encrypted) {
    const recipients = store.encryption?.scheme === "none" ? [] : (store.encryption?.recipients ?? []);
    fail(
      `${version.path} is encrypted with age.\n\n` +
        "Decrypt it with the private key for this store:\n\n" +
        `  age -d -i /path/to/private-key.txt ${version.path}\n\n` +
        (recipients.length > 0
          ? `The store was encrypted to: ${recipients.join(", ")}\n`
          : "") +
        "age is at https://age-encryption.org and has several independent\n" +
        "implementations. This script deliberately does not re-implement it.",
    );
  }
  return JSON.parse(readFileSync(version.path, "utf8"));
}

/** Record ids of one type, as the vendor spells them. */
function idsOf(root, connector, type) {
  const dir = join(root, "records", encodeSegment(connector), encodeSegment(type));
  return subdirectories(dir).map((segment) => {
    const decoded = decodeSegment(segment);
    if (decoded !== null) return { id: decoded, segment };

    // A hashed segment. FORMAT.md guarantees the real id is inside the file,
    // so read the newest version to recover it. If it is encrypted we cannot,
    // and saying so is better than printing the hash as though it were the id.
    const dirPath = join(dir, segment);
    const files = listDir(dirPath)
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    const newest = files.at(-1);
    if (newest === undefined || newest.endsWith(".age")) {
      return { id: null, segment };
    }
    return { id: JSON.parse(readFileSync(join(dirPath, newest), "utf8")).id, segment };
  });
}

// ---- commands ------------------------------------------------------------

function cmdTypes(root) {
  const store = openStore(root);
  out(`Store ${store.storeId ?? "(no id)"}, created ${store.createdAt ?? "(unknown)"} by ${store.createdBy ?? "(unknown)"}`);
  // `encryption` is always present; `scheme: "none"` is how an unencrypted
  // store says so, so the object existing does not mean the files are encrypted.
  const scheme = store.encryption?.scheme ?? "none";
  out(scheme === "none" ? "Not encrypted." : `Encrypted with ${scheme}.`);
  out("");

  const recordsDir = join(root, "records");
  const connectors = subdirectories(recordsDir);
  if (connectors.length === 0) {
    out("No records stored.");
    return;
  }

  for (const connectorSegment of connectors) {
    const connector = decodeSegment(connectorSegment) ?? connectorSegment;
    for (const typeSegment of subdirectories(join(recordsDir, connectorSegment))) {
      const type = decodeSegment(typeSegment) ?? typeSegment;
      const count = subdirectories(join(recordsDir, connectorSegment, typeSegment)).length;
      out(`${connector}\t${type}\t${count}`);
    }
  }
}

function cmdIds(root, connector, type) {
  openStore(root);
  const ids = idsOf(root, connector, type);
  if (ids.length === 0) {
    fail(`No records stored for ${connector} ${type}.`);
  }
  for (const { id, segment } of ids) {
    out(id ?? `(id is hashed in the path and the file is encrypted: ${segment})`);
  }
}

function cmdVersions(root, connector, type, id) {
  openStore(root);
  const versions = versionsOf(root, connector, type, id);
  if (versions.length === 0) {
    fail(`No versions stored for ${connector} ${type} ${id}.`);
  }
  for (const version of versions) {
    out(`${new Date(version.at).toISOString()}\t${version.name}`);
  }
}

function cmdGet(root, connector, type, id, at) {
  const store = openStore(root);
  const versions = versionsOf(root, connector, type, id);
  if (versions.length === 0) {
    fail(`No versions stored for ${connector} ${type} ${id}.`);
  }

  const version = versionInForce(versions, at);
  if (version === null) {
    fail(
      `${connector} ${type} ${id} has no version at or before ${new Date(at).toISOString()}.\n` +
        `The earliest stored is ${new Date(versions[0].at).toISOString()}.`,
    );
  }

  const stored = readVersion(version, store);
  if (stored.deleted === true) {
    fail(
      `${connector} ${type} ${id} was ${stored.deletedKind === "confirmed" ? "deleted" : "missing"} ` +
        `as of ${new Date(version.at).toISOString()}.`,
    );
  }
  out(JSON.stringify(stored.data, null, 2));
}

function cmdExport(root, connector, type, at, includeDeleted) {
  const store = openStore(root);
  const recordsDir = join(root, "records", encodeSegment(connector));
  const typeSegments = type === undefined ? subdirectories(recordsDir) : [encodeSegment(type)];

  let count = 0;
  for (const typeSegment of typeSegments) {
    const typeName = decodeSegment(typeSegment) ?? typeSegment;
    for (const { id } of idsOf(root, connector, typeName)) {
      if (id === null) continue;
      const version = versionInForce(versionsOf(root, connector, typeName, id), at);
      if (version === null) continue;

      const stored = readVersion(version, store);
      const deleted = stored.deleted === true;
      if (deleted && !includeDeleted) continue;

      // One JSON object per line, so the output streams and a reader can stop
      // early without holding the whole store in memory.
      out(
        JSON.stringify({
          connector,
          type: typeName,
          id,
          data: deleted ? null : stored.data,
          modifiedAt: stored.modifiedAt ?? null,
          deleted,
        }),
      );
      count += 1;
    }
  }

  if (count === 0) fail(`No records to export for ${connector}.`);
}

// ---- plumbing ------------------------------------------------------------

function out(line) {
  process.stdout.write(`${line}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const USAGE = `Read a priorstate store without priorstate.

  node read-store.mjs <store> types
  node read-store.mjs <store> ids <connector> <type>
  node read-store.mjs <store> versions <connector> <type> <id>
  node read-store.mjs <store> get <connector> <type> <id> [--at <ISO 8601>]
  node read-store.mjs <store> export <connector> [--type <type>] [--at <ISO 8601>] [--include-deleted]

--at reads the store as it stood at that moment, rather than at its newest.
The format these files are in is specified in FORMAT.md, a copy of which is
in the store itself.`;

/** Pull `--name value` and `--flag` out of the arguments, leaving the rest. */
function takeOptions(args, flags) {
  const positional = [];
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.includes(name)) {
      options[name] = true;
      continue;
    }
    i += 1;
    if (i >= args.length) fail(`${arg} needs a value.`);
    options[name] = args[i];
  }
  return { positional, options };
}

/** A moment from the command line. Refused rather than guessed at. */
function parseAt(value) {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    fail(`--at ${value} is not a time this script understands. Use ISO 8601, such as 2026-12-09T06:00:00Z.`);
  }
  return parsed;
}

function main(argv) {
  // Checked before the options are parsed: `--help` carries no value, and
  // asking for help should never be answered with a complaint about syntax.
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    out(USAGE);
    return;
  }

  const { positional, options } = takeOptions(argv, ["include-deleted"]);

  const [root, command, ...rest] = positional;
  if (command === undefined) fail(`${USAGE}\n\nNo command given.`);

  try {
    statSync(root);
  } catch {
    fail(`No such directory: ${root}`);
  }

  const at = parseAt(options.at);

  switch (command) {
    case "types":
      cmdTypes(root);
      break;
    case "ids":
      if (rest.length !== 2) fail("ids needs <connector> <type>.");
      cmdIds(root, rest[0], rest[1]);
      break;
    case "versions":
      if (rest.length !== 3) fail("versions needs <connector> <type> <id>.");
      cmdVersions(root, rest[0], rest[1], rest[2]);
      break;
    case "get":
      if (rest.length !== 3) fail("get needs <connector> <type> <id>.");
      cmdGet(root, rest[0], rest[1], rest[2], at);
      break;
    case "export":
      if (rest.length !== 1) fail("export needs <connector>.");
      cmdExport(root, rest[0], options.type, at, options["include-deleted"] === true);
      break;
    default:
      fail(`${USAGE}\n\nUnknown command: ${command}`);
  }
}

main(process.argv.slice(2));
