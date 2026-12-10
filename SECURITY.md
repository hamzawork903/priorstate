# Security

## Reporting a vulnerability

Please report security problems through GitHub's private vulnerability
reporting on this repository (Security → Report a vulnerability). That keeps
the report private until there is a fix.

Please do not open a public issue for a security problem.

What helps: what you did, what happened, what you expected, and the version or
commit. A proof of concept is welcome but not required. Please do not include
real credentials or real customer data in a report; a redacted example is
enough.

This is a small project maintained in spare time. Expect an acknowledgement
within a week. There is no bounty programme.

## What this tool is trusted with

It holds a credential that can read an entire CRM, and it writes a copy of
that CRM to storage. The threat model follows from those two facts.

### What it tries to protect against

- **A stolen backup host or bucket.** With age encryption configured, the host
  holds only a public key. Record versions and attachments are encrypted to
  that key, so neither the host nor the bucket can read them back.
- **Credentials leaking through the project's own output.** Tokens are read
  from the environment, never written to the store, and never included in an
  error message, a log line, a run report or an alert. The config loader
  refuses a value that looks like a real credential, because config files get
  committed.
- **Record contents leaving the user's infrastructure.** Alerts carry counts,
  field names and record ids. They never carry a field value. Run reports are
  stored unencrypted beside encrypted records, so they hold no values either.
- **Silent corruption or tampering of the store.** Every run records the hash
  and size of every file it wrote, and each manifest names the hash of the
  previous run's manifest. `saas-backup verify` checks both, and works without
  the private key.
- **Two runs writing at once.** A lock taken with a conditional write. An
  S3-compatible bucket that cannot do conditional writes is refused when the
  store is opened.

### What it does not protect against

- **An attacker who already has the vendor API token.** They can read the data
  from the vendor directly; the backup is not the weak point.
- **An attacker with the age private key** and access to the store. That key
  is the whole protection, which is why it should not live on the backup host.
- **A malicious vendor response.** Vendor data is stored as received and is
  treated as data, never executed. It is not otherwise sanitised, so treat
  stored JSON as untrusted input if you build something on top of it.
- **Denial of service**, resource exhaustion from an enormous portal, or
  billing abuse of the vendor's API.
- **Deletion of the store itself.** Keeping the store somewhere the backup host
  cannot delete from, such as a bucket with object lock or a separate account,
  is the operator's decision. The tool does not enforce it.

### What an encrypted store still reveals

Encryption covers record contents. It does not hide the shape of the store, and
anyone who can list it can see:

- which connectors and object types are backed up;
- every record id, because ids appear in paths;
- how many records exist, how many versions each has, and when each version was
  written;
- every run's counts, findings and reports, which are deliberately unencrypted
  so a store can be verified without the private key.

For most users that is an acceptable trade for being able to check a backup
without holding the key. If record ids are themselves sensitive in your
setting, this tool is not a good fit as it stands.

## Handling keys

- Generate with `saas-backup keygen --out age.key`. The file is written mode
  0600.
- Put only the recipient (public key) in the config on the backup host.
- Keep the private key somewhere the backup host cannot reach. A host that can
  write backups should not be able to read them.
- A store's encryption cannot be changed after it is created. To switch, create
  a new store.
- If the private key is lost, the backup cannot be read. There is no recovery
  path and the project cannot provide one.
