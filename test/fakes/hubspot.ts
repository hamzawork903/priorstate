/**
 * A fake HubSpot CRM API, served over real HTTP on a loopback port.
 *
 * It is a real server rather than a stubbed fetch so the connector's own URL
 * building, headers, paging and error handling are exercised. Everything here
 * is modelled on HubSpot's public API documentation; no account is contacted
 * and every record is invented for the repo.
 *
 * The behaviours that matter are the awkward ones, because those are what a
 * backup gets wrong:
 *
 * - search returns at most 10,000 results across all pages
 * - a change takes a moment to become visible to search
 * - archived records are only visible with archived=true
 * - rate limiting, on demand
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeRecord {
  id: string;
  type: string;
  properties: Record<string, string | null>;
  history: Record<string, HistoryEntry[]>;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  archivedAt: number | null;
  /**
   * When search can first see this version. Null means `updatedAt` plus the
   * server's `searchLagMs`. Set explicitly to model a record that reached the
   * index late, which is how an incremental read loses one.
   */
  indexedAt: number | null;
  /** Associated record ids, keyed by the other type. */
  associations: Record<string, string[]>;
}

export interface HistoryEntry {
  value: string | null;
  at: number;
  sourceType: string;
  sourceId: string;
  sourceLabel: string;
}

export interface RequestLogEntry {
  method: string;
  path: string;
  at: number;
}

export interface FakeHubSpotOptions {
  /** The token the server accepts. Anything else gets a 401. */
  token?: string;
  /**
   * How long a change takes to show up in search. HubSpot's search index is
   * not immediate, so a cursor taken from "now" can skip a record.
   */
  searchLagMs?: number;
  /** The total results search will page through. HubSpot's real cap is 10,000. */
  searchCap?: number;
  /** Scopes the token has. A request needing one it lacks gets a 403. */
  scopes?: string[];
}

const DEFAULT_SCOPES = [
  "crm.objects.contacts.read",
  "crm.objects.companies.read",
  "crm.objects.deals.read",
  "crm.schemas.deals.read",
];

/** Scope needed per object type, so a missing-scope test is realistic. */
const READ_SCOPE: Record<string, string> = {
  contacts: "crm.objects.contacts.read",
  companies: "crm.objects.companies.read",
  deals: "crm.objects.deals.read",
};

export class FakeHubSpot {
  #server: Server | undefined;
  #url = "";

  readonly records = new Map<string, FakeRecord>();
  readonly requests: RequestLogEntry[] = [];

  token: string;
  searchLagMs: number;
  searchCap: number;
  scopes: Set<string>;

  /** Queued statuses to return before serving normally, for rate-limit tests. */
  readonly failures: { status: number; retryAfter?: string; body?: unknown }[] = [];

  /** The clock the fake reads. Tests can freeze or move it. */
  now: () => number = () => Date.now();

  /** Pipelines and property definitions, returned by the config endpoints. */
  pipelines: Record<string, unknown[]> = {};
  properties: Record<string, unknown[]> = {};

  constructor(options: FakeHubSpotOptions = {}) {
    this.token = options.token ?? "pat-test-token";
    this.searchLagMs = options.searchLagMs ?? 0;
    this.searchCap = options.searchCap ?? 10_000;
    this.scopes = new Set(options.scopes ?? DEFAULT_SCOPES);
  }

  get url(): string {
    if (this.#url === "") throw new Error("the fake is not started");
    return this.#url;
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        res.writeHead(500).end('{"message":"fake server fault"}');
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

  // ---- seeding, as a test would drive it -------------------------------

  /** Create a record. Returns it, so a test can read back the generated id. */
  seed(
    type: string,
    properties: Record<string, string | null>,
    options: {
      id?: string;
      at?: number;
      indexedAt?: number;
      associations?: Record<string, string[]>;
    } = {},
  ): FakeRecord {
    const at = options.at ?? this.now();
    const id = options.id ?? String(this.records.size + 1);
    const record: FakeRecord = {
      id,
      type,
      properties: {
        ...properties,
        createdate: new Date(at).toISOString(),
        hs_lastmodifieddate: new Date(at).toISOString(),
      },
      history: {},
      createdAt: at,
      updatedAt: at,
      archived: false,
      archivedAt: null,
      indexedAt: options.indexedAt ?? null,
      associations: options.associations ?? {},
    };
    for (const [key, value] of Object.entries(properties)) {
      record.history[key] = [
        {
          value,
          at,
          sourceType: "IMPORT",
          sourceId: "import:seed",
          sourceLabel: "Initial import",
        },
      ];
    }
    this.records.set(`${type}/${id}`, record);
    return record;
  }

  /** Seed many at once, with ids and timestamps that step predictably. */
  seedMany(
    type: string,
    count: number,
    build: (i: number) => Record<string, string | null>,
    options: { startAt?: number; stepMs?: number } = {},
  ): FakeRecord[] {
    const start = options.startAt ?? this.now() - count * (options.stepMs ?? 1000);
    const step = options.stepMs ?? 1000;
    return Array.from({ length: count }, (_, i) =>
      this.seed(type, build(i), { id: `${type}-${String(i + 1)}`, at: start + i * step }),
    );
  }

  /** Change properties, recording who did it, as HubSpot's history does. */
  update(
    type: string,
    id: string,
    properties: Record<string, string | null>,
    actor: { sourceType?: string; sourceId?: string; sourceLabel?: string } = {},
    at = this.now(),
  ): FakeRecord {
    const record = this.#require(type, id);
    record.updatedAt = at;
    // A fresh write goes back to waiting on the index.
    record.indexedAt = null;
    record.properties.hs_lastmodifieddate = new Date(at).toISOString();
    for (const [key, value] of Object.entries(properties)) {
      record.properties[key] = value;
      (record.history[key] ??= []).unshift({
        value,
        at,
        sourceType: actor.sourceType ?? "CRM_UI",
        sourceId: actor.sourceId ?? "userId:1",
        sourceLabel: actor.sourceLabel ?? "Dana Vega",
      });
    }
    return record;
  }

  /** Archive, which is what HubSpot calls a delete. The record stays readable with archived=true. */
  archive(type: string, id: string, at = this.now()): void {
    const record = this.#require(type, id);
    record.archived = true;
    record.archivedAt = at;
    record.updatedAt = at;
  }

  /** Remove a record outright, as a hard delete or a purge would. */
  purge(type: string, id: string): void {
    this.records.delete(`${type}/${id}`);
  }

  /** Make the next `count` requests fail with `status`. */
  failNext(status: number, count = 1, extra: { retryAfter?: string; body?: unknown } = {}): void {
    for (let i = 0; i < count; i += 1) this.failures.push({ status, ...extra });
  }

  #require(type: string, id: string): FakeRecord {
    const record = this.records.get(`${type}/${id}`);
    if (!record) throw new Error(`no seeded record ${type}/${id}`);
    return record;
  }

  #indexedAt(record: FakeRecord): number {
    return record.indexedAt ?? record.updatedAt + this.searchLagMs;
  }

  #live(type: string): FakeRecord[] {
    return [...this.records.values()]
      .filter((r) => r.type === type && !r.archived)
      .sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
  }

  #archived(type: string): FakeRecord[] {
    return [...this.records.values()]
      .filter((r) => r.type === type && r.archived)
      .sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0) || a.id.localeCompare(b.id));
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
        .end(JSON.stringify(failure.body ?? { status: "error", message: "rate limited" }));
      return;
    }

    if (req.headers.authorization !== `Bearer ${this.token}`) {
      send(res, 401, { status: "error", message: "Authentication credentials not found" });
      return;
    }

    const body = await readBody(req);
    // A real server decodes each path segment; an id containing "/" or a
    // space arrives percent-encoded and must come back out intact.
    const parts = url.pathname
      .split("/")
      .filter((p) => p !== "")
      .map((p) => decodeURIComponent(p));

    // GET /account-info/v3/details
    if (url.pathname === "/account-info/v3/details") {
      send(res, 200, {
        portalId: 24681012,
        accountType: "STANDARD",
        timeZone: "Europe/London",
        companyCurrency: "GBP",
        uiDomain: "app.hubspot.com",
      });
      return;
    }

    // GET /crm/v3/pipelines/{type}
    if (parts[0] === "crm" && parts[1] === "v3" && parts[2] === "pipelines" && parts[3]) {
      send(res, 200, { results: this.pipelines[parts[3]] ?? [] });
      return;
    }

    // GET /crm/v3/properties/{type}
    if (parts[0] === "crm" && parts[1] === "v3" && parts[2] === "properties" && parts[3]) {
      send(res, 200, { results: this.properties[parts[3]] ?? [] });
      return;
    }

    // GET /crm/v4/objects/{type}/{id}/associations/{toType}
    if (
      parts[0] === "crm" &&
      parts[1] === "v4" &&
      parts[2] === "objects" &&
      parts[4] &&
      parts[5] === "associations" &&
      parts[6]
    ) {
      const record = this.records.get(`${parts[3] ?? ""}/${parts[4]}`);
      if (!record) {
        send(res, 404, { status: "error", message: "resource not found" });
        return;
      }
      send(res, 200, {
        results: (record.associations[parts[6]] ?? []).map((id) => ({
          toObjectId: id,
          associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }],
        })),
      });
      return;
    }

    if (parts[0] === "crm" && parts[1] === "v3" && parts[2] === "objects" && parts[3]) {
      const type = parts[3];
      const scope = READ_SCOPE[type];
      if (scope !== undefined && !this.scopes.has(scope)) {
        send(res, 403, {
          status: "error",
          message: `This app hasn't been granted all required scopes: ${scope}`,
          category: "MISSING_SCOPES",
        });
        return;
      }

      // POST /crm/v3/objects/{type}/search
      if (parts[4] === "search" && req.method === "POST") {
        this.#search(res, type, body);
        return;
      }

      // GET /crm/v3/objects/{type}/{id}
      if (parts[4] !== undefined) {
        this.#one(res, type, parts[4], url);
        return;
      }

      // GET /crm/v3/objects/{type}
      this.#list(res, type, url);
      return;
    }

    send(res, 404, { status: "error", message: `no route for ${url.pathname}` });
  }

  #list(res: ServerResponse, type: string, url: URL): void {
    const wantArchived = url.searchParams.get("archived") === "true";
    const limit = clampLimit(url.searchParams.get("limit"), 100, 100);
    const after = url.searchParams.get("after");
    const pool = wantArchived ? this.#archived(type) : this.#live(type);

    const start = after === null ? 0 : Number(after);
    if (!Number.isInteger(start) || start < 0) {
      send(res, 400, { status: "error", message: "invalid after" });
      return;
    }

    const page = pool.slice(start, start + limit);
    const next = start + limit < pool.length ? String(start + limit) : null;

    send(res, 200, {
      results: page.map((r) => this.#shape(r, url.searchParams)),
      ...(next === null ? {} : { paging: { next: { after: next } } }),
    });
  }

  #one(res: ServerResponse, type: string, id: string, url: URL): void {
    const record = this.records.get(`${type}/${id}`);
    const wantArchived = url.searchParams.get("archived") === "true";
    if (!record || (record.archived && !wantArchived)) {
      send(res, 404, { status: "error", message: "resource not found", category: "OBJECT_NOT_FOUND" });
      return;
    }
    send(res, 200, this.#shape(record, url.searchParams));
  }

  #search(res: ServerResponse, type: string, body: unknown): void {
    const request = (body ?? {}) as {
      filterGroups?: { filters?: { propertyName?: string; operator?: string; value?: string }[] }[];
      limit?: number;
      after?: string;
      properties?: string[];
      sorts?: unknown[];
    };

    const limit = clampLimit(String(request.limit ?? 100), 100, 200);
    const start = Number(request.after ?? "0");

    // HubSpot refuses to page past 10,000 results, however the query is written.
    if (start + limit > this.searchCap) {
      send(res, 400, {
        status: "error",
        message: `The paging limit is ${String(this.searchCap)} results. Narrow the query.`,
        category: "VALIDATION_ERROR",
      });
      return;
    }

    // A record reaches the search index some time after it is written, so a
    // read taken now cannot see the most recent writes.
    const now = this.now();
    let pool = this.#live(type).filter((r) => this.#indexedAt(r) <= now);

    for (const group of request.filterGroups ?? []) {
      for (const filter of group.filters ?? []) {
        if (filter.propertyName !== "hs_lastmodifieddate") continue;
        const value = Number(filter.value);
        if (Number.isNaN(value)) continue;
        if (filter.operator === "GTE") pool = pool.filter((r) => r.updatedAt >= value);
        else if (filter.operator === "GT") pool = pool.filter((r) => r.updatedAt > value);
        else if (filter.operator === "LT") pool = pool.filter((r) => r.updatedAt < value);
        else if (filter.operator === "LTE") pool = pool.filter((r) => r.updatedAt <= value);
      }
    }

    const page = pool.slice(start, start + limit);
    const nextOffset = start + limit;
    const params = new URLSearchParams();
    for (const property of request.properties ?? []) params.append("properties", property);

    send(res, 200, {
      total: pool.length,
      results: page.map((r) => this.#shape(r, params)),
      // The cursor is offered even past the cap, as HubSpot does. Following it
      // is what produces the 400 above: the cap is enforced on the request,
      // not by withholding the cursor.
      ...(nextOffset < pool.length ? { paging: { next: { after: String(nextOffset) } } } : {}),
    });
  }

  #shape(record: FakeRecord, params: URLSearchParams): Record<string, unknown> {
    const wanted = params.getAll("properties").flatMap((p) => p.split(","));
    const withHistory = params.getAll("propertiesWithHistory").flatMap((p) => p.split(","));

    const properties: Record<string, string | null> =
      wanted.length === 0
        ? { ...record.properties }
        : Object.fromEntries(
            ["createdate", "hs_lastmodifieddate", ...wanted].map((key) => [
              key,
              record.properties[key] ?? null,
            ]),
          );

    const shaped: Record<string, unknown> = {
      id: record.id,
      properties,
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      archived: record.archived,
    };

    if (record.archived && record.archivedAt !== null) {
      shaped.archivedAt = new Date(record.archivedAt).toISOString();
    }

    if (withHistory.length > 0) {
      shaped.propertiesWithHistory = Object.fromEntries(
        withHistory
          .filter((key) => record.history[key] !== undefined)
          .map((key) => [
            key,
            (record.history[key] ?? []).map((entry) => ({
              value: entry.value,
              timestamp: new Date(entry.at).toISOString(),
              sourceType: entry.sourceType,
              sourceId: entry.sourceId,
              sourceLabel: entry.sourceLabel,
            })),
          ]),
      );
    }

    return shaped;
  }
}

function clampLimit(raw: string | null, fallback: number, max: number): number {
  const value = raw === null ? fallback : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), max);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" }).end(text);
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
