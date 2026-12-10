/**
 * The configuration file.
 *
 * One rule governs this file: **credentials live in the environment, not
 * here.** A config file gets committed, pasted into issues and copied between
 * machines. So every secret is written as `${ENV_NAME}` and resolved at load
 * time, and the loader refuses a value that looks like a real credential
 * rather than letting someone commit it and find out later.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";

const secret = z.string().min(1);

/** What every connector takes, whatever the vendor. */
const connectorBase = {
  /** How this connector is named in the store and in reports. */
  id: z.string().min(1).optional(),
  /** `${ENV_NAME}`, resolved from the environment at load time. */
  token: secret,
  /**
   * Override the vendor's API host. For a proxy, or for testing against a
   * local stand-in. Leave it out to use the vendor's own host.
   */
  baseUrl: z.string().url().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  perSecond: z.number().positive().optional(),
  searchLagMs: z.number().int().nonnegative().optional(),
};

export const hubspotConnectorSchema = z.object({
  ...connectorBase,
  kind: z.literal("hubspot"),
  types: z.array(z.string()).nonempty().optional(),
  /** Types whose associations are followed. One request per record, so opt in. */
  associationsFor: z.record(z.string(), z.array(z.string())).optional(),
});

export const jiraConnectorSchema = z.object({
  ...connectorBase,
  kind: z.literal("jira"),
  /** The site, such as "https://example.atlassian.net". */
  site: z.string().url(),
  /** The Atlassian account the API token belongs to. Not a secret. */
  email: z.string().min(1),
  /** Project keys to back up. Left out, every project the account can read. */
  projects: z.array(z.string()).nonempty().optional(),
  changelogBatchSize: z.number().int().positive().max(1000).optional(),
});

export const connectorConfigSchema = z.discriminatedUnion("kind", [
  hubspotConnectorSchema,
  jiraConnectorSchema,
]);
export type ConnectorConfig = z.infer<typeof connectorConfigSchema>;

export const s3StoreSchema = z.object({
  bucket: z.string().min(1),
  region: z.string().min(1),
  /** One bucket can hold several stores, each under its own prefix. */
  prefix: z.string().optional(),
  /** For a non-AWS endpoint such as MinIO, Garage, Wasabi or R2. */
  endpoint: z.string().url().optional(),
  /** Most non-AWS endpoints need path-style addressing. */
  forcePathStyle: z.boolean().optional(),
  accessKeyId: secret,
  secretAccessKey: secret,
  sessionToken: secret.optional(),
});
export type S3StoreConfig = z.infer<typeof s3StoreSchema>;

export const configSchema = z.object({
  store: z
    .object({
      /** A local directory. */
      path: z.string().min(1).optional(),
      /** An S3-compatible bucket. */
      s3: s3StoreSchema.optional(),
    })
    .refine((value) => (value.path === undefined) !== (value.s3 === undefined), {
      message: "set exactly one of store.path or store.s3",
    }),
  encryption: z
    .object({
      /** age public keys. The backup host needs only these, never a private key. */
      recipients: z.array(z.string()).default([]),
      /** Path to the age private key, needed only to read a backup back. */
      /**
       * Null and absent both mean "no private key on this host", which is the
       * normal case: a backup host writes with the public key and never needs
       * to read. The example config writes `null` to show the slot exists.
       */
      identityFile: z.string().min(1).nullish(),
    })
    .optional(),
  connectors: z.array(connectorConfigSchema).nonempty(),
  detectors: z
    .object({
      thresholds: z.record(z.string(), z.number()).optional(),
      allow: z
        .object({
          actors: z.array(z.string()).optional(),
          fields: z.array(z.string()).optional(),
          types: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  alerts: z
    .object({
      webhook: z.object({ url: secret, headers: z.record(z.string(), z.string()).optional() }).optional(),
      minSeverity: z.enum(["info", "warning", "critical"]).optional(),
      suppressionHours: z.number().positive().optional(),
    })
    .optional(),
  /** "auto" runs a full listing only when the vendor cannot list deletions. */
  fullListing: z.enum(["auto", "always", "never"]).optional(),
  /**
   * "never" keeps attachment metadata and skips the bytes, for a store that
   * would otherwise be mostly other people's files.
   */
  attachments: z.enum(["auto", "never"]).optional(),
  /** "never" skips the vendor's configuration: pipelines, fields, statuses. */
  config: z.enum(["auto", "never"]).optional(),
  /**
   * What `prune` keeps. There is no default: how long your old values are
   * worth keeping is not something a backup tool should decide for you.
   */
  retention: z
    .object({
      keepVersionsForDays: z.number().int().min(1),
      keepRunFilesForDays: z.number().int().min(1).optional(),
      blobs: z.boolean().optional(),
    })
    .optional(),
});
export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Patterns that look like a credential someone pasted in by mistake.
 *
 * Deliberately narrow. A false positive here blocks a legitimate config, so
 * each entry matches a prefix a vendor actually uses.
 */
const CREDENTIAL_SHAPES: { pattern: RegExp; what: string }[] = [
  { pattern: /^pat-[a-z0-9]{2,4}-/i, what: "a HubSpot private app token" },
  { pattern: /^hooks\.slack\.com|^https:\/\/hooks\.slack\.com/i, what: "a Slack webhook URL" },
  { pattern: /^xox[baprs]-/i, what: "a Slack token" },
  { pattern: /^ATATT[A-Za-z0-9]/, what: "an Atlassian API token" },
  { pattern: /^gh[pousr]_[A-Za-z0-9]{20,}/, what: "a GitHub token" },
  { pattern: /^(AKIA|ASIA)[A-Z0-9]{16}$/, what: "an AWS access key id" },
];

/** `${NAME}` references, resolved from the environment. */
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export interface LoadOptions {
  env?: NodeJS.ProcessEnv;
  /** Allow a literal credential in the file. Off by default, on purpose. */
  allowLiteralSecrets?: boolean;
}

/** Read and validate a config file, resolving `${ENV}` references. */
export async function loadConfig(path: string, options: LoadOptions = {}): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new ConfigError(`cannot read the config file at ${path}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new ConfigError(
      `the config file at ${path} is not valid JSON: ${error instanceof Error ? error.message : ""}`,
    );
  }

  return parseConfig(raw, { ...options, path });
}

export function parseConfig(
  raw: unknown,
  options: LoadOptions & { path?: string } = {},
): Config {
  const env = options.env ?? process.env;
  const where = options.path ?? "the config";

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ConfigError(`${where} is not valid:\n${problems}`);
  }

  return resolveSecrets(parsed.data, env, options.allowLiteralSecrets ?? false, where);
}

/** Walk the config, replacing `${NAME}` with the environment's value. */
function resolveSecrets(config: Config, env: NodeJS.ProcessEnv, allowLiteral: boolean, where: string): Config {
  const resolved = structuredClone(config);

  for (const connector of resolved.connectors) {
    connector.token = resolveOne(connector.token, `connectors[].token`, env, allowLiteral, where);
  }

  if (resolved.store.s3) {
    const s3 = resolved.store.s3;
    s3.accessKeyId = resolveOne(s3.accessKeyId, "store.s3.accessKeyId", env, allowLiteral, where);
    s3.secretAccessKey = resolveOne(
      s3.secretAccessKey,
      "store.s3.secretAccessKey",
      env,
      allowLiteral,
      where,
    );
    if (s3.sessionToken !== undefined) {
      s3.sessionToken = resolveOne(s3.sessionToken, "store.s3.sessionToken", env, allowLiteral, where);
    }
  }
  if (resolved.alerts?.webhook) {
    resolved.alerts.webhook.url = resolveOne(
      resolved.alerts.webhook.url,
      "alerts.webhook.url",
      env,
      allowLiteral,
      where,
    );
  }

  return resolved;
}

function resolveOne(
  value: string,
  field: string,
  env: NodeJS.ProcessEnv,
  allowLiteral: boolean,
  where: string,
): string {
  const reference = ENV_REFERENCE.exec(value);

  if (reference) {
    const name = reference[1] ?? "";
    const fromEnv = env[name];
    if (fromEnv === undefined || fromEnv === "") {
      throw new ConfigError(
        `${where} sets ${field} from ${value}, but ${name} is not set in the environment`,
      );
    }
    return fromEnv;
  }

  if (!allowLiteral) {
    for (const { pattern, what } of CREDENTIAL_SHAPES) {
      if (pattern.test(value)) {
        throw new ConfigError(
          `${where} has what looks like ${what} written directly in ${field}.\n` +
            `Config files get committed and copied. Put it in an environment variable and ` +
            `write \${NAME} instead.\n` +
            `If this really is not a secret, pass --allow-literal-secrets.`,
        );
      }
    }
  }

  return value;
}

/** The id a connector is stored under. Defaults to its kind. */
export function connectorId(connector: ConnectorConfig): string {
  return connector.id ?? connector.kind;
}

/** An example config, written by `init`. Holds no secrets, by construction. */
export const EXAMPLE_CONFIG = {
  store: { path: "./store" },
  encryption: { recipients: [], identityFile: null },
  connectors: [
    {
      kind: "hubspot",
      token: "${HUBSPOT_TOKEN}",
      types: ["contacts", "companies", "deals"],
    },
    {
      kind: "jira",
      site: "https://example.atlassian.net",
      email: "you@example.com",
      token: "${JIRA_API_TOKEN}",
    },
  ],
  alerts: { webhook: { url: "${ALERT_WEBHOOK_URL}" }, minSeverity: "warning" },
  fullListing: "auto",
};
