// Geni REST API client

import type {
  GeniProfile,
  GeniProfileUpdatePayload,
  GeniUnionUpdatePayload,
  GeniDeleteResponse,
  GeniImmediateFamily,
  GeniRelationshipPathResponse,
  GeniUnion,
  GeniDocumentsResponse,
  GeniProfilesPageResponse,
  GeniSearchResponse,
  GeniMergeCandidatesResponse,
  RelationshipType,
} from "./types.js";
import type { OAuthConfig, TokenStore } from "./oauth.js";
import { getGeniOrigin, refreshAccessToken } from "./oauth.js";

const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 40;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;
const DEFAULT_MAX_429_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30_000;
const PROFILE_FIELDS = [
  "id",
  "guid",
  "name",
  "display_name",
  "first_name",
  "middle_name",
  "last_name",
  "maiden_name",
  "suffix",
  "title",
  "nicknames",
  "gender",
  "is_alive",
  "public",
  "big_tree",
  "claimed",
  "locked",
  "master_profile",
  "merge_pending",
  "merged_into",
  "occupation",
  "cause_of_death",
  "url",
  "profile_url",
  "birth",
  "baptism",
  "death",
  "burial",
  "current_residence",
  "about_me",
  "unions",
  "nationalities",
  "names",
  "photo_urls",
  "created_at",
  "updated_at",
  "managers",
].join(",");

const SUMMARY_PROFILE_FIELDS = [
  "id",
  "name",
  "display_name",
  "gender",
  "is_alive",
  "public",
  "claimed",
  "birth",
  "death",
  "profile_url",
  "url",
].join(",");

// Fields for `{ focus, nodes }` family graphs, covering both profile and union
// nodes. By default Geni omits full names, dates and places from these graphs.
const FAMILY_GRAPH_FIELDS = [
  "id",
  "name",
  "display_name",
  "first_name",
  "last_name",
  "gender",
  "is_alive",
  "birth",
  "death",
  "edges",
  "status",
  "marriage",
  "divorce",
].join(",");

export class GeniClient {
  // Coalesces concurrent refresh attempts so only one HTTP call is made.
  private refreshPromise: Promise<string> | null = null;
  // Serializes rate-limit accounting across concurrent requests.
  private rateLimitQueue: Promise<void> = Promise.resolve();
  private requestTimestamps: number[] = [];
  private readonly rateLimitMaxRequests = Number(
    process.env.GENI_RATE_LIMIT_MAX_REQUESTS ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS
  );
  private readonly rateLimitWindowMs = Number(
    process.env.GENI_RATE_LIMIT_WINDOW_MS ?? DEFAULT_RATE_LIMIT_WINDOW_MS
  );
  private readonly max429Retries = Number(
    process.env.GENI_MAX_429_RETRIES ?? DEFAULT_MAX_429_RETRIES
  );

  constructor(
    private readonly tokenStore: TokenStore,
    private readonly oauthConfig: OAuthConfig | null
  ) {}

  // ── Low-level HTTP ──────────────────────────────────────────────────────────

  private async getAccessToken(): Promise<string> {
    const token = this.tokenStore.getAccessToken();
    if (token) return token;

    // Coalesce concurrent callers onto a single refresh request.
    if (!this.refreshPromise) {
      this.refreshPromise = this.doRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async doRefresh(): Promise<string> {
    const refreshToken = this.tokenStore.getRefreshToken();
    if (!refreshToken || !this.oauthConfig) {
      throw new Error(
        "No valid access token available. Run the OAuth flow first: " +
          "use the 'get_authorization_url' tool, visit the URL, then call 'exchange_code' with the returned code."
      );
    }

    const tokenResponse = await refreshAccessToken(
      this.oauthConfig,
      refreshToken
    );
    this.tokenStore.setTokens(
      tokenResponse.access_token,
      tokenResponse.refresh_token,
      tokenResponse.expires_in
    );
    return tokenResponse.access_token;
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    params?: Record<string, string>,
    body?: unknown
  ): Promise<T> {
    const origin = getGeniOrigin();
    const url = new URL(`${origin}/api${path}`);
    // Defense in depth: never let a crafted path escape the /api/ prefix.
    if (url.origin !== origin || !url.pathname.startsWith("/api/")) {
      throw new Error("Refusing to call a non-API Geni URL");
    }
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      // Geni's API accepts JSON or form data, but its server has been observed
      // to return 500 ("Geni will be right back") on JSON bodies containing
      // long text with newlines (e.g. about_me). Form-encoded payloads — which
      // match every example in the Geni docs — are reliable, so we use those.
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = encodeFormBody(body);
    }

    let refreshed = false;
    let rateLimitRetries = 0;
    while (true) {
      // Send the token in the Authorization header (as Geni recommends) rather
      // than the query string, so it never ends up in proxy or server logs.
      headers["Authorization"] = `Bearer ${await this.getAccessToken()}`;
      await this.acquireRateLimitSlot();
      const res = await fetch(url.toString(), init);

      if (res.status === 429 && rateLimitRetries < this.max429Retries) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => {});
        // Cap server-supplied Retry-After so a buggy value can't hang the request.
        const waitMs = Math.min(
          retryAfterMs ?? computeBackoffMs(rateLimitRetries),
          MAX_RETRY_WAIT_MS
        );
        rateLimitRetries++;
        await sleep(waitMs);
        continue;
      }

      // A stale access token (loaded from file or env after server-side expiry)
      // comes back as 401. Drop it, refresh once via refresh token, and retry.
      if (
        res.status === 401 &&
        !refreshed &&
        this.tokenStore.getRefreshToken() &&
        this.oauthConfig
      ) {
        refreshed = true;
        this.tokenStore.invalidateAccessToken?.();
        await res.body?.cancel().catch(() => {});
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(formatGeniApiError(res.status, text));
      }

      return res.json() as Promise<T>;
    }
  }

  private async acquireRateLimitSlot(): Promise<void> {
    if (this.rateLimitMaxRequests <= 0 || this.rateLimitWindowMs <= 0) return;

    let releaseQueue: (() => void) | undefined;
    const nextQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    const prevQueue = this.rateLimitQueue;
    this.rateLimitQueue = prevQueue.then(() => nextQueue);

    await prevQueue;
    try {
      while (true) {
        const now = Date.now();
        this.requestTimestamps = this.requestTimestamps.filter(
          (ts) => now - ts < this.rateLimitWindowMs
        );

        if (this.requestTimestamps.length < this.rateLimitMaxRequests) {
          this.requestTimestamps.push(now);
          return;
        }

        const earliest = this.requestTimestamps[0] ?? now;
        const waitMs = Math.max(
          1,
          this.rateLimitWindowMs - (now - earliest) + 1
        );
        await sleep(waitMs);
      }
    } finally {
      releaseQueue?.();
    }
  }

  // ── Profile endpoints ───────────────────────────────────────────────────────

  /** Get the authenticated user's own profile. */
  async getMyProfile(): Promise<GeniProfile> {
    return this.request<GeniProfile>("GET", "/profile", {
      fields: PROFILE_FIELDS,
    });
  }

  /** Get a profile by ID (e.g. "profile-123456789" or just "123456789"). */
  async getProfile(profileId: string): Promise<GeniProfile> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniProfile>("GET", `/${id}`, {
      fields: PROFILE_FIELDS,
    });
  }

  /** Update fields on a profile you manage. */
  async updateProfile(
    profileId: string,
    updates: GeniProfileUpdatePayload
  ): Promise<GeniProfile> {
    const id = normalizeProfileId(profileId);
    const payload = normalizeProfilePayload(updates);
    assertNoEmptyUpdates(payload);
    return this.request<GeniProfile>(
      "POST",
      `/${id}/update`,
      { fields: PROFILE_FIELDS },
      payload
    );
  }

  /** Create a new profile. */
  async createProfile(
    data: GeniProfileUpdatePayload & { first_name: string }
  ): Promise<GeniProfile> {
    return this.request<GeniProfile>(
      "POST",
      "/profile/add",
      undefined,
      normalizeProfilePayload(data)
    );
  }

  /**
   * Delete a profile you manage. Geni rejects deletion if the profile is
   * claimed by a user or if deleting it would orphan connected relatives.
   */
  async deleteProfile(profileId: string): Promise<GeniDeleteResponse> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniDeleteResponse>("POST", `/${id}/delete`);
  }

  // ── Family & union endpoints ────────────────────────────────────────────────

  /** Get parents, siblings, spouses, and children of a profile. */
  async getImmediateFamily(profileId: string): Promise<GeniImmediateFamily> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniImmediateFamily>(
      "GET",
      `/${id}/immediate-family`,
      { fields: FAMILY_GRAPH_FIELDS }
    );
  }

  /** Get ancestors of a profile up to N generations (default 5, max 20). */
  async getAncestors(
    profileId: string,
    generations?: number
  ): Promise<GeniImmediateFamily> {
    const id = normalizeProfileId(profileId);
    const params: Record<string, string> = { fields: FAMILY_GRAPH_FIELDS };
    if (generations !== undefined) {
      params["generations"] = String(generations);
    }
    return this.request<GeniImmediateFamily>(
      "GET",
      `/${id}/ancestors`,
      params
    );
  }

  /** Get the relationship path between two profiles. */
  async getRelationshipPath(
    fromProfileId: string,
    toProfileId: string
  ): Promise<GeniRelationshipPathResponse> {
    const from = normalizeProfileId(fromProfileId);
    const to = normalizeProfileId(toProfileId);
    return this.request<GeniRelationshipPathResponse>(
      "GET",
      `/${from}/path-to/${to}`
    );
  }

  /** Get a union (couple + children) by union ID. */
  async getUnion(unionId: string): Promise<GeniUnion> {
    const id = normalizeUnionId(unionId);
    return this.request<GeniUnion>("GET", `/${id}`);
  }

  /** Update marriage and/or divorce events on a union. */
  async updateUnion(
    unionId: string,
    updates: GeniUnionUpdatePayload
  ): Promise<GeniUnion> {
    const id = normalizeUnionId(unionId);
    assertNoEmptyUpdates(updates);
    return this.request<GeniUnion>("POST", `/${id}/update`, undefined, updates);
  }

  /** Add a new child to a specific existing union. */
  async addChildToUnion(
    unionId: string,
    newPersonData: GeniProfileUpdatePayload & { first_name: string }
  ): Promise<GeniProfile> {
    const id = normalizeUnionId(unionId);
    return this.request<GeniProfile>(
      "POST",
      `/${id}/add-child`,
      undefined,
      normalizeProfilePayload(newPersonData)
    );
  }

  /** Add a new partner/spouse to a specific existing union. */
  async addPartnerToUnion(
    unionId: string,
    newPersonData: GeniProfileUpdatePayload & { first_name: string }
  ): Promise<GeniProfile> {
    const id = normalizeUnionId(unionId);
    return this.request<GeniProfile>(
      "POST",
      `/${id}/add-partner`,
      undefined,
      normalizeProfilePayload(newPersonData)
    );
  }

  /** Add a relationship to a profile. */
  async addRelation(
    profileId: string,
    relationship: RelationshipType,
    newPersonData: GeniProfileUpdatePayload & { first_name: string }
  ): Promise<GeniProfile> {
    const id = normalizeProfileId(profileId);
    const endpoint = relationshipEndpoint(relationship);
    return this.request<GeniProfile>(
      "POST",
      `/${id}/${endpoint}`,
      undefined,
      normalizeProfilePayload(newPersonData)
    );
  }

  // ── Documents & managed profiles ────────────────────────────────────────────

  /** List documents/sources tagged with a profile. */
  async getProfileDocuments(
    profileId: string,
    options?: { page?: number; perPage?: number }
  ): Promise<GeniDocumentsResponse> {
    const id = normalizeProfileId(profileId);
    const params: Record<string, string> = {};
    if (options?.page !== undefined) params["page"] = String(options.page);
    if (options?.perPage !== undefined) {
      params["per_page"] = String(options.perPage);
    }
    return this.request<GeniDocumentsResponse>(
      "GET",
      `/${id}/documents`,
      params
    );
  }

  /** List profiles managed by the authenticated user. */
  async getManagedProfiles(options?: {
    page?: number;
    perPage?: number;
  }): Promise<GeniProfilesPageResponse> {
    const params: Record<string, string> = { fields: SUMMARY_PROFILE_FIELDS };
    if (options?.page !== undefined) params["page"] = String(options.page);
    if (options?.perPage !== undefined) {
      params["per_page"] = String(options.perPage);
    }
    return this.request<GeniProfilesPageResponse>(
      "GET",
      "/user/managed-profiles",
      params
    );
  }

  // ── Search ──────────────────────────────────────────────────────────────────

  /**
   * Search profiles by name and optional filters.
   * @param name       Name to search for
   * @param options    Additional search filters
   */
  async searchProfiles(
    name: string,
    options?: {
      birthYear?: number;
      deathYear?: number;
      birthLocation?: string;
      page?: number;
    }
  ): Promise<GeniSearchResponse> {
    const params: Record<string, string> = { names: name };
    if (options?.birthYear) params["birth_year"] = String(options.birthYear);
    if (options?.deathYear) params["death_year"] = String(options.deathYear);
    if (options?.birthLocation) params["birth_location"] = options.birthLocation;
    if (options?.page) params["page"] = String(options.page);

    return this.request<GeniSearchResponse>("GET", "/profile/search", params);
  }

  // ── Merge ───────────────────────────────────────────────────────────────────

  /** Get suggested duplicate profiles (merge candidates) for a profile. */
  async getMergeCandidates(
    profileId: string
  ): Promise<GeniMergeCandidatesResponse> {
    const id = normalizeProfileId(profileId);
    return this.request<GeniMergeCandidatesResponse>(
      "GET",
      `/${id}/merge-candidates`
    );
  }

  /**
   * Merge two profiles. The base profile survives; the duplicate is merged in.
   * Requires the 'collaborate' OAuth scope.
   */
  async mergeProfiles(
    baseProfileId: string,
    duplicateProfileId: string
  ): Promise<GeniProfile> {
    const base = normalizeProfileId(baseProfileId);
    const dup = normalizeProfileId(duplicateProfileId);
    return this.request<GeniProfile>("POST", `/${base}/merge/${dup}`);
  }

  // ── User ────────────────────────────────────────────────────────────────────

  /** Get the authenticated user's account information. */
  async getUser(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/user");
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// Geni IDs are alphanumeric (e.g. "123456789", "g123", "G6000000001234567").
// Anything else — slashes, dots, "?", "#", "%" — could rewrite the API path or
// inject query parameters, so reject it.
const ID_BODY_RE = /^[A-Za-z0-9]{1,40}$/;

/**
 * Normalize profile payloads before form-encoding. Geni returns `nicknames` as
 * an array but documents setting it as a comma-delimited string.
 */
function normalizeProfilePayload(
  payload: GeniProfileUpdatePayload
): GeniProfileUpdatePayload {
  if (Array.isArray(payload.nicknames)) {
    return { ...payload, nicknames: payload.nicknames.join(", ") };
  }
  return payload;
}

/** Normalize an entity ID to the "prefix-XXXX" form, rejecting unsafe input. */
export function normalizeId(id: string, prefix: string): string {
  if (typeof id !== "string") throw new Error(`Invalid ${prefix} ID`);
  const fullPrefix = `${prefix}-`;
  const trimmed = id.trim();
  const body = trimmed.startsWith(fullPrefix)
    ? trimmed.slice(fullPrefix.length)
    : trimmed;
  if (!ID_BODY_RE.test(body)) {
    throw new Error(
      `Invalid ${prefix} ID "${trimmed.slice(0, 60)}": expected "${fullPrefix}<digits>" or a Big Tree ID like "G6000000001234567"`
    );
  }
  return `${fullPrefix}${body}`;
}

/** Format an error response from Geni (handles { error: { type, message } }). */
export function formatGeniApiError(status: number, bodyText: string): string {
  let detail: string;
  try {
    const json = JSON.parse(bodyText) as { error?: unknown; message?: unknown };
    const errVal = json.error ?? json.message;
    if (typeof errVal === "string") {
      detail = errVal;
    } else if (errVal && typeof errVal === "object") {
      const obj = errVal as { type?: unknown; message?: unknown };
      if (typeof obj.type === "string" && typeof obj.message === "string") {
        detail = `${obj.type}: ${obj.message}`;
      } else if (typeof obj.message === "string") {
        detail = obj.message;
      } else {
        detail = JSON.stringify(errVal);
      }
    } else {
      detail = bodyText;
    }
  } catch {
    detail = bodyText;
  }
  return `Geni API error ${status}: ${detail.slice(0, 500)}`;
}

/**
 * Normalize various profile ID formats to the "profile-XXXX" form.
 * Accepts: "profile-123", "123", "g123", "profile-G6000000001234567"
 */
function normalizeProfileId(id: string): string {
  return normalizeId(id, "profile");
}

function normalizeUnionId(id: string): string {
  return normalizeId(id, "union");
}

function relationshipEndpoint(rel: RelationshipType): string {
  switch (rel) {
    case "parent":
      return "add-parent";
    case "child":
      return "add-child";
    case "sibling":
      return "add-sibling";
    case "spouse":
      return "add-partner";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(retryAfterHeader: string | null): number | null {
  if (!retryAfterHeader) return null;

  const seconds = Number(retryAfterHeader);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }

  const retryAt = Date.parse(retryAfterHeader);
  if (Number.isNaN(retryAt)) return null;

  return Math.max(0, retryAt - Date.now());
}

function computeBackoffMs(attempt: number): number {
  const base = Math.min(1000, 250 * 2 ** attempt);
  const jitter = Math.floor(Math.random() * 200);
  return base + jitter;
}

/**
 * Encode an object as application/x-www-form-urlencoded, expanding nested
 * objects to bracketed keys (e.g. `birth[date][year]=1900`) and arrays to
 * indexed keys (e.g. `nationalities[0]=French`). Matches Geni's documented
 * form-data conventions (e.g. `names[de][last_name]=Smith`).
 */
function encodeFormBody(body: unknown): string {
  const params = new URLSearchParams();
  appendFormFields(params, "", body);
  return params.toString();
}

/**
 * Reject updates containing empty objects or arrays (e.g. `{ birth: {} }`).
 * Form encoding has no representation for them, so they would be silently
 * dropped and the update reported as successful without changing anything.
 */
function assertNoEmptyUpdates(value: unknown, path = ""): void {
  if (typeof value !== "object" || value === null) return;
  const entries = Object.entries(value).filter(
    ([, v]) => v !== undefined && v !== null
  );
  if (!entries.length) {
    throw new Error(
      path
        ? `Nothing to update: '${path}' is empty. Provide a value or omit it.`
        : "Nothing to update: provide at least one field."
    );
  }
  for (const [k, v] of entries) {
    assertNoEmptyUpdates(v, path ? `${path}.${k}` : k);
  }
}

function appendFormFields(
  params: URLSearchParams,
  prefix: string,
  value: unknown
): void {
  if (value === undefined || value === null) return;

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      appendFormFields(params, `${prefix}[${index}]`, item);
    });
    return;
  }

  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const key = prefix ? `${prefix}[${k}]` : k;
      appendFormFields(params, key, v);
    }
    return;
  }

  if (!prefix) return; // skip primitive at root
  params.append(prefix, String(value));
}
