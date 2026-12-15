# Examples

## `read-store.mjs` — read a backup without this tool

The point of the storage format is that your backup does not depend on this
project continuing to exist. This script is the proof of that claim, and the
worked example of [FORMAT.md](../FORMAT.md).

It uses nothing but Node's own modules. No `npm install`, no build step, no
dependency that can rot. It only reads: it never writes to the store, and it
makes no network calls.

Every store created by `priorstate` carries its own copy of this script at its
root, next to a copy of the format specification. So if you have the store, you
have the reader, even if this repository is gone.

```sh
# What is in here?
node read-store.mjs /srv/backups/crm types

# Which records?
node read-store.mjs /srv/backups/crm ids hubspot deals

# Every version of one record, oldest first
node read-store.mjs /srv/backups/crm versions hubspot deals 18446744073709551616

# The record as it is now
node read-store.mjs /srv/backups/crm get hubspot deals 18446744073709551616

# The record as it was before someone changed it
node read-store.mjs /srv/backups/crm get hubspot deals 18446744073709551616 \
  --at 2026-12-01T00:00:00Z

# Everything, as it stood at a moment, one JSON object per line
node read-store.mjs /srv/backups/crm export hubspot --at 2026-12-01T00:00:00Z
```

`--at` is the part that matters. It reads the store as it stood at that moment
by taking the newest version written at or before it, which is how you answer
"what did this look like before the import ran?".

### Encrypted stores

The script does not decrypt. [age](https://age-encryption.org) is a real
cryptographic format with several independent implementations, and
re-implementing it here would be neither short nor dependency-free — which
would cost exactly the property this script exists to demonstrate.

On an encrypted file it prints the command to run instead:

```sh
age -d -i /path/to/private-key.txt records/hubspot/deals/101/2026-12-09T06-00-12Z.json.age
```

Listing still works on an encrypted store, because the paths are not encrypted.

### Is it actually true?

[`test/examples.test.ts`](../test/examples.test.ts) builds stores with this
project's own storage layer and then drives the script as a separate process,
the way a stranger would — including the copy written inside the store. It
covers percent-encoded record ids, deleted records, reading at a past moment,
refusing an unknown format version, and the encrypted-file message.
