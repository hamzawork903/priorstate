/**
 * The Jira Cloud connector.
 *
 * Four Jira behaviours shape everything here, and each is the reason a naive
 * backup loses data:
 *
 * 1. **JQL datetimes have minute precision and carry no timezone.** They are
 *    read in the authenticated account's timezone. A cursor formatted in UTC
 *    against a site set to, say, Australia/Sydney is eleven hours out, and the
 *    run either re-reads the world or silently skips a day. The account's
 *    timezone is read from the API and the cursor is floored to the minute and
 *    rewound, so the error is always "read too much".
 * 2. **There is no endpoint that lists deleted issues.** Jira Cloud has no
 *    issue-level trash: a deleted issue is gone, and the only evidence is that
 *    its id stopped appearing. So `listsDeleted` is false and every Jira
 *    deletion is recorded as "missing", never "confirmed".
 * 3. **Search truncates comments and worklogs.** `fields.comment` inside a
 *    search result carries the first few comments and an honest `total`. A
 *    backup that stores what search returned stores a fraction of the thread
 *    and gives no sign it has done so.
 * 4. **Paging is by opaque token, and the token has been reported to repeat.**
 *    A client that follows it blindly loops forever, re-storing the same page.
 *    A repeated token is treated as a vendor fault and stops the type.
 *
 * Checked against Atlassian's published API in December 2026. Two things could
 * not be confirmed from the documentation and are coded defensively: whether
 * `changelog/bulkfetch` exists on every site (it is marked experimental, so a
 * 404 falls back to one request per issue), and any page-size cap on it.
 */
import type { Actor } from "../core/format.js";
import { HttpClient, HttpError, TokenBucket, type Clock } from "./http.js";
import type {
  AttachmentRef,
  ChangePage,
  CheckResult,
  Connector,
  ConnectorInfo,
  ConfigObject,
  FetchedRecord,
  FieldHistory,
  TypeCursor,
} from "./types.js";

/** The single record type. Jira's other objects hang off an issue. */
export const ISSUE_TYPE = "issues";

/**
 * How far the cursor is rewound. Covers the search index lag, which Atlassian
 * does not publish, and the minute that JQL rounds away. Re-reading an issue
 * costs one page; skipping one loses it until a full listing runs.
 */
export const DEFAULT_SEARCH_LAG_MS = 3 * 60_000;

/** One JQL minute, the smallest step the query language can express. */
const JQL_RESOLUTION_MS = 60_000;

/**
 * Fields excluded from the content hash.
 *
 * `updated` moves whenever Jira touches the issue. The attachment `content`
 * URL points at media storage and is regenerated, so it differs between reads
 * of an unchanged issue; the bytes behind it are stored by hash instead.
 */
const VOLATILE: readonly string[] = ["fields.updated", "fields.attachment.*.content"];

/** Configuration worth a snapshot, and whether it is wrapped in a key. */
const CONFIG: readonly { path: string; name: string; unwrap?: string }[] = [
  { path: "field", name: "fields" },
  { path: "issuetype", name: "issue-types" },
  { path: "status", name: "statuses" },
  { path: "priority", name: "priorities" },
  { path: "resolution", name: "resolutions" },
  { path: "issueLinkType", name: "issue-link-types", unwrap: "issueLinkTypes" },
];

export interface JiraOptions {
  /** The site, such as "https://example.atlassian.net". */
  site: string;
  /** The Atlassian account the API token belongs to. */
  email: string;
  /** An API token. Never logged, never stored. */
  token: string;
  /** Project keys to back up. Omitted means every project the account can read. */
  projects?: readonly string[];
  /** Overridden by tests to point at the fake. */
  baseUrl?: string;
  /** Sustained requests per second. Jira Cloud does not publish a fixed limit. */
  perSecond?: number;
  searchLagMs?: number;
  /** Issues per search page. Jira's documented maximum is 100. */
  pageSize?: number;
  /** Issues per `changelog/bulkfetch` request. */
  changelogBatchSize?: number;
  /**
   * The account's timezone, if it is already known. Normally read from the
   * API, because getting it wrong moves the cursor by hours.
   */
  timeZone?: string;
  clock?: Clock;
  fetch?: ConstructorParameters<typeof HttpClient>[0]["fetch"];
}

export class JiraConnector implements Connector {
  readonly #http: HttpClient;
  readonly #projects: readonly string[];
  readonly #searchLagMs: number;
  readonly #pageSize: number;
  readonly #changelogBatchSize: number;
  #timeZone: string | undefined;
  /** False once a site has told us the bulk changelog endpoint is not there. */
  #bulkChangelog = true;

  readonly info: ConnectorInfo;

  constructor(options: JiraOptions) {
    if (options.token.trim() === "") throw new Error("a Jira API token is required");
    if (options.email.trim() === "") throw new Error("a Jira account email is required");
    if (options.site.trim() === "" && options.baseUrl === undefined) {
      throw new Error("a Jira site URL is required");
    }

    this.#projects = options.projects ?? [];
    for (const project of this.#projects) {
      // A key with a quote or a bracket would change the shape of the JQL.
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(project)) {
        throw new Error(`"${project}" is not a Jira project key`);
      }
    }

    this.#searchLagMs = options.searchLagMs ?? DEFAULT_SEARCH_LAG_MS;
    this.#pageSize = Math.min(Math.max(1, options.pageSize ?? 100), 100);
    this.#changelogBatchSize = Math.min(Math.max(1, options.changelogBatchSize ?? 50), 1000);
    this.#timeZone = options.timeZone;

    this.#http = new HttpClient({
      baseUrl: (options.baseUrl ?? options.site).replace(/\/+$/, ""),
      headers: {
        // Basic auth with an API token is what Atlassian documents for a
        // script. Node's fetch drops this header on a cross-origin redirect,
        // which is what keeps it off the media host an attachment points to.
        authorization: `Basic ${Buffer.from(`${options.email}:${options.token}`).toString("base64")}`,
      },
      bucket: new TokenBucket({
        capacity: options.perSecond ?? 10,
        perSecond: options.perSecond ?? 10,
        ...(options.clock ? { clock: options.clock } : {}),
      }),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });

    this.info = {
      id: "jira",
      apiVersion: "3",
      capabilities: {
        // Jira Cloud has no issue trash and no deleted-issue endpoint. Saying
        // otherwise would turn every "missing" into a claimed deletion.
        listsDeleted: false,
        // Not on a change page: search cannot return the changelog. The actor
        // is fetched for the issues a detector flags.
        reportsActor: true,
        recordVersions: false,
        // Token paging has no documented result cap, unlike HubSpot search.
        incrementalLagMs: this.#searchLagMs,
      },
      types: [{ name: ISSUE_TYPE, label: "issues", volatileFields: VOLATILE }],
    };
  }

  async check(): Promise<CheckResult> {
    const problems: string[] = [];
    const warnings: string[] = [];
    let identity: string | undefined;

    let response;
    try {
      response = await this.#http.raw("/rest/api/3/myself");
    } catch (error) {
      if (error instanceof HttpError && error.isAuth) {
        return {
          ok: false,
          problems: ["the email and API token were rejected"],
          warnings: [],
        };
      }
      throw error;
    }

    const me = decode<{ accountId?: string; displayName?: string; timeZone?: string }>(response.bytes);
    if (me.displayName !== undefined || me.accountId !== undefined) {
      identity = `${me.displayName ?? "unknown"} (${me.accountId ?? "no account id"})`;
    }

    if (me.timeZone === undefined || me.timeZone === "") {
      warnings.push(
        "the account reports no timezone; incremental reads will use UTC, which may re-read or skip changes",
      );
    } else {
      this.#timeZone = me.timeZone;
      warnings.push(`incremental reads use the account timezone ${me.timeZone}`);
    }

    // The cursor's safety margin assumes the two clocks roughly agree. If the
    // local clock is ahead, the rewind is spent before it is used.
    const serverDate = Date.parse(response.headers.get("date") ?? "");
    if (!Number.isNaN(serverDate)) {
      const skew = Math.abs(serverDate - Date.now());
      if (skew > this.#searchLagMs / 2) {
        warnings.push(
          `this machine's clock differs from Jira's by about ${String(Math.round(skew / 1000))}s; ` +
            "increase searchLagMs or fix the clock",
        );
      }
    }

    try {
      await this.#search({ jql: this.#jql(null, "updated"), maxResults: 1, fields: ["summary"] });
    } catch (error) {
      if (error instanceof HttpError && error.isAuth) {
        problems.push("the account cannot search issues; it needs Browse Projects on the projects to back up");
      } else if (error instanceof HttpError && error.status === 400) {
        problems.push(`Jira rejected the search query: ${error.body.slice(0, 200)}`);
      } else {
        throw error;
      }
    }

    // Stated as a warning on every run, because it changes what a report means.
    warnings.push(
      "Jira Cloud cannot list deleted issues, so a deletion is recorded as \"missing\", never confirmed",
    );

    return {
      ok: problems.length === 0,
      ...(identity === undefined ? {} : { identity }),
      problems,
      warnings,
    };
  }

  async *changes(type: string, cursor: TypeCursor): AsyncIterable<ChangePage> {
    this.#assertType(type);
    const timeZone = await this.#accountTimeZone();

    // Rewound by the lag, then floored to the minute JQL can express. Both
    // errors go the same way: earlier, never later.
    const from =
      cursor.modifiedAfter === null
        ? null
        : new Date(
            Math.floor((cursor.modifiedAfter.getTime() - this.#searchLagMs) / JQL_RESOLUTION_MS) *
              JQL_RESOLUTION_MS,
          );

    const jql = this.#jql(from === null ? null : jqlDate(from, timeZone), "updated");
    let newest = cursor.modifiedAfter?.getTime() ?? 0;
    let nextPageToken: string | undefined;
    const seenTokens = new Set<string>();

    for (;;) {
      const page = await this.#search({
        jql,
        maxResults: this.#pageSize,
        fields: ["*all"],
        ...(nextPageToken === undefined ? {} : { nextPageToken }),
      });

      const records: FetchedRecord[] = [];
      for (const issue of page.issues ?? []) {
        const record = await this.#toRecord(issue);
        if (record.modifiedAt !== null) newest = Math.max(newest, record.modifiedAt.getTime());
        records.push(record);
      }

      // `isLast` is the newer signal; the absence of a token is the older one.
      // Either on its own ends the read, because sites have been seen
      // returning one without the other.
      const token = page.nextPageToken;
      const done = page.isLast === true || token === undefined || token === null;

      yield {
        records,
        cursor: { modifiedAfter: newest === 0 ? null : new Date(newest) },
        done,
      };

      if (done) return;

      if (seenTokens.has(token)) {
        throw new Error(
          "Jira returned a page token it had already issued; the read would loop forever. " +
            "This is a known fault on the enhanced search endpoint: the run stops here and the " +
            "cursor stays where it is, so the next run picks up the same changes.",
        );
      }
      seenTokens.add(token);
      nextPageToken = token;
    }
  }

  async *listIds(type: string): AsyncIterable<string> {
    this.#assertType(type);
    let nextPageToken: string | undefined;
    const seenTokens = new Set<string>();

    for (;;) {
      const page = await this.#search({
        jql: this.#jql(null, "created"),
        maxResults: this.#pageSize,
        // Id and key come back whatever is asked for; nothing else is needed
        // to tell whether an issue still exists.
        fields: ["summary"],
        ...(nextPageToken === undefined ? {} : { nextPageToken }),
      });

      for (const issue of page.issues ?? []) yield issue.id;

      const token = page.nextPageToken;
      if (page.isLast === true || token === undefined || token === null) return;
      if (seenTokens.has(token)) {
        throw new Error("Jira returned a page token it had already issued while listing issue ids");
      }
      seenTokens.add(token);
      nextPageToken = token;
    }
  }

  async get(type: string, id: string): Promise<FetchedRecord | undefined> {
    this.#assertType(type);
    const response = await this.#http.raw(`/rest/api/3/issue/${encodeURIComponent(id)}`, {
      query: { fields: "*all" },
      allow: [404],
    });
    // 404 is also what Jira returns when the account merely cannot see the
    // issue, which is why the core records this as "missing", not "deleted".
    if (response.status === 404) return undefined;
    return await this.#toRecord(decode<JiraIssue>(response.bytes));
  }

  /**
   * Who changed what, for the issues a detector flagged.
   *
   * Tries the bulk endpoint first and falls back to one request per issue. The
   * bulk endpoint is marked experimental and has been reported missing on some
   * sites, so a 404 is a fact about the site, not a failure of the run.
   */
  async fetchChangeHistory(
    type: string,
    ids: readonly string[],
  ): Promise<Map<string, FieldHistory[]>> {
    this.#assertType(type);
    const result = new Map<string, FieldHistory[]>();
    if (ids.length === 0) return result;

    if (this.#bulkChangelog) {
      for (let i = 0; i < ids.length; i += this.#changelogBatchSize) {
        const batch = ids.slice(i, i + this.#changelogBatchSize);
        const response = await this.#http.raw("/rest/api/3/changelog/bulkfetch", {
          method: "POST",
          body: { issueIdsOrKeys: [...batch] },
          allow: [404],
        });
        if (response.status === 404) {
          this.#bulkChangelog = false;
          break;
        }
        const body = decode<{ issueChangeLogs?: { issueId?: string; changeHistories?: ChangeEntry[] }[] }>(
          response.bytes,
        );
        for (const entry of body.issueChangeLogs ?? []) {
          if (entry.issueId === undefined) continue;
          result.set(entry.issueId, historyFrom(entry.changeHistories ?? []));
        }
      }
      if (this.#bulkChangelog) return result;
      result.clear();
    }

    for (const id of ids) {
      const entries: ChangeEntry[] = [];
      let startAt = 0;
      for (;;) {
        const response = await this.#http.raw(
          `/rest/api/3/issue/${encodeURIComponent(id)}/changelog`,
          { query: { startAt, maxResults: 100 }, allow: [404] },
        );
        if (response.status === 404) break;
        const body = decode<{ values?: ChangeEntry[]; total?: number }>(response.bytes);
        entries.push(...(body.values ?? []));
        startAt += body.values?.length ?? 0;
        if (body.values === undefined || body.values.length === 0) break;
        if (body.total !== undefined && startAt >= body.total) break;
      }
      if (entries.length > 0) result.set(id, historyFrom(entries));
    }

    return result;
  }

  async fetchAttachment(ref: AttachmentRef): Promise<Uint8Array> {
    // Jira does not serve the bytes itself; this redirects to media storage,
    // and fetch drops the Authorization header on the way.
    const response = await this.#http.raw(
      `/rest/api/3/attachment/content/${encodeURIComponent(ref.ref)}`,
    );
    return response.bytes;
  }

  /**
   * Fields, issue types, statuses, priorities, resolutions, link types and
   * projects. Small, slow to change, and the part a restore needs first: an
   * issue whose status no longer exists cannot be written back.
   *
   * A site that refuses one of these is not a failed run. Several need admin
   * rights that a backup account has no business holding.
   */
  async *snapshotConfig(): AsyncIterable<ConfigObject> {
    for (const entry of CONFIG) {
      const response = await this.#http.raw(`/rest/api/3/${entry.path}`, { allow: [401, 403, 404] });
      if (response.status !== 200) continue;
      const body = decode<unknown>(response.bytes);
      const data =
        entry.unwrap !== undefined && isRecord(body) ? (body[entry.unwrap] ?? body) : body;
      yield { name: entry.name, data };
    }

    const projects: unknown[] = [];
    let startAt = 0;
    for (;;) {
      const response = await this.#http.raw("/rest/api/3/project/search", {
        query: { startAt, maxResults: 50 },
        allow: [401, 403, 404],
      });
      if (response.status !== 200) break;
      const body = decode<{ values?: unknown[]; isLast?: boolean }>(response.bytes);
      projects.push(...(body.values ?? []));
      if (body.isLast !== false || body.values === undefined || body.values.length === 0) break;
      startAt += body.values.length;
    }
    if (projects.length > 0) yield { name: "projects", data: projects };
  }

  // ---- internals -------------------------------------------------------

  #assertType(type: string): void {
    if (type !== ISSUE_TYPE) {
      throw new Error(`unknown Jira type "${type}"; the only type is "${ISSUE_TYPE}"`);
    }
  }

  /**
   * The account's timezone, which is what JQL datetimes are read in.
   *
   * Read once and cached. Falling back to UTC is stated rather than silent,
   * because a wrong timezone is a skipped day, not a slow run.
   */
  async #accountTimeZone(): Promise<string> {
    if (this.#timeZone !== undefined && this.#timeZone !== "") return this.#timeZone;
    const me = await this.#http.json<{ timeZone?: string }>("/rest/api/3/myself");
    this.#timeZone = me.timeZone === undefined || me.timeZone === "" ? "UTC" : me.timeZone;
    return this.#timeZone;
  }

  #jql(updatedFrom: string | null, orderBy: "created" | "updated"): string {
    const clauses: string[] = [];
    if (this.#projects.length > 0) clauses.push(`project in (${this.#projects.join(", ")})`);
    if (updatedFrom !== null) clauses.push(`updated >= "${updatedFrom}"`);

    // Jira Cloud refuses a query with no restriction at all on
    // `/rest/api/3/search/jql`: "Unbounded JQL queries are not allowed here."
    // That is exactly what a first run on a config with no project list would
    // otherwise send, so it failed against every real site while passing
    // against the fake. Every issue belongs to a project, so this matches
    // everything and changes no result; it only satisfies the rule. Confirmed
    // accepted by a live site on 15 December 2026, as were `created >=` and
    // `issuekey is not EMPTY`; this one was chosen because it involves no date
    // and so cannot interact with the timezone and minute-precision handling
    // above.
    if (clauses.length === 0) clauses.push("project is not EMPTY");

    // Ascending, so an interrupted read resumes from the oldest change not yet
    // stored rather than starting over at the newest.
    return `${clauses.join(" AND ")} ORDER BY ${orderBy} ASC`;
  }

  async #search(request: SearchRequest): Promise<SearchResponse> {
    return await this.#http.json<SearchResponse>("/rest/api/3/search/jql", {
      method: "POST",
      body: request,
    });
  }

  async #toRecord(issue: JiraIssue): Promise<FetchedRecord> {
    const fields = isRecord(issue.fields) ? { ...issue.fields } : {};

    // Search truncates these. The count it reports is honest, so the gap is
    // visible; fetching the rest is the only way to store the whole thread.
    fields.comment = await this.#hydrate(issue.id, fields.comment, "comment", "comments");
    fields.worklog = await this.#hydrate(issue.id, fields.worklog, "worklog", "worklogs");

    const data: Record<string, unknown> = { ...issue, fields };
    const modified = Date.parse(asString(fields.updated) ?? "");

    const record: FetchedRecord = {
      type: ISSUE_TYPE,
      // The id, not the key: a key changes when an issue moves project, and a
      // backup keyed on it would record the move as a delete and a create.
      id: issue.id,
      modifiedAt: Number.isNaN(modified) ? null : new Date(modified),
      data,
    };

    const attachments = attachmentRefs(fields.attachment);
    if (attachments.length > 0) record.attachments = attachments;

    const related = relatedFrom(fields);
    if (related.length > 0) record.related = related;

    return record;
  }

  /**
   * Replace a truncated embedded list with the whole thing, and normalise the
   * paging fields. Left as they came, `startAt` and `maxResults` would differ
   * between a search read and a direct read of an unchanged issue, and every
   * run would store a new version of it.
   */
  async #hydrate(
    issueId: string,
    value: unknown,
    endpoint: "comment" | "worklog",
    key: "comments" | "worklogs",
  ): Promise<unknown> {
    if (!isRecord(value)) return value;
    const total = typeof value.total === "number" ? value.total : 0;
    const have = Array.isArray(value[key]) ? (value[key] as unknown[]) : [];

    if (have.length >= total) {
      return { ...value, [key]: have, startAt: 0, maxResults: have.length, total: have.length };
    }

    const all: unknown[] = [];
    let startAt = 0;
    for (;;) {
      const page = await this.#http.json<Record<string, unknown>>(
        `/rest/api/3/issue/${encodeURIComponent(issueId)}/${endpoint}`,
        { query: { startAt, maxResults: 100 } },
      );
      const batch = Array.isArray(page[key]) ? (page[key] as unknown[]) : [];
      all.push(...batch);
      if (batch.length === 0) break;
      startAt += batch.length;
      const reported = typeof page.total === "number" ? page.total : all.length;
      if (startAt >= reported) break;
    }

    return { ...value, [key]: all, startAt: 0, maxResults: all.length, total: all.length };
  }
}

// ---- Jira's response shapes, as far as we rely on them ------------------

interface JiraIssue {
  id: string;
  key?: string;
  fields?: unknown;
}

interface SearchRequest {
  jql: string;
  maxResults: number;
  fields: string[];
  nextPageToken?: string;
}

interface SearchResponse {
  issues?: JiraIssue[];
  nextPageToken?: string | null;
  isLast?: boolean;
}

interface ChangeEntry {
  id?: string;
  created?: string;
  author?: { accountId?: string; displayName?: string; accountType?: string };
  items?: {
    field?: string;
    fieldId?: string;
    toString?: string | null;
    to?: string | null;
  }[];
}

/**
 * Jira names the account behind a change, and says what kind it is. An "app"
 * account moving 40,000 issues reads very differently from a person doing it,
 * so the raw `accountType` is kept alongside our own word for it.
 */
const ACTOR_TYPE: Record<string, string> = {
  atlassian: "user",
  customer: "contact",
  app: "integration",
};

function historyFrom(entries: readonly ChangeEntry[]): FieldHistory[] {
  const history: FieldHistory[] = [];
  for (const entry of entries) {
    const at = Date.parse(entry.created ?? "");
    if (Number.isNaN(at)) continue;
    const actor = actorFrom(entry.author);
    for (const item of entry.items ?? []) {
      const field = item.fieldId ?? item.field;
      if (field === undefined) continue;
      history.push({
        field,
        // `toString` is the readable form; `to` is the id. Either may be null
        // when a field was cleared, which is itself worth recording.
        value: item.toString ?? item.to ?? null,
        at: new Date(at),
        actor,
      });
    }
  }
  history.sort((a, b) => b.at.getTime() - a.at.getTime());
  return history;
}

function actorFrom(author: ChangeEntry["author"]): Actor {
  const source = author?.accountType ?? "unknown";
  return {
    type: ACTOR_TYPE[source] ?? "unknown",
    ...(author?.accountId === undefined ? {} : { id: author.accountId }),
    ...(author?.displayName === undefined ? {} : { label: author.displayName }),
    source,
  };
}

function attachmentRefs(value: unknown): AttachmentRef[] {
  if (!Array.isArray(value)) return [];
  const refs: AttachmentRef[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = asString(entry.id);
    const name = asString(entry.filename);
    if (id === undefined || name === undefined) continue;
    refs.push({
      name,
      ref: id,
      ...(typeof entry.size === "number" ? { size: entry.size } : {}),
      ...(typeof entry.mimeType === "string" ? { contentType: entry.mimeType } : {}),
    });
  }
  return refs;
}

/** Linked issues and the parent, so a restore knows what an issue hung off. */
function relatedFrom(fields: Record<string, unknown>): { type: string; id: string; association?: string }[] {
  const related: { type: string; id: string; association?: string }[] = [];

  const parent = fields.parent;
  if (isRecord(parent)) {
    const id = asString(parent.id);
    if (id !== undefined) related.push({ type: ISSUE_TYPE, id, association: "parent" });
  }

  if (Array.isArray(fields.issuelinks)) {
    for (const link of fields.issuelinks) {
      if (!isRecord(link)) continue;
      const type = isRecord(link.type) ? link.type : {};
      for (const [side, label] of [
        ["outwardIssue", asString(type.outward) ?? "links to"],
        ["inwardIssue", asString(type.inward) ?? "linked from"],
      ] as const) {
        const other = link[side];
        if (!isRecord(other)) continue;
        const id = asString(other.id);
        if (id !== undefined) related.push({ type: ISSUE_TYPE, id, association: label });
      }
    }
  }

  return related;
}

/**
 * A JQL datetime: `yyyy/MM/dd HH:mm` in a named zone.
 *
 * JQL takes no offset and no seconds, so the instant has to be rendered as
 * wall-clock time in the account's own zone. `Intl` does that correctly for
 * daylight saving, which hand-rolled arithmetic does not.
 */
export function jqlDate(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  // Intl renders midnight as "24" in some locales' hour-cycle handling.
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}/${get("month")}/${get("day")} ${hour}:${get("minute")}`;
}

function decode<T>(bytes: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
