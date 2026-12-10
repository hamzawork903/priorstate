/**
 * The HubSpot CRM connector.
 *
 * Three HubSpot behaviours shape everything here, and each is the reason a
 * naive backup loses data:
 *
 * 1. Search pages through at most 10,000 results. A portal with more changes
 *    than that since the last run cannot be read in one query, so the window
 *    is narrowed and the read continues from the last timestamp seen.
 * 2. The search index lags behind writes. A cursor set to "now" skips records
 *    written in the last moments, forever. The cursor is rewound by the lag.
 * 3. A list endpoint returns only HubSpot's default properties. A backup that
 *    does not ask for the portal's own properties silently stores a fraction
 *    of each record, and looks like it worked.
 */
import type { Actor } from "../core/format.js";
import { HttpClient, HttpError, TokenBucket, type Clock } from "./http.js";
import type {
  ChangePage,
  Connector,
  ConnectorInfo,
  ConfigObject,
  CheckResult,
  DeletedRecord,
  FetchedRecord,
  FieldHistory,
  TypeCursor,
  TypeInfo,
} from "./types.js";

/** HubSpot's public API host. */
export const HUBSPOT_API = "https://api.hubapi.com";

/**
 * How far behind a search read is rewound. HubSpot does not publish an index
 * lag, so this is deliberately generous: re-reading a record costs one request
 * and a skipped record is lost until a full listing runs.
 */
export const DEFAULT_SEARCH_LAG_MS = 5 * 60_000;

/** The documented cap on paging through search results. */
export const SEARCH_RESULT_CAP = 10_000;

/** Properties whose value moves without the record meaningfully changing. */
const VOLATILE: readonly string[] = ["updatedAt", "properties.hs_lastmodifieddate"];

/** The object types the connector knows, with the scope each needs. */
const KNOWN_TYPES: Record<string, { label: string; scope: string; hasPipelines: boolean }> = {
  contacts: { label: "contacts", scope: "crm.objects.contacts.read", hasPipelines: false },
  companies: { label: "companies", scope: "crm.objects.companies.read", hasPipelines: false },
  deals: { label: "deals", scope: "crm.objects.deals.read", hasPipelines: true },
  tickets: { label: "tickets", scope: "crm.objects.tickets.read", hasPipelines: true },
};

export interface HubSpotOptions {
  /** A private app access token. Never logged, never stored. */
  token: string;
  /** Types to back up. Defaults to contacts, companies and deals. */
  types?: readonly string[];
  /** Overridden by tests to point at the fake. */
  baseUrl?: string;
  /** Sustained requests per second. HubSpot's published limit is 11/s on most plans. */
  perSecond?: number;
  /** Types whose associations are followed. One request per record, so it is opt-in. */
  associationsFor?: Readonly<Record<string, readonly string[]>>;
  searchLagMs?: number;
  /**
   * The vendor's paging cap. Only lowered by tests: windowing past 10,000 is
   * the behaviour most worth testing and the least affordable to seed.
   */
  searchResultCap?: number;
  /** Rows per page. HubSpot allows 200 for search, 100 for listing. */
  pageSize?: number;
  clock?: Clock;
  fetch?: ConstructorParameters<typeof HttpClient>[0]["fetch"];
}

export class HubSpotConnector implements Connector {
  readonly #http: HttpClient;
  readonly #types: readonly string[];
  readonly #associationsFor: Readonly<Record<string, readonly string[]>>;
  readonly #searchLagMs: number;
  readonly #searchCap: number;
  readonly #pageSize: number;
  /** Property names per type, read once from the portal's own schema. */
  readonly #propertyCache = new Map<string, readonly string[]>();

  readonly info: ConnectorInfo;

  constructor(options: HubSpotOptions) {
    if (options.token.trim() === "") throw new Error("a HubSpot token is required");

    this.#types = options.types ?? ["contacts", "companies", "deals"];
    for (const type of this.#types) {
      if (!(type in KNOWN_TYPES)) {
        throw new Error(
          `unknown HubSpot type "${type}"; known types are ${Object.keys(KNOWN_TYPES).join(", ")}`,
        );
      }
    }

    this.#associationsFor = options.associationsFor ?? {};
    this.#searchLagMs = options.searchLagMs ?? DEFAULT_SEARCH_LAG_MS;
    this.#searchCap = options.searchResultCap ?? SEARCH_RESULT_CAP;
    this.#pageSize = Math.min(options.pageSize ?? 100, 100);

    this.#http = new HttpClient({
      baseUrl: options.baseUrl ?? HUBSPOT_API,
      headers: { authorization: `Bearer ${options.token}` },
      bucket: new TokenBucket({
        capacity: options.perSecond ?? 11,
        perSecond: options.perSecond ?? 11,
        ...(options.clock ? { clock: options.clock } : {}),
      }),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });

    this.info = {
      id: "hubspot",
      apiVersion: "v3",
      capabilities: {
        // Archived records stay listable, so a deletion is a fact, not a guess.
        listsDeleted: true,
        // Not on a change page: search cannot return property history. The
        // actor is fetched for the records a detector flags.
        reportsActor: true,
        recordVersions: false,
        incrementalResultCap: this.#searchCap,
        incrementalLagMs: this.#searchLagMs,
      },
      types: this.#types.map(
        (name): TypeInfo => ({
          name,
          label: KNOWN_TYPES[name]?.label ?? name,
          volatileFields: VOLATILE,
        }),
      ),
    };
  }

  async check(): Promise<CheckResult> {
    const problems: string[] = [];
    const warnings: string[] = [];
    let identity: string | undefined;

    try {
      const details = await this.#http.json<{ portalId?: number; accountType?: string }>(
        "/account-info/v3/details",
      );
      if (details.portalId !== undefined) {
        identity = `HubSpot portal ${String(details.portalId)}`;
      }
    } catch (error) {
      if (error instanceof HttpError && error.isAuth) {
        return { ok: false, problems: ["the token was rejected"], warnings: [] };
      }
      throw error;
    }

    // One cheap read per type, which is the only way to learn whether the
    // token carries the scope. HubSpot does not list a token's scopes.
    for (const type of this.#types) {
      try {
        await this.#http.json(`/crm/v3/objects/${type}`, { query: { limit: 1 } });
      } catch (error) {
        if (error instanceof HttpError && error.isAuth) {
          problems.push(
            `no read access to ${type}; the token needs ${KNOWN_TYPES[type]?.scope ?? "the read scope"}`,
          );
        } else {
          throw error;
        }
      }
    }

    // Archived listing is how deletions are detected. Without it the backup
    // still runs, but a deletion is only ever inferred from a full listing.
    for (const type of this.#types) {
      try {
        await this.#http.json(`/crm/v3/objects/${type}`, { query: { limit: 1, archived: true } });
      } catch {
        warnings.push(`cannot list archived ${type}; deletions will be found by listing instead`);
      }
    }

    return { ok: problems.length === 0, ...(identity === undefined ? {} : { identity }), problems, warnings };
  }

  async *changes(type: string, cursor: TypeCursor): AsyncIterable<ChangePage> {
    const properties = await this.#propertyNames(type);

    // Rewind, because a record written just before the last run finished may
    // not have reached the search index by the time that run read it.
    let from =
      cursor.modifiedAfter === null ? 0 : Math.max(0, cursor.modifiedAfter.getTime() - this.#searchLagMs);
    let newest = cursor.modifiedAfter?.getTime() ?? 0;

    // Narrowing the window restarts at a timestamp already partly read, so
    // records at exactly that millisecond would come back twice.
    let seenAtWindowStart = new Set<string>();
    let offset = 0;

    for (;;) {
      const page = await this.#search(type, from, offset, properties);
      const fresh = page.results.filter((r) => !seenAtWindowStart.has(r.id));

      for (const result of fresh) {
        const at = Date.parse(result.updatedAt ?? "");
        if (!Number.isNaN(at)) newest = Math.max(newest, at);
      }

      const records = await Promise.all(fresh.map((r) => this.#toRecord(type, r)));
      const next = page.paging?.next?.after;
      const atCap = next !== undefined && Number(next) + this.#pageSize > this.#searchCap;
      const done = next === undefined;

      yield {
        records,
        cursor: { modifiedAfter: newest === 0 ? null : new Date(newest) },
        done,
      };

      if (done) return;

      if (!atCap) {
        offset = Number(next);
        continue;
      }

      // Past the cap. Restart the query from the newest change seen, keeping
      // the ids at that exact millisecond so they are not read twice.
      const boundary = newest;
      const atBoundary = new Set(
        page.results.filter((r) => Date.parse(r.updatedAt ?? "") === boundary).map((r) => r.id),
      );
      if (boundary <= from && atBoundary.size >= this.#searchCap) {
        throw new Error(
          `more than ${String(this.#searchCap)} ${type} share one modification timestamp; ` +
            "this window cannot be read incrementally, run a full listing instead",
        );
      }
      from = boundary;
      seenAtWindowStart = atBoundary;
      offset = 0;
    }
  }

  async *listIds(type: string): AsyncIterable<string> {
    let after: string | undefined;
    for (;;) {
      const page = await this.#http.json<ListResponse>(`/crm/v3/objects/${type}`, {
        query: { limit: this.#pageSize, after, properties: "hs_object_id" },
      });
      for (const result of page.results) yield result.id;
      after = page.paging?.next?.after;
      if (after === undefined) return;
    }
  }

  async *listDeleted(type: string, since: Date | null): AsyncIterable<DeletedRecord> {
    let after: string | undefined;
    const cutoff = since === null ? 0 : since.getTime();

    for (;;) {
      const page = await this.#http.json<ListResponse>(`/crm/v3/objects/${type}`, {
        query: { limit: this.#pageSize, after, archived: true },
      });

      for (const result of page.results) {
        const at = result.archivedAt === undefined ? null : Date.parse(result.archivedAt);
        // Filtered, not stopped at: HubSpot does not document an order for
        // the archived listing, so an old entry says nothing about the rest.
        // The whole archived list is paged every run; it is small, and being
        // wrong here means missing a deletion, which is the one thing this
        // tool exists to catch.
        if (at !== null && at < cutoff) continue;
        yield { type, id: result.id, deletedAt: at === null || Number.isNaN(at) ? null : new Date(at) };
      }

      after = page.paging?.next?.after;
      if (after === undefined) return;
    }
  }

  async get(type: string, id: string): Promise<FetchedRecord | undefined> {
    const properties = await this.#propertyNames(type);
    const response = await this.#http.raw(`/crm/v3/objects/${type}/${encodeURIComponent(id)}`, {
      query: {
        ...(properties.length === 0 ? {} : { properties: properties.join(",") }),
        archived: false,
      },
      allow: [404],
    });

    if (response.status === 404) {
      // Not live. It may still exist archived, which is a deletion we can date.
      const archived = await this.#http.raw(`/crm/v3/objects/${type}/${encodeURIComponent(id)}`, {
        query: { archived: true },
        allow: [404],
      });
      if (archived.status === 404) return undefined;
      return this.#toRecord(type, decode<HubSpotObject>(archived.bytes));
    }

    return this.#toRecord(type, decode<HubSpotObject>(response.bytes));
  }

  /**
   * Who changed what, for the records a detector flagged. Not fetched for
   * every record: history is only available one record at a time, so asking
   * for a whole portal would cost one request per record.
   */
  async fetchChangeHistory(
    type: string,
    ids: readonly string[],
  ): Promise<Map<string, FieldHistory[]>> {
    const properties = await this.#propertyNames(type);
    const result = new Map<string, FieldHistory[]>();

    for (const id of ids) {
      const response = await this.#http.raw(`/crm/v3/objects/${type}/${encodeURIComponent(id)}`, {
        query: {
          archived: false,
          ...(properties.length === 0 ? {} : { propertiesWithHistory: properties.join(",") }),
        },
        allow: [404],
      });
      if (response.status === 404) continue;

      const object = decode<HubSpotObject>(response.bytes);
      const history: FieldHistory[] = [];
      for (const [field, entries] of Object.entries(object.propertiesWithHistory ?? {})) {
        for (const entry of entries) {
          const at = Date.parse(entry.timestamp);
          if (Number.isNaN(at)) continue;
          history.push({ field, value: entry.value, at: new Date(at), actor: actorFrom(entry) });
        }
      }
      history.sort((a, b) => b.at.getTime() - a.at.getTime());
      result.set(id, history);
    }

    return result;
  }

  /**
   * Pipelines and property definitions. These are small, change rarely, and
   * are what a restore needs before any record can be written back; a deal
   * whose pipeline stage no longer exists cannot be restored.
   */
  async *snapshotConfig(): AsyncIterable<ConfigObject> {
    for (const type of this.#types) {
      const properties = await this.#http.json<{ results: unknown[] }>(
        `/crm/v3/properties/${type}`,
      );
      yield { name: `properties/${type}`, data: properties.results };

      if (KNOWN_TYPES[type]?.hasPipelines === true) {
        const pipelines = await this.#http.json<{ results: unknown[] }>(
          `/crm/v3/pipelines/${type}`,
        );
        yield { name: `pipelines/${type}`, data: pipelines.results };
      }
    }
  }

  // ---- internals -------------------------------------------------------

  /**
   * Every property the portal defines for a type. A backup that stores only
   * HubSpot's defaults drops the portal's own fields, which is most of what
   * anyone cares about, and gives no sign it has done so.
   */
  async #propertyNames(type: string): Promise<readonly string[]> {
    const cached = this.#propertyCache.get(type);
    if (cached) return cached;

    const response = await this.#http.json<{ results: { name?: string }[] }>(
      `/crm/v3/properties/${type}`,
    );
    const names = response.results
      .map((p) => p.name)
      .filter((name): name is string => typeof name === "string" && name !== "")
      .sort();

    this.#propertyCache.set(type, names);
    return names;
  }

  async #search(
    type: string,
    from: number,
    offset: number,
    properties: readonly string[],
  ): Promise<SearchResponse> {
    return this.#http.json<SearchResponse>(`/crm/v3/objects/${type}/search`, {
      method: "POST",
      body: {
        filterGroups: [
          {
            filters: [
              { propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(from) },
            ],
          },
        ],
        // Ascending, so narrowing the window can resume from the last record
        // read. Descending would make a restart start over.
        sorts: [{ propertyName: "hs_lastmodifieddate", direction: "ASCENDING" }],
        ...(properties.length === 0 ? {} : { properties }),
        limit: this.#pageSize,
        after: String(offset),
      },
    });
  }

  async #toRecord(type: string, object: HubSpotObject): Promise<FetchedRecord> {
    const modified = Date.parse(object.updatedAt ?? "");
    const record: FetchedRecord = {
      type,
      id: object.id,
      modifiedAt: Number.isNaN(modified) ? null : new Date(modified),
      data: object,
    };

    const targets = this.#associationsFor[type];
    if (targets && targets.length > 0) {
      const related = [];
      for (const target of targets) {
        for (const id of await this.#associations(type, object.id, target)) {
          related.push({ type: target, id });
        }
      }
      if (related.length > 0) record.related = related;
    }

    return record;
  }

  async #associations(type: string, id: string, target: string): Promise<string[]> {
    const response = await this.#http.raw(
      `/crm/v4/objects/${type}/${encodeURIComponent(id)}/associations/${target}`,
      { query: { limit: 500 }, allow: [404] },
    );
    if (response.status === 404) return [];
    const body = decode<{ results?: { toObjectId?: string | number }[] }>(response.bytes);
    return (body.results ?? [])
      .map((r) => (r.toObjectId === undefined ? undefined : String(r.toObjectId)))
      .filter((v): v is string => v !== undefined);
  }
}

// ---- HubSpot's response shapes, as far as we rely on them ---------------

interface HubSpotObject {
  id: string;
  properties?: Record<string, string | null>;
  createdAt?: string;
  updatedAt?: string;
  archived?: boolean;
  archivedAt?: string;
  propertiesWithHistory?: Record<string, HistoryEntry[]>;
}

interface HistoryEntry {
  value: string | null;
  timestamp: string;
  sourceType?: string;
  sourceId?: string;
  sourceLabel?: string;
}

interface ListResponse {
  results: HubSpotObject[];
  paging?: { next?: { after?: string } };
}

interface SearchResponse {
  total?: number;
  results: HubSpotObject[];
  paging?: { next?: { after?: string } };
}

function decode<T>(bytes: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/**
 * HubSpot's `sourceType` values, mapped to the handful of kinds a report
 * needs. An unlisted value maps to "unknown" and the raw value is kept, so a
 * source HubSpot adds later is never silently relabelled.
 */
const ACTOR_TYPE: Record<string, string> = {
  CRM_UI: "user",
  EMAIL: "user",
  SALES: "user",
  TASK: "user",
  FORM: "contact",
  IMPORT: "import",
  MIGRATION: "import",
  API: "integration",
  INTEGRATION: "integration",
  SALESFORCE: "integration",
  AUTOMATION_PLATFORM: "automation",
  WORKFLOWS: "automation",
  CALCULATED: "automation",
  ANALYTICS: "automation",
};

/**
 * HubSpot names the source of a change, not always a person: an import, a
 * workflow or an integration. Keeping the distinction matters, because "one
 * actor changed 40,000 records" reads very differently for a workflow.
 */
function actorFrom(entry: HistoryEntry): Actor {
  const source = entry.sourceType ?? "UNKNOWN";
  return {
    type: ACTOR_TYPE[source] ?? "unknown",
    ...(entry.sourceId === undefined ? {} : { id: entry.sourceId }),
    ...(entry.sourceLabel === undefined ? {} : { label: entry.sourceLabel }),
    source,
  };
}
