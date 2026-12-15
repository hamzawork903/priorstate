/**
 * A fake Jira Cloud REST API, served over real HTTP on a loopback port.
 *
 * As with the HubSpot fake, this is a real server so the connector's own URL
 * building, auth header, paging and error handling are exercised. Everything
 * is modelled on Atlassian's published API; no site is contacted and every
 * issue is invented for the repo.
 *
 * The behaviours modelled are the ones a backup gets wrong:
 *
 * - JQL datetimes have minute precision and no timezone, so they are read in
 *   the authenticated account's timezone, not UTC
 * - search pages with an opaque `nextPageToken`, which can repeat
 * - a page can be shorter than `maxResults` without being the last page
 * - comments and worklogs come back truncated inside a search result
 * - `changelog/bulkfetch` is experimental and may simply 404
 * - there is no endpoint that lists deleted issues; they just stop appearing
 *
 * The JQL parser understands only the queries the connector sends. Anything
 * else is a 400, on purpose: a fake that quietly accepts a query Jira would
 * reject teaches the connector a query it cannot use.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeIssue {
  id: string;
  key: string;
  project: string;
  fields: Record<string, unknown>;
  created: number;
  updated: number;
  /** When search can first see this version. Null means `updated` plus `searchLagMs`. */
  indexedAt: number | null;
  comments: FakeComment[];
  worklogs: FakeWorklog[];
  attachments: FakeAttachment[];
  changelog: FakeChangelogEntry[];
}

export interface FakeComment {
  id: string;
  body: string;
  author: FakeUser;
  created: number;
  updated: number;
}

export interface FakeWorklog {
  id: string;
  comment: string;
  author: FakeUser;
  started: number;
  timeSpentSeconds: number;
}

export interface FakeAttachment {
  id: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  author: FakeUser;
  created: number;
}

export interface FakeChangelogEntry {
  id: string;
  author: FakeUser;
  created: number;
  items: { field: string; fieldId?: string; from: string | null; fromString: string | null; to: string | null; toString: string | null }[];
}

export interface FakeUser {
  accountId: string;
  displayName: string;
  accountType?: string;
}

export interface RequestLogEntry {
  method: string;
  path: string;
  at: number;
}

export interface FakeJiraOptions {
  /** The email the server accepts in Basic auth. */
  email?: string;
  /** The API token the server accepts. Anything else gets a 401. */
  token?: string;
  /**
   * The account's timezone. JQL datetimes carry no zone, so this is what the
   * server reads them in — and getting it wrong is how an incremental read
   * silently skips hours of changes.
   */
  timeZone?: string;
  /** How long a change takes to become visible to search. */
  searchLagMs?: number;
  /** Issues per search page. */
  pageSize?: number;
  /** Comments and worklogs returned inside a search result before truncation. */
  embeddedLimit?: number;
  /** When false, `changelog/bulkfetch` 404s, as it does on sites without it. */
  bulkChangelog?: boolean;
  /** Projects the credential may read. An issue outside them is invisible. */
  visibleProjects?: string[];
}

const SEED_USER: FakeUser = { accountId: "acct-1", displayName: "Dana Vega", accountType: "atlassian" };

export class FakeJira {
  #server: Server | undefined;
  #url = "";
  #nextId = 10_000;

  readonly issues = new Map<string, FakeIssue>();
  readonly requests: RequestLogEntry[] = [];
  /** Tokens handed out, so a replayed or forged one can be rejected as Jira does. */
  readonly #tokens = new Map<string, number>();

  email: string;
  token: string;
  timeZone: string;
  searchLagMs: number;
  pageSize: number;
  embeddedLimit: number;
  bulkChangelog: boolean;
  visibleProjects: Set<string> | undefined;

  /**
   * Hand out the same `nextPageToken` twice. Reported against the real
   * endpoint; a client that trusts the token blindly then loops forever.
   */
  repeatNextToken = false;

  /**
   * Attachment ids the site lists on an issue but will not serve. Media
   * storage losing a file is a real failure, and a backup that gives up on
   * the whole issue over one dead link is worse than one that notes it.
   */
  readonly unservableAttachments = new Set<string>();

  /** Queued statuses to return before serving normally, for rate-limit tests. */
  readonly failures: { status: number; retryAfter?: string; body?: unknown }[] = [];

  now: () => number = () => Date.now();

  /** Configuration the snapshot endpoints return. */
  config: Record<string, unknown> = {};

  constructor(options: FakeJiraOptions = {}) {
    this.email = options.email ?? "backup@example.invalid";
    this.token = options.token ?? "fake-api-token";
    this.timeZone = options.timeZone ?? "UTC";
    this.searchLagMs = options.searchLagMs ?? 0;
    this.pageSize = options.pageSize ?? 50;
    this.embeddedLimit = options.embeddedLimit ?? 2;
    this.bulkChangelog = options.bulkChangelog ?? true;
    this.visibleProjects =
      options.visibleProjects === undefined ? undefined : new Set(options.visibleProjects);
  }

  get url(): string {
    if (this.#url === "") throw new Error("the fake is not started");
    return this.#url;
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        res.writeHead(500).end('{"errorMessages":["fake server fault"]}');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    this.#server = server;
    this.#url = `http://127.0.0.1:${String(address.port)}`;
    return this.#url;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#url = "";
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  // ---- seeding ---------------------------------------------------------

  seed(
    project: string,
    fields: Record<string, unknown>,
    options: { id?: string; key?: string; at?: number; indexedAt?: number } = {},
  ): FakeIssue {
    const at = options.at ?? this.now();
    const id = options.id ?? String((this.#nextId += 1));
    const count = [...this.issues.values()].filter((i) => i.project === project).length + 1;
    const issue: FakeIssue = {
      id,
      key: options.key ?? `${project}-${String(count)}`,
      project,
      fields: { summary: "", ...fields },
      created: at,
      updated: at,
      indexedAt: options.indexedAt ?? null,
      comments: [],
      worklogs: [],
      attachments: [],
      changelog: [],
    };
    this.issues.set(id, issue);
    return issue;
  }

  seedMany(
    project: string,
    count: number,
    build: (i: number) => Record<string, unknown>,
    options: { startAt?: number; stepMs?: number } = {},
  ): FakeIssue[] {
    const step = options.stepMs ?? 60_000;
    const start = options.startAt ?? this.now() - count * step;
    return Array.from({ length: count }, (_, i) =>
      this.seed(project, build(i), {
        id: `${project}-id-${String(i + 1)}`,
        key: `${project}-${String(i + 1)}`,
        at: start + i * step,
      }),
    );
  }

  /** Change fields, recording a changelog entry as Jira does. */
  update(
    id: string,
    fields: Record<string, unknown>,
    options: { author?: FakeUser; at?: number } = {},
  ): FakeIssue {
    const issue = this.#require(id);
    const at = options.at ?? this.now();
    const author = options.author ?? SEED_USER;
    const items = Object.entries(fields).map(([field, value]) => ({
      field,
      fieldId: field,
      from: null,
      fromString: stringify(issue.fields[field]),
      to: null,
      toString: stringify(value),
    }));
    issue.changelog.unshift({ id: String((this.#nextId += 1)), author, created: at, items });
    Object.assign(issue.fields, fields);
    issue.updated = at;
    // A fresh write goes back to waiting on the index.
    issue.indexedAt = null;
    return issue;
  }

  addComment(id: string, body: string, options: { author?: FakeUser; at?: number } = {}): FakeComment {
    const issue = this.#require(id);
    const at = options.at ?? this.now();
    const comment: FakeComment = {
      id: String((this.#nextId += 1)),
      body,
      author: options.author ?? SEED_USER,
      created: at,
      updated: at,
    };
    issue.comments.push(comment);
    issue.updated = at;
    issue.indexedAt = null;
    return comment;
  }

  addWorklog(
    id: string,
    seconds: number,
    options: { author?: FakeUser; at?: number; comment?: string } = {},
  ): FakeWorklog {
    const issue = this.#require(id);
    const at = options.at ?? this.now();
    const worklog: FakeWorklog = {
      id: String((this.#nextId += 1)),
      comment: options.comment ?? "",
      author: options.author ?? SEED_USER,
      started: at,
      timeSpentSeconds: seconds,
    };
    issue.worklogs.push(worklog);
    issue.updated = at;
    issue.indexedAt = null;
    return worklog;
  }

  addAttachment(
    id: string,
    filename: string,
    bytes: Uint8Array,
    options: { mimeType?: string; author?: FakeUser; at?: number } = {},
  ): FakeAttachment {
    const issue = this.#require(id);
    const at = options.at ?? this.now();
    const attachment: FakeAttachment = {
      id: String((this.#nextId += 1)),
      filename,
      mimeType: options.mimeType ?? "application/octet-stream",
      bytes,
      author: options.author ?? SEED_USER,
      created: at,
    };
    issue.attachments.push(attachment);
    issue.updated = at;
    issue.indexedAt = null;
    return attachment;
  }

  /**
   * Delete an issue. Jira keeps nothing: there is no trash to list it from,
   * which is why a Jira deletion can only ever be found by noticing an id has
   * stopped appearing.
   */
  delete(id: string): void {
    this.issues.delete(id);
  }

  failNext(status: number, count = 1, extra: { retryAfter?: string; body?: unknown } = {}): void {
    for (let i = 0; i < count; i += 1) this.failures.push({ status, ...extra });
  }

  #require(id: string): FakeIssue {
    const issue = this.issues.get(id);
    if (!issue) throw new Error(`no seeded issue ${id}`);
    return issue;
  }

  #visible(issue: FakeIssue): boolean {
    return this.visibleProjects === undefined || this.visibleProjects.has(issue.project);
  }

  #indexedAt(issue: FakeIssue): number {
    return issue.indexedAt ?? issue.updated + this.searchLagMs;
  }

  #find(idOrKey: string): FakeIssue | undefined {
    const byId = this.issues.get(idOrKey);
    if (byId) return this.#visible(byId) ? byId : undefined;
    for (const issue of this.issues.values()) {
      if (issue.key === idOrKey) return this.#visible(issue) ? issue : undefined;
    }
    return undefined;
  }

  // ---- the server ------------------------------------------------------

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    this.requests.push({ method: req.method ?? "GET", path: url.pathname, at: this.now() });

    const failure = this.failures.shift();
    if (failure) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (failure.retryAfter !== undefined) headers["retry-after"] = failure.retryAfter;
      res
        .writeHead(failure.status, headers)
        .end(JSON.stringify(failure.body ?? { errorMessages: ["rate limited"] }));
      return;
    }

    const expected = `Basic ${Buffer.from(`${this.email}:${this.token}`).toString("base64")}`;
    if (req.headers.authorization !== expected) {
      send(res, 401, { errorMessages: ["Client must be authenticated to access this resource."] });
      return;
    }

    const body = await readBody(req);
    const parts = url.pathname
      .split("/")
      .filter((p) => p !== "")
      .map((p) => decodeURIComponent(p));

    // The media host an attachment download redirects to.
    if (parts[0] === "fake-media" && parts[1] !== undefined) {
      const found = this.#attachment(parts[1]);
      if (!found) {
        send(res, 404, { errorMessages: ["attachment not found"] });
        return;
      }
      res
        .writeHead(200, { "content-type": found.mimeType, "content-length": String(found.bytes.length) })
        .end(Buffer.from(found.bytes));
      return;
    }

    if (parts[0] !== "rest" || parts[1] !== "api" || parts[2] !== "3") {
      send(res, 404, { errorMessages: [`no route for ${url.pathname}`] });
      return;
    }

    const route = parts.slice(3);

    if (route[0] === "myself") {
      send(res, 200, {
        accountId: "acct-backup",
        accountType: "atlassian",
        emailAddress: this.email,
        displayName: "Backup Service",
        timeZone: this.timeZone,
        active: true,
      });
      return;
    }

    if (route[0] === "search" && route[1] === "jql") {
      const request =
        req.method === "POST"
          ? ((body ?? {}) as SearchRequest)
          : ({
              jql: url.searchParams.get("jql") ?? "",
              ...(url.searchParams.has("nextPageToken")
                ? { nextPageToken: url.searchParams.get("nextPageToken") ?? "" }
                : {}),
              maxResults: Number(url.searchParams.get("maxResults") ?? this.pageSize),
              fields: (url.searchParams.get("fields") ?? "").split(",").filter((f) => f !== ""),
            } satisfies SearchRequest);
      this.#search(res, request);
      return;
    }

    // POST /rest/api/3/changelog/bulkfetch
    if (route[0] === "changelog" && route[1] === "bulkfetch") {
      if (!this.bulkChangelog) {
        send(res, 404, { errorMessages: ["This endpoint is not available on this site."] });
        return;
      }
      this.#bulkChangelog(res, body ?? {});
      return;
    }

    // GET /rest/api/3/attachment/content/{id}
    if (route[0] === "attachment" && route[1] === "content" && route[2] !== undefined) {
      if (this.unservableAttachments.has(route[2]) || !this.#attachment(route[2])) {
        send(res, 404, { errorMessages: ["attachment not found"] });
        return;
      }
      // Jira does not serve the bytes itself; it redirects to media storage.
      res.writeHead(302, { location: `${this.url}/fake-media/${route[2]}` }).end();
      return;
    }

    if (route[0] === "issue" && route[1] !== undefined) {
      const issue = this.#find(route[1]);
      if (!issue) {
        send(res, 404, { errorMessages: ["Issue does not exist or you do not have permission to see it."] });
        return;
      }
      if (route[2] === "comment") {
        this.#paged(res, url, issue.comments.map((c) => this.#comment(c)), "comments");
        return;
      }
      if (route[2] === "worklog") {
        this.#paged(res, url, issue.worklogs.map((w) => this.#worklog(w)), "worklogs");
        return;
      }
      if (route[2] === "changelog") {
        const ordered = [...issue.changelog].sort((a, b) => a.created - b.created);
        this.#paged(res, url, ordered.map((e) => this.#changeEntry(e)), "values");
        return;
      }
      if (route[2] === undefined) {
        send(res, 200, this.#shape(issue, wantedFields(url.searchParams.get("fields")), false));
        return;
      }
    }

    if (route[0] === "project" && route[1] === "search") {
      const projects = [...new Set([...this.issues.values()].filter((i) => this.#visible(i)).map((i) => i.project))];
      send(res, 200, {
        isLast: true,
        startAt: 0,
        maxResults: 50,
        total: projects.length,
        values: projects.map((key, i) => ({ id: String(1000 + i), key, name: `${key} project` })),
      });
      return;
    }

    const configKey = route.join("/");
    if (configKey in this.config) {
      send(res, 200, this.config[configKey]);
      return;
    }

    send(res, 404, { errorMessages: [`no route for ${url.pathname}`] });
  }

  #attachment(id: string): FakeAttachment | undefined {
    for (const issue of this.issues.values()) {
      if (!this.#visible(issue)) continue;
      const found = issue.attachments.find((a) => a.id === id);
      if (found) return found;
    }
    return undefined;
  }

  #search(res: ServerResponse, request: SearchRequest): void {
    let query: ParsedJql;
    try {
      query = parseJql(request.jql ?? "", this.timeZone);
    } catch (error) {
      send(res, 400, { errorMessages: [(error as Error).message] });
      return;
    }

    const now = this.now();
    let pool = [...this.issues.values()]
      .filter((i) => this.#visible(i))
      // A change reaches the search index some time after it is written, so a
      // read taken now cannot see the most recent writes.
      .filter((i) => this.#indexedAt(i) <= now);

    if (query.projects) {
      const wanted = new Set(query.projects);
      pool = pool.filter((i) => wanted.has(i.project));
    }
    if (query.updatedFrom !== undefined) {
      const from = query.updatedFrom;
      pool = pool.filter((i) => i.updated >= from);
    }

    pool.sort(
      query.orderBy === "created"
        ? (a, b) => a.created - b.created || a.id.localeCompare(b.id)
        : (a, b) => a.updated - b.updated || a.id.localeCompare(b.id),
    );

    const maxResults = Math.min(Math.max(1, request.maxResults ?? this.pageSize), this.pageSize);
    const start = request.nextPageToken === undefined ? 0 : this.#tokens.get(request.nextPageToken);
    if (start === undefined) {
      send(res, 400, { errorMessages: ["The nextPageToken is invalid or has expired."] });
      return;
    }

    const page = pool.slice(start, start + maxResults);
    const end = start + page.length;
    const isLast = end >= pool.length;

    let nextPageToken: string | undefined;
    if (!isLast) {
      // A repeated token is a reported fault on the real endpoint. Modelled
      // so the connector is made to notice rather than loop forever.
      nextPageToken = this.repeatNextToken
        ? (request.nextPageToken ?? this.#issueToken(end))
        : this.#issueToken(end);
      if (this.repeatNextToken) this.#tokens.set(nextPageToken, start);
    }

    const fields = wantedFields(request.fields);
    send(res, 200, {
      issues: page.map((i) => this.#shape(i, fields, true)),
      isLast,
      // No `total`: the enhanced search endpoint does not return one.
      ...(nextPageToken === undefined ? {} : { nextPageToken }),
    });
  }

  #issueToken(offset: number): string {
    const token = `tok-${String(offset)}-${String(this.#tokens.size)}`;
    this.#tokens.set(token, offset);
    return token;
  }

  #bulkChangelog(res: ServerResponse, request: BulkChangelogRequest): void {
    const ids = request.issueIdsOrKeys ?? [];
    if (ids.length === 0) {
      send(res, 400, { errorMessages: ["issueIdsOrKeys must not be empty"] });
      return;
    }
    const issueChangeLogs = ids
      .map((idOrKey) => this.#find(idOrKey))
      .filter((issue): issue is FakeIssue => issue !== undefined)
      .map((issue) => ({
        issueId: issue.id,
        changeHistories: [...issue.changelog]
          .sort((a, b) => a.created - b.created)
          .map((e) => this.#changeEntry(e)),
      }));
    send(res, 200, { issueChangeLogs });
  }

  #paged(res: ServerResponse, url: URL, values: unknown[], key: string): void {
    const startAt = Number(url.searchParams.get("startAt") ?? "0");
    const maxResults = Math.min(Number(url.searchParams.get("maxResults") ?? "50"), 100);
    send(res, 200, {
      startAt,
      maxResults,
      total: values.length,
      [key]: values.slice(startAt, startAt + maxResults),
    });
  }

  #shape(issue: FakeIssue, wanted: Set<string> | "all", truncate: boolean): Record<string, unknown> {
    const limit = truncate ? this.embeddedLimit : issue.comments.length;

    const all: Record<string, unknown> = {
      ...issue.fields,
      project: { id: `p-${issue.project}`, key: issue.project, name: `${issue.project} project` },
      created: isoWithOffset(issue.created),
      updated: isoWithOffset(issue.updated),
      // Truncated inside a search result, exactly as Jira does: the count is
      // honest, the list is not. A backup that trusts the list loses comments.
      comment: {
        comments: issue.comments.slice(0, limit).map((c) => this.#comment(c)),
        maxResults: limit,
        total: issue.comments.length,
        startAt: 0,
      },
      worklog: {
        worklogs: issue.worklogs.slice(0, truncate ? this.embeddedLimit : issue.worklogs.length).map((w) => this.#worklog(w)),
        maxResults: truncate ? this.embeddedLimit : issue.worklogs.length,
        total: issue.worklogs.length,
        startAt: 0,
      },
      attachment: issue.attachments.map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.bytes.length,
        created: isoWithOffset(a.created),
        author: a.author,
        content: `${this.url}/rest/api/3/attachment/content/${a.id}`,
      })),
    };

    const fields =
      wanted === "all"
        ? all
        : Object.fromEntries(Object.entries(all).filter(([name]) => wanted.has(name)));

    return {
      id: issue.id,
      key: issue.key,
      self: `${this.url}/rest/api/3/issue/${issue.id}`,
      fields,
    };
  }

  #comment(c: FakeComment): Record<string, unknown> {
    return {
      id: c.id,
      author: c.author,
      body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: c.body }] }] },
      created: isoWithOffset(c.created),
      updated: isoWithOffset(c.updated),
    };
  }

  #worklog(w: FakeWorklog): Record<string, unknown> {
    return {
      id: w.id,
      author: w.author,
      comment: w.comment,
      started: isoWithOffset(w.started),
      timeSpentSeconds: w.timeSpentSeconds,
    };
  }

  #changeEntry(e: FakeChangelogEntry): Record<string, unknown> {
    return {
      id: e.id,
      author: e.author,
      created: isoWithOffset(e.created),
      items: e.items,
    };
  }
}

interface BulkChangelogRequest {
  issueIdsOrKeys?: string[];
}

interface SearchRequest {
  jql?: string;
  nextPageToken?: string;
  maxResults?: number;
  fields?: string[];
}

interface ParsedJql {
  projects?: string[];
  updatedFrom?: number;
  orderBy: "created" | "updated";
}

/**
 * Understands only what the connector sends:
 *
 *   [project in (A, B) AND] [updated >= "yyyy/MM/dd HH:mm"] ORDER BY <field> ASC
 *
 * Anything else is rejected, because a fake that is more permissive than Jira
 * lets the connector learn a query that would fail against a real site.
 */
export function parseJql(jql: string, timeZone: string): ParsedJql {
  let rest = jql.trim();
  const result: ParsedJql = { orderBy: "updated" };

  const order = /\s*order\s+by\s+(\w+)\s+(asc|desc)\s*$/i.exec(rest);
  if (order) {
    const field = (order[1] ?? "").toLowerCase();
    if (field !== "created" && field !== "updated") {
      throw new Error(`Field '${String(order[1])}' does not support ordering here.`);
    }
    if ((order[2] ?? "").toLowerCase() !== "asc") {
      throw new Error("the fake only serves ascending order");
    }
    result.orderBy = field;
    rest = rest.slice(0, order.index).trim();
  }

  // Jira Cloud refuses a query carrying no restriction at all. The fake did
  // not, which let the connector ship a first-run query that failed against
  // every real site. A fake more permissive than the thing it stands in for
  // is worse than no fake, so this is the real message, verbatim.
  if (rest === "") {
    throw new Error(
      "Unbounded JQL queries are not allowed here. Please add a search restriction to your query.",
    );
  }

  for (const clause of rest.split(/\s+AND\s+/i)) {
    // Matches every issue, since every issue is in a project. The connector
    // sends it when it has no other restriction, to satisfy the rule above.
    if (/^project\s+is\s+not\s+empty$/i.test(clause.trim())) continue;

    const projects = /^project\s+in\s+\(([^)]*)\)$/i.exec(clause.trim());
    if (projects) {
      result.projects = (projects[1] ?? "")
        .split(",")
        .map((p) => p.trim().replace(/^["']|["']$/g, ""))
        .filter((p) => p !== "");
      continue;
    }

    const updated = /^updated\s*>=\s*"([^"]+)"$/i.exec(clause.trim());
    if (updated) {
      result.updatedFrom = parseJqlDate(updated[1] ?? "", timeZone);
      continue;
    }

    throw new Error(`Error in the JQL Query: unsupported clause '${clause.trim()}'.`);
  }

  return result;
}

/**
 * JQL datetimes have minute precision and carry no zone, so they are read in
 * the account's timezone. Seconds are a syntax error, not a rounding.
 */
export function parseJqlDate(value: string, timeZone: string): number {
  const match = /^(\d{4})[/-](\d{2})[/-](\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(value.trim());
  if (!match) {
    throw new Error(`Date value '${value}' for field 'updated' is invalid. Valid formats include: 'yyyy/MM/dd HH:mm'`);
  }
  const [, y, mo, d, h, mi] = match;
  return zonedToEpoch(
    Number(y),
    Number(mo),
    Number(d),
    Number(h ?? "0"),
    Number(mi ?? "0"),
    timeZone,
  );
}

/** Wall-clock fields in a named zone, back to an instant. */
export function zonedToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  // Two passes: the offset itself depends on the instant, and one correction
  // is enough everywhere except the hour a DST change lands in.
  let guess = wall;
  for (let i = 0; i < 2; i += 1) guess = wall - offsetAt(guess, timeZone);
  return guess;
}

function offsetAt(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const at = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(at("year"), at("month") - 1, at("day"), at("hour") % 24, at("minute"), at("second"));
  return asUtc - epochMs;
}

function wantedFields(fields: string[] | string | null | undefined): Set<string> | "all" {
  const list = typeof fields === "string" ? fields.split(",") : (fields ?? []);
  const names = list.map((f) => f.trim()).filter((f) => f !== "");
  if (names.length === 0 || names.includes("*all")) return "all";
  return new Set(names);
}

/** Jira returns timestamps with a numeric offset, not a "Z". */
function isoWithOffset(at: number): string {
  return `${new Date(at).toISOString().replace("Z", "")}+0000`;
}

function stringify(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method !== "POST" && req.method !== "PUT" && req.method !== "PATCH") return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
