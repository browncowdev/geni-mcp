// MCP tool definitions and handlers for Geni

import { z } from "zod";
import type { GeniClient } from "./geni-client.js";
import type { OAuthConfig, TokenStore } from "./oauth.js";
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
} from "./oauth.js";
import type {
  GeniEvent,
  GeniLocation,
  GeniDate,
  GeniProfile,
  GeniFamilyNode,
  GeniUnionNode,
  GeniImmediateFamily,
  GeniUnion,
  GeniSearchResult,
  GeniMergeCandidate,
  GeniRelationshipPathResponse,
} from "./types.js";

// ── Zod schemas ──────────────────────────────────────────────────────────────

// Tools that run the manual OAuth flow and write into the token store. They
// only make sense for the single-user stdio server, never over HTTP.
export const LOCAL_OAUTH_TOOL_NAMES = new Set([
  "get_authorization_url",
  "exchange_code",
]);

const shortText = () => z.string().max(200);
const longText = () => z.string().max(20_000);

// Geni IDs are alphanumeric with an optional type prefix. Restricting them
// stops path traversal / query injection into Geni API URLs.
const profileIdSchema = () =>
  z
    .string()
    .trim()
    .regex(
      /^(profile-)?[A-Za-z0-9]{1,40}$/,
      "Expected a Geni profile ID such as 'profile-123456789' or 'G6000000001234567'"
    );

const unionIdSchema = () =>
  z
    .string()
    .trim()
    .regex(
      /^(union-)?[A-Za-z0-9]{1,40}$/,
      "Expected a Geni union ID such as 'union-123456'"
    );

const GeniDateSchema = z
  .object({
    year: z.number().int().min(1).max(9999).optional().describe("4-digit year"),
    month: z.number().int().min(1).max(12).optional().describe("Month (1-12)"),
    day: z.number().int().min(1).max(31).optional().describe("Day of month"),
    circa: z.boolean().optional().describe("True if date is approximate"),
    range: z
      .enum(["before", "after", "between"])
      .optional()
      .describe("Date range qualifier: 'before', 'after', or 'between'"),
    end_year: z
      .number()
      .int()
      .min(1)
      .max(9999)
      .optional()
      .describe("End year (only valid when range is 'between')"),
    end_month: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("End month 1-12 (only valid when range is 'between')"),
    end_day: z
      .number()
      .int()
      .min(1)
      .max(31)
      .optional()
      .describe("End day 1-31 (only valid when range is 'between')"),
    end_circa: z
      .boolean()
      .optional()
      .describe("True if the end date is approximate"),
  })
  .refine(
    (d) => {
      const hasEnd =
        d.end_year !== undefined ||
        d.end_month !== undefined ||
        d.end_day !== undefined ||
        d.end_circa !== undefined;
      return !hasEnd || d.range === "between";
    },
    {
      message:
        "end_year, end_month, end_day, and end_circa require range='between'",
    }
  );

const GeniLocationSchema = z.object({
  place_name: shortText()
    .optional()
    .describe("Specific place name (e.g. hospital, cemetery, parish, or full place string)"),
  city: shortText().optional().describe("City or town"),
  county: shortText().optional().describe("County or district"),
  state: shortText().optional().describe("State or province"),
  country: shortText().optional().describe("Country name"),
  street_address1: shortText().optional().describe("Street address line 1"),
  street_address2: shortText().optional().describe("Street address line 2"),
  street_address3: shortText().optional().describe("Street address line 3"),
});

const GeniEventSchema = z.object({
  date: GeniDateSchema.optional(),
  location: GeniLocationSchema.optional(),
  description: shortText().optional().describe("Optional event description"),
});

const ProfileUpdateSchema = z.object({
  first_name: shortText().optional().describe("First name"),
  middle_name: shortText().optional().describe("Middle name"),
  last_name: shortText().optional().describe("Last (family) name"),
  maiden_name: shortText()
    .optional()
    .describe("Birth surname (for married women)"),
  display_name: shortText().optional().describe("Display name override"),
  suffix: shortText().optional().describe("e.g. Jr., Sr., III"),
  title: shortText().optional().describe("Name title / prefix (e.g. Dr., Rev., Sir)"),
  nicknames: z
    .array(shortText())
    .max(20)
    .optional()
    .describe("Alternate names / nicknames (also known as)"),
  gender: z.enum(["male", "female", "unknown"]).optional().describe("Gender"),
  is_alive: z.boolean().optional().describe("Whether the person is living"),
  public: z.boolean().optional().describe("Whether the profile is public"),
  occupation: shortText().optional().describe("Primary occupation"),
  cause_of_death: shortText().optional().describe("Cause of death"),
  about_me: longText().optional().describe("Biography / research notes / sources"),
  birth: GeniEventSchema.optional().describe("Birth date and place"),
  baptism: GeniEventSchema.optional().describe("Baptism / christening date and place"),
  death: GeniEventSchema.optional().describe("Death date and place"),
  burial: GeniEventSchema.optional().describe("Burial date and place"),
  nationalities: z
    .array(shortText())
    .max(20)
    .optional()
    .describe("List of nationalities"),
});

const NewPersonSchema = ProfileUpdateSchema.extend({
  first_name: shortText().min(1).describe("First name (required)"),
});

// ── Tool result helpers ───────────────────────────────────────────────────────

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function formatDatePart(
  year?: number,
  month?: number,
  day?: number,
  circa?: boolean
): string {
  const parts: string[] = [];
  if (day) parts.push(String(day));
  if (month) parts.push(String(month));
  if (year) parts.push(String(year));
  if (!parts.length) return "unknown";
  const date = parts.join("/");
  return circa ? `c. ${date}` : date;
}

export function formatDate(d?: GeniDate): string {
  if (!d) return "unknown";
  const start = formatDatePart(d.year, d.month, d.day, d.circa);
  if (start === "unknown") return "unknown";
  if (d.range === "before") return `before ${start}`;
  if (d.range === "after") return `after ${start}`;
  if (d.range === "between") {
    const end = formatDatePart(d.end_year, d.end_month, d.end_day, d.end_circa);
    return end !== "unknown" ? `between ${start} and ${end}` : `between ${start}`;
  }
  return start;
}

function formatLocation(l?: GeniLocation): string {
  if (!l) return "unknown";
  return (
    [
      l.place_name,
      l.street_address1,
      l.street_address2,
      l.street_address3,
      l.city,
      l.county,
      l.state,
      l.country,
    ]
      .filter(Boolean)
      .join(", ") || "unknown"
  );
}

function formatEvent(e?: GeniEvent, label?: string): string {
  if (!e) return "";
  const date = formatDate(e.date);
  const loc = formatLocation(e.location);
  let base = "";
  if (date !== "unknown" && loc !== "unknown") {
    base = `${date} in ${loc}`;
  } else if (date !== "unknown") {
    base = date;
  } else if (loc !== "unknown") {
    base = loc;
  }
  if (e.description) {
    base = base ? `${base} (${e.description})` : e.description;
  }
  return label && base ? `${label}: ${base}` : base;
}

// ── Tool definitions ─────────────────────────────────────────────────────────

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (
    input: unknown,
    ctx: ToolContext
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
  }>;
}

export interface ToolContext {
  client: GeniClient;
  tokenStore: TokenStore;
  oauthConfig: OAuthConfig | null;
}

export const tools: ToolDefinition[] = [
  // ── OAuth ──────────────────────────────────────────────────────────────────

  {
    name: "get_authorization_url",
    description:
      "Get the Geni OAuth authorization URL. The user must visit this URL in a browser to grant access. " +
      "After granting access, Geni redirects to the callback URL with a 'code' parameter. " +
      "Pass that code to 'exchange_code' to complete authentication.",
    inputSchema: z.object({}),
    async handler(_input, { oauthConfig }) {
      if (!oauthConfig) return { content: [{ type: "text" as const, text: "OAuth is managed externally — no client credentials configured on this server." }], isError: true };
      const url = buildAuthorizationUrl(oauthConfig);
      return ok(
        `Visit this URL to authorize access to your Geni account:\n\n${url}\n\n` +
          `After authorizing, you will be redirected to:\n  ${oauthConfig.redirectUri}?code=XXXX\n\n` +
          `Copy the 'code' value from the URL and pass it to the 'exchange_code' tool.`
      );
    },
  },

  {
    name: "exchange_code",
    description:
      "Exchange an OAuth authorization code for access tokens. " +
      "Run this after visiting the URL from 'get_authorization_url' and copying the code parameter.",
    inputSchema: z.object({
      code: z
        .string()
        .min(1)
        .max(512)
        .describe("The authorization code from the Geni callback URL"),
    }),
    async handler(input, { tokenStore, oauthConfig }) {
      if (!oauthConfig) return { content: [{ type: "text" as const, text: "OAuth is managed externally — no client credentials configured on this server." }], isError: true };
      const { code } = input as { code: string };
      const tokens = await exchangeCodeForTokens(oauthConfig, code);
      tokenStore.setTokens(
        tokens.access_token,
        tokens.refresh_token,
        tokens.expires_in
      );
      return ok(
        `✅ Authentication successful!\n\n` +
          `Access token obtained. ` +
          (tokens.refresh_token
            ? "A refresh token was also obtained — the session will auto-renew."
            : "No refresh token received. Re-authenticate when the token expires.") +
          (tokens.expires_in
            ? `\nToken expires in ${tokens.expires_in} seconds.`
            : "") +
          `\n\nTokens are saved to the token file (GENI_TOKEN_FILE, default ~/.geni-mcp/tokens.json), ` +
          `so this authorization survives restarts.`
      );
    },
  },

  // ── Profile read ───────────────────────────────────────────────────────────

  {
    name: "get_my_profile",
    description: "Get the profile of the currently authenticated Geni user.",
    inputSchema: z.object({}),
    async handler(_input, { client }) {
      const profile = await client.getMyProfile();
      return ok(formatProfile(profile));
    },
  },

  {
    name: "get_profile",
    description:
      "Get a Geni profile by ID. Accepts formats: 'profile-123456789', '123456789', " +
      "or the Big Tree format 'G6000000012345678'.",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID"),
    }),
    async handler(input, { client }) {
      const { profile_id } = input as { profile_id: string };
      const profile = await client.getProfile(profile_id);
      return ok(formatProfile(profile));
    },
  },

  // ── Profile write ──────────────────────────────────────────────────────────

  {
    name: "update_profile",
    description:
      "Update fields on a Geni profile. You can only update profiles you manage. " +
      "Provide only the fields you want to change — unspecified fields are left untouched.",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID to update"),
      updates: ProfileUpdateSchema.refine(
        (u) => Object.keys(u).length > 0,
        { message: "Provide at least one field to update" }
      ).describe("Fields to update"),
    }),
    async handler(input, { client }) {
      const { profile_id, updates } = input as {
        profile_id: string;
        updates: z.infer<typeof ProfileUpdateSchema>;
      };
      const profile = await client.updateProfile(profile_id, updates);
      return ok(`✅ Profile updated successfully.\n\n${formatProfile(profile)}`);
    },
  },

  {
    name: "create_profile",
    description:
      "Create a new standalone Geni profile. First name is required. " +
      "Prefer add_relation or add_to_union when attaching a new person to your existing tree.",
    inputSchema: NewPersonSchema,
    async handler(input, { client }) {
      const data = input as z.infer<typeof NewPersonSchema>;
      const profile = await client.createProfile(data);
      return ok(`✅ Profile created.\n\n${formatProfile(profile)}`);
    },
  },

  {
    name: "delete_profile",
    description:
      "Permanently delete a Geni profile you manage. " +
      "⚠️ Cannot be undone — verify the profile with get_profile and get_immediate_family first. " +
      "Geni rejects deletion if the profile is claimed by a user or if deleting it would disconnect/orphan other relatives (remove dependent leaf profiles first).",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID to delete"),
    }),
    async handler(input, { client }) {
      const { profile_id } = input as { profile_id: string };
      const res = await client.deleteProfile(profile_id);
      return ok(
        `✅ Profile ${profile_id} deleted (result: ${res.result ?? "ok"}).`
      );
    },
  },

  {
    name: "list_managed_profiles",
    description:
      "List profiles managed by the authenticated user (paginated, up to 50 per page). " +
      "Useful for auditing or systematically updating people in your tree.",
    inputSchema: z.object({
      page: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Page number (default 1)"),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Results per page (1-50, default 50)"),
    }),
    async handler(input, { client }) {
      const { page, per_page } = input as {
        page?: number;
        per_page?: number;
      };
      const resp = await client.getManagedProfiles({
        page,
        perPage: per_page,
      });
      if (!resp.results?.length) {
        return ok("No managed profiles found on this page.");
      }
      const lines = [
        `Managed profiles (page ${resp.page ?? page ?? 1}, ${resp.results.length} shown${resp.next_page ? ", more pages available" : ""}):`,
        "",
      ];
      for (const p of resp.results) {
        lines.push(formatSearchHit(p));
      }
      return ok(lines.join("\n"));
    },
  },

  // ── Family & unions ────────────────────────────────────────────────────────

  {
    name: "get_immediate_family",
    description:
      "Get the immediate family of a profile (parents, spouses/ex-spouses, siblings, half-siblings, children) along with their union IDs.",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID"),
    }),
    async handler(input, { client }) {
      const { profile_id } = input as { profile_id: string };
      const family = await client.getImmediateFamily(profile_id);
      return ok(formatImmediateFamily(family));
    },
  },

  {
    name: "get_ancestors",
    description:
      "Get multi-generation ancestors of a profile (parents, grandparents, great-grandparents, etc.) in one call.",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID"),
      generations: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Number of generations to retrieve (default 5, max 20)"),
    }),
    async handler(input, { client }) {
      const { profile_id, generations } = input as {
        profile_id: string;
        generations?: number;
      };
      const graph = await client.getAncestors(profile_id, generations);
      return ok(formatAncestors(graph));
    },
  },

  {
    name: "get_relationship_path",
    description:
      "Find the relationship path between two profiles. " +
      "Geni may return an in-progress state while searching large trees.",
    inputSchema: z.object({
      source_profile_id: profileIdSchema().describe(
        "Starting profile ID (e.g. 'profile-123456' or '123456')"
      ),
      target_profile_id: profileIdSchema().describe(
        "Target profile ID (e.g. 'profile-987654' or '987654')"
      ),
    }),
    async handler(input, { client }) {
      const { source_profile_id, target_profile_id } = input as {
        source_profile_id: string;
        target_profile_id: string;
      };
      const result = await client.getRelationshipPath(
        source_profile_id,
        target_profile_id
      );
      return ok(
        formatRelationshipPath(result, source_profile_id, target_profile_id)
      );
    },
  },

  {
    name: "get_union",
    description:
      "Get a Geni union (family unit: couple + their children, marriage/divorce dates) by union ID.",
    inputSchema: z.object({
      union_id: unionIdSchema().describe("Geni union ID (e.g. 'union-123456')"),
    }),
    async handler(input, { client }) {
      const { union_id } = input as { union_id: string };
      const union = await client.getUnion(union_id);
      return ok(formatUnion(union));
    },
  },

  {
    name: "update_union",
    description:
      "Update marriage and/or divorce date and place on a Geni union. " +
      "Get the union ID from get_immediate_family or get_profile.",
    inputSchema: z
      .object({
        union_id: unionIdSchema().describe(
          "Geni union ID (e.g. 'union-123456')"
        ),
        marriage: GeniEventSchema.optional().describe(
          "Marriage date and location"
        ),
        divorce: GeniEventSchema.optional().describe(
          "Divorce date and location"
        ),
      })
      .refine((v) => v.marriage !== undefined || v.divorce !== undefined, {
        message: "Provide at least one of 'marriage' or 'divorce'",
      }),
    async handler(input, { client }) {
      const { union_id, marriage, divorce } = input as {
        union_id: string;
        marriage?: z.infer<typeof GeniEventSchema>;
        divorce?: z.infer<typeof GeniEventSchema>;
      };
      const updated = await client.updateUnion(union_id, {
        ...(marriage !== undefined && { marriage }),
        ...(divorce !== undefined && { divorce }),
      });
      return ok(`✅ Union updated.\n\n${formatUnion(updated)}`);
    },
  },

  {
    name: "add_to_union",
    description:
      "Add a new child or partner directly to an existing Geni union (e.g. 'union-123456'). " +
      "Use this instead of add_relation when adding a child to a specific couple (especially if a parent has multiple marriages/unions) or adding the second parent to an existing single-parent union.",
    inputSchema: z.object({
      union_id: unionIdSchema().describe("Existing Geni union ID (e.g. 'union-123456')"),
      role: z
        .enum(["child", "partner"])
        .describe("Whether to add the new person as a 'child' or 'partner' in this union"),
      new_person: NewPersonSchema.describe("Profile data for the new person"),
      relationship_modifier: z
        .enum(["adopt", "foster"])
        .optional()
        .describe("Optional modifier when role is 'child' ('adopt' or 'foster')"),
    }),
    async handler(input, { client }) {
      const { union_id, role, new_person, relationship_modifier } = input as {
        union_id: string;
        role: "child" | "partner";
        new_person: z.infer<typeof NewPersonSchema>;
        relationship_modifier?: "adopt" | "foster";
      };
      const payload = {
        ...new_person,
        ...(role === "child" && relationship_modifier
          ? { relationship_modifier }
          : {}),
      };
      const created =
        role === "child"
          ? await client.addChildToUnion(union_id, payload)
          : await client.addPartnerToUnion(union_id, payload);
      return ok(
        `✅ Added ${role} to ${union_id}.\n\n${formatProfile(created)}`
      );
    },
  },

  {
    name: "add_relation",
    description:
      "Add a new family member (parent, child, sibling, or spouse) to an existing profile. " +
      "Creates the new profile and links it in one step. " +
      "Note: If adding a child to a couple that already has a union (or a parent with multiple spouses), prefer add_to_union with the union_id so the child links to both parents cleanly. " +
      "For a half-sibling, add a child to the shared parent's other union with add_to_union (or add_relation 'child' on the shared parent).",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe(
        "The existing profile to add the relation to"
      ),
      relationship: z
        .enum(["parent", "child", "sibling", "spouse"])
        .describe("The relationship of the new person to the existing profile"),
      new_person: NewPersonSchema.describe("Data for the new family member"),
      relationship_modifier: z
        .enum(["adopt", "foster"])
        .optional()
        .describe("Optional modifier when adding a child or sibling ('adopt' or 'foster')"),
      marriage: GeniEventSchema.optional().describe(
        "Optional marriage date and place when relationship is 'spouse'"
      ),
      divorce: GeniEventSchema.optional().describe(
        "Optional divorce date and place when relationship is 'spouse'"
      ),
    }),
    async handler(input, { client }) {
      const {
        profile_id,
        relationship,
        new_person,
        relationship_modifier,
        marriage,
        divorce,
      } = input as {
        profile_id: string;
        relationship: "parent" | "child" | "sibling" | "spouse";
        new_person: z.infer<typeof NewPersonSchema>;
        relationship_modifier?: "adopt" | "foster";
        marriage?: z.infer<typeof GeniEventSchema>;
        divorce?: z.infer<typeof GeniEventSchema>;
      };
      const created = await client.addRelation(profile_id, relationship, {
        ...new_person,
        ...(relationship_modifier && { relationship_modifier }),
        ...(marriage && { marriage }),
        ...(divorce && { divorce }),
      });
      return ok(
        `✅ Added ${relationship} to profile ${profile_id}.\n\n${formatProfile(created)}`
      );
    },
  },

  // ── Documents / sources ────────────────────────────────────────────────────

  {
    name: "get_profile_documents",
    description:
      "List documents and source records (certificates, census scans, notes) tagged with a Geni profile.",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID"),
      page: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Page number (default 1)"),
      per_page: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Results per page (1-50, default 50)"),
    }),
    async handler(input, { client }) {
      const { profile_id, page, per_page } = input as {
        profile_id: string;
        page?: number;
        per_page?: number;
      };
      const resp = await client.getProfileDocuments(profile_id, {
        page,
        perPage: per_page,
      });
      if (!resp.results?.length) {
        return ok(`No documents found for ${profile_id}.`);
      }
      const total = resp.total_count ?? resp.results.length;
      const lines = [
        `Documents for ${profile_id} (${resp.results.length} of ${total}, page ${resp.page ?? page ?? 1}):`,
        "",
      ];
      for (const doc of resp.results) {
        lines.push(`• **${doc.title ?? "Untitled"}** [${doc.id}]`);
        if (doc.content_type) lines.push(`  Type: ${doc.content_type}`);
        if (doc.description) lines.push(`  Description: ${doc.description}`);
        if (doc.source_url) lines.push(`  Source URL: ${doc.source_url}`);
        else if (doc.url) lines.push(`  URL: ${doc.url}`);
      }
      return ok(lines.join("\n"));
    },
  },

  // ── Search ─────────────────────────────────────────────────────────────────

  {
    name: "search_profiles",
    description:
      "Search Geni profiles by name with optional birth/death year and location filters.",
    inputSchema: z.object({
      name: z
        .string()
        .min(1)
        .max(200)
        .describe("Name to search for (first, last, or full name)"),
      birth_year: z
        .number()
        .int()
        .min(1)
        .max(9999)
        .optional()
        .describe("Filter by birth year"),
      death_year: z
        .number()
        .int()
        .min(1)
        .max(9999)
        .optional()
        .describe("Filter by death year"),
      birth_location: z
        .string()
        .max(200)
        .optional()
        .describe("Filter by birth location (city or country)"),
      page: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe("Page number for pagination"),
    }),
    async handler(input, { client }) {
      const { name, birth_year, death_year, birth_location, page } =
        input as {
          name: string;
          birth_year?: number;
          death_year?: number;
          birth_location?: string;
          page?: number;
        };

      const results = await client.searchProfiles(name, {
        birthYear: birth_year,
        deathYear: death_year,
        birthLocation: birth_location,
        page,
      });

      if (!results.results?.length) {
        return ok(`No profiles found matching "${name}".`);
      }

      const lines = [
        `Found ${results.total ?? results.results.length} result(s) for "${name}":`,
        "",
      ];

      for (const r of results.results) {
        lines.push(formatSearchHit(r));
      }

      return ok(lines.join("\n"));
    },
  },

  // ── Merge ───────────────────────────────────────────────────────────────────

  {
    name: "get_merge_candidates",
    description:
      "Get a list of potential duplicate profiles (merge candidates) for a given profile. " +
      "Review these before using merge_profiles.",
    inputSchema: z.object({
      profile_id: profileIdSchema().describe("Geni profile ID to find duplicates for"),
    }),
    async handler(input, { client }) {
      const { profile_id } = input as { profile_id: string };
      const resp = await client.getMergeCandidates(profile_id);

      if (!resp.candidates?.length) {
        return ok(`No merge candidates found for profile ${profile_id}.`);
      }

      const lines = [
        `Merge candidates for ${profile_id} (${resp.candidates.length} found):`,
        "",
      ];

      for (const c of resp.candidates) {
        lines.push(formatSearchHit(c, c.score !== undefined ? `[score: ${c.score}]` : undefined));
      }

      return ok(lines.join("\n"));
    },
  },

  {
    name: "merge_profiles",
    description:
      "Merge two Geni profiles. The base profile survives and absorbs data from the duplicate. " +
      "⚠️ This action cannot be easily undone — verify both profiles first with get_profile. " +
      "Requires the 'collaborate' OAuth scope.",
    inputSchema: z.object({
      base_profile_id: profileIdSchema().describe(
        "The profile to keep (base/surviving profile)"
      ),
      duplicate_profile_id: profileIdSchema().describe(
        "The profile to merge into the base (will be removed)"
      ),
    }),
    async handler(input, { client }) {
      const { base_profile_id, duplicate_profile_id } = input as {
        base_profile_id: string;
        duplicate_profile_id: string;
      };
      const merged = await client.mergeProfiles(
        base_profile_id,
        duplicate_profile_id
      );
      return ok(
        `✅ Profiles merged. Duplicate (${duplicate_profile_id}) merged into base (${base_profile_id}).\n\n` +
          formatProfile(merged)
      );
    },
  },
];

// ── Formatting helpers ───────────────────────────────────────────────────────

export function formatProfile(p: GeniProfile): string {
  const lines: string[] = [];

  const displayName =
    p.display_name ??
    p.name ??
    ([p.title, p.first_name, p.middle_name, p.last_name, p.suffix]
      .filter(Boolean)
      .join(" ") ||
      "Unknown");
  lines.push(`**${displayName}**`);
  lines.push(`ID: ${p.id}`);
  if (p.guid) lines.push(`GUID: ${p.guid}`);

  if (p.title) lines.push(`Title: ${p.title}`);
  if (p.gender) lines.push(`Gender: ${p.gender}`);
  if (p.maiden_name) lines.push(`Maiden name: ${p.maiden_name}`);
  if (p.suffix) lines.push(`Suffix: ${p.suffix}`);
  if (Array.isArray(p.nicknames) && p.nicknames.length) {
    lines.push(`Nicknames: ${p.nicknames.join(", ")}`);
  } else if (typeof p.nicknames === "string" && p.nicknames) {
    lines.push(`Nicknames: ${p.nicknames}`);
  }
  if (p.is_alive !== undefined) lines.push(`Living: ${p.is_alive ? "yes" : "no"}`);
  if (p.public !== undefined) lines.push(`Public: ${p.public ? "yes" : "no"}`);
  if (p.occupation) lines.push(`Occupation: ${p.occupation}`);
  if (Array.isArray(p.nationalities) && p.nationalities.length) {
    lines.push(`Nationalities: ${p.nationalities.join(", ")}`);
  }

  const birth = formatEvent(p.birth);
  if (birth) lines.push(`Born: ${birth}`);

  const baptism = formatEvent(p.baptism);
  if (baptism) lines.push(`Baptized: ${baptism}`);

  const death = formatEvent(p.death);
  if (death) lines.push(`Died: ${death}`);
  if (p.cause_of_death) lines.push(`Cause of death: ${p.cause_of_death}`);

  const burial = formatEvent(p.burial);
  if (burial) lines.push(`Buried: ${burial}`);

  const residence = formatLocation(p.current_residence);
  if (residence !== "unknown") lines.push(`Residence: ${residence}`);

  if (Array.isArray(p.unions) && p.unions.length) {
    lines.push(`Family units: ${p.unions.join(", ")}`);
  }
  if (p.big_tree) lines.push(`Big Tree: yes`);
  if (p.master_profile) lines.push(`Master Profile: yes`);
  if (p.claimed) lines.push(`Claimed: yes`);
  if (p.locked) lines.push(`Locked (curator): yes`);
  if (p.merge_pending) lines.push(`Merge pending: yes`);
  if (p.merged_into) lines.push(`Merged into: ${p.merged_into}`);
  if (Array.isArray(p.managers) && p.managers.length) {
    lines.push(`Managers: ${p.managers.join(", ")}`);
  } else if (p.manager) {
    lines.push(`Manager: ${p.manager.name} [${p.manager.id}]`);
  }
  if (p.profile_url) lines.push(`Profile URL: ${p.profile_url}`);
  else if (p.url) lines.push(`URL: ${p.url}`);
  if (p.created_at) lines.push(`Created: ${p.created_at}`);
  if (p.updated_at) lines.push(`Updated: ${p.updated_at}`);

  if (p.about_me) {
    lines.push("");
    lines.push(`Bio:\n${p.about_me}`);
  }

  return lines.join("\n");
}

function formatUnion(union: GeniUnion): string {
  const lines = [
    `Union: ${union.id}`,
    `Status: ${union.status ?? "unknown"}`,
  ];
  if (union.partners?.length)
    lines.push(`Partners: ${union.partners.join(", ")}`);
  if (union.children?.length)
    lines.push(`Children: ${union.children.join(", ")}`);
  if (union.adopted_children?.length)
    lines.push(`Adopted children: ${union.adopted_children.join(", ")}`);
  if (union.foster_children?.length)
    lines.push(`Foster children: ${union.foster_children.join(", ")}`);
  if (union.marriage) lines.push(formatEvent(union.marriage, "Marriage"));
  if (union.divorce) lines.push(formatEvent(union.divorce, "Divorce"));
  return lines.filter(Boolean).join("\n");
}

function isUnionNode(
  id: string,
  node: GeniFamilyNode | GeniUnionNode
): node is GeniUnionNode {
  return (
    id.startsWith("union-") ||
    ("edges" in node && typeof node.edges === "object" && node.edges !== null)
  );
}

/**
 * Derive immediate-family groupings from Geni's `/immediate-family` graph.
 *
 * Geni returns `{ focus, nodes }` where `nodes` contains both `profile-*` and
 * `union-*` entries. Relationships live in each union's `edges` map as
 * `"partner"` or `"child"` relative to that union:
 *   - Union where focus is `child`   -> partners are parents, other children are siblings
 *   - Union where focus is `partner` -> other partners are spouses/partners, children are children
 *   - Other union sharing a parent   -> its children (not full siblings) are half-siblings
 */
export function formatImmediateFamily(family: GeniImmediateFamily): string {
  const focusId = family.focus?.id;
  if (!focusId) {
    return "No immediate family data returned by Geni.";
  }
  const lines: string[] = [
    `Immediate family of: ${family.focus.display_name ?? family.focus.name ?? focusId}`,
    "",
  ];

  const profileNodes = new Map<string, GeniFamilyNode>();
  const unionNodes: Array<[string, GeniUnionNode]> = [];

  for (const [id, node] of Object.entries(family.nodes ?? {})) {
    if (isUnionNode(id, node)) {
      unionNodes.push([id, node]);
    } else {
      profileNodes.set(id, node);
    }
  }

  const groups: Record<string, string[]> = {
    parent: [],
    spouse: [],
    ex_spouse: [],
    partner: [],
    ex_partner: [],
    sibling: [],
    half_sibling: [],
    child: [],
  };
  const seenInGroup = new Map<string, Set<string>>();
  const classifiedIds = new Set<string>([focusId]);

  const addMember = (group: string, memberId: string, modifier?: string) => {
    if (memberId === focusId) return;
    let seen = seenInGroup.get(group);
    if (!seen) {
      seen = new Set<string>();
      seenInGroup.set(group, seen);
    }
    if (seen.has(memberId)) return;
    seen.add(memberId);
    classifiedIds.add(memberId);

    const node = profileNodes.get(memberId) ?? { id: memberId };
    const base = formatFamilyNode(node);
    const suffix = modifier ? ` [${modifier}]` : "";
    if (!groups[group]) groups[group] = [];
    groups[group].push(`${base}${suffix}`);
  };

  const parentIds = new Set<string>();
  const fullSiblingIds = new Set<string>();
  const otherUnions: GeniUnionNode[] = [];
  const unionSummaries: string[] = [];

  for (const [unionId, union] of unionNodes) {
    const edges = union.edges ?? {};
    const focusEdge = edges[focusId];

    if (focusEdge?.rel === "child") {
      unionSummaries.push(`Parents union: ${unionId}`);
      for (const [memberId, edge] of Object.entries(edges)) {
        if (memberId === focusId) continue;
        if (edge.rel === "partner") {
          parentIds.add(memberId);
          addMember("parent", memberId, focusEdge.rel_modifier);
        } else if (edge.rel === "child") {
          fullSiblingIds.add(memberId);
          addMember("sibling", memberId, edge.rel_modifier);
        }
      }
    } else if (focusEdge?.rel === "partner") {
      const partnerGroup = partnerGroupForStatus(union.status);
      const partnerNames: string[] = [];
      for (const [memberId, edge] of Object.entries(edges)) {
        if (memberId === focusId) continue;
        if (edge.rel === "partner") {
          addMember(partnerGroup, memberId);
          const pNode = profileNodes.get(memberId);
          partnerNames.push(
            pNode?.display_name ?? pNode?.name ?? memberId
          );
        } else if (edge.rel === "child") {
          addMember("child", memberId, edge.rel_modifier);
        }
      }
      const statusSuffix = union.status ? ` (${union.status})` : "";
      const withPart = partnerNames.length
        ? ` with ${partnerNames.join(" & ")}`
        : "";
      unionSummaries.push(`Partner union${withPart}${statusSuffix}: ${unionId}`);
    } else {
      otherUnions.push(union);
    }
  }

  // Half-siblings: children of another union that includes at least one of focus's parents.
  if (parentIds.size > 0) {
    for (const union of otherUnions) {
      const edges = union.edges ?? {};
      const sharesParent = Object.entries(edges).some(
        ([memberId, edge]) => edge.rel === "partner" && parentIds.has(memberId)
      );
      if (!sharesParent) continue;
      for (const [memberId, edge] of Object.entries(edges)) {
        if (
          edge.rel === "child" &&
          memberId !== focusId &&
          !fullSiblingIds.has(memberId)
        ) {
          addMember("half_sibling", memberId, edge.rel_modifier);
        }
      }
    }
  }

  // Fallback for any profile nodes not linked via union edges (e.g. legacy/direct payloads).
  for (const [id, node] of profileNodes) {
    if (classifiedIds.has(id)) continue;
    const rel = node.relationship ?? family.edges?.[id]?.rel ?? "other";
    addMember(rel, id);
  }

  const sectionLabels: Array<[string, string, string]> = [
    ["parent", "Parent", "Parents"],
    ["spouse", "Spouse", "Spouses"],
    ["partner", "Partner", "Partners"],
    ["ex_spouse", "Ex-spouse", "Ex-spouses"],
    ["ex_partner", "Ex-partner", "Ex-partners"],
    ["sibling", "Sibling", "Siblings"],
    ["half_sibling", "Half-sibling", "Half-siblings"],
    ["child", "Child", "Children"],
    ["other", "Other relative", "Other relatives"],
  ];

  const knownKeys = new Set(sectionLabels.map(([key]) => key));
  let hasAny = false;

  for (const [rel, singular, plural] of sectionLabels) {
    const entries = groups[rel];
    if (entries?.length) {
      hasAny = true;
      lines.push(`**${entries.length === 1 ? singular : plural}:**`);
      for (const entry of entries) lines.push(`  • ${entry}`);
      lines.push("");
    }
  }

  for (const [rel, entries] of Object.entries(groups)) {
    if (!knownKeys.has(rel) && entries.length) {
      hasAny = true;
      lines.push(`**${rel}:**`);
      for (const entry of entries) lines.push(`  • ${entry}`);
      lines.push("");
    }
  }

  if (unionSummaries.length > 0) {
    lines.push("**Unions:**");
    for (const summary of unionSummaries) lines.push(`  • ${summary}`);
    lines.push("");
  }

  if (!hasAny) {
    lines.push("No immediate family members found.");
  }

  return lines.join("\n").trimEnd();
}

/**
 * Format Geni's `/ancestors` `{ focus, nodes }` graph grouped by generation.
 */
export function formatAncestors(graph: GeniImmediateFamily): string {
  const focusId = graph.focus?.id;
  if (!focusId) {
    return "No ancestor data returned by Geni.";
  }
  const lines: string[] = [
    `Ancestors of: ${graph.focus.display_name ?? graph.focus.name ?? focusId} [${focusId}]`,
    "",
  ];

  const profileNodes = new Map<string, GeniFamilyNode>();
  const parentsByChild = new Map<string, string[]>();

  for (const [id, node] of Object.entries(graph.nodes ?? {})) {
    if (isUnionNode(id, node)) {
      const edges = node.edges ?? {};
      const partners: string[] = [];
      const children: string[] = [];
      for (const [memberId, edge] of Object.entries(edges)) {
        if (edge.rel === "partner") partners.push(memberId);
        else if (edge.rel === "child") children.push(memberId);
      }
      for (const childId of children) {
        const list = parentsByChild.get(childId) ?? [];
        for (const partnerId of partners) {
          if (!list.includes(partnerId)) list.push(partnerId);
        }
        parentsByChild.set(childId, list);
      }
    } else {
      profileNodes.set(id, node);
    }
  }

  const visited = new Set<string>([focusId]);
  let currentLevel = [focusId];
  let generation = 0;

  while (currentLevel.length > 0) {
    const nextLevel: string[] = [];
    for (const childId of currentLevel) {
      for (const parentId of parentsByChild.get(childId) ?? []) {
        if (!visited.has(parentId)) {
          visited.add(parentId);
          nextLevel.push(parentId);
        }
      }
    }
    if (nextLevel.length === 0) break;
    generation++;
    lines.push(`**Generation ${generation} (${generationLabel(generation)}):**`);
    for (const ancestorId of nextLevel) {
      const node = profileNodes.get(ancestorId) ?? { id: ancestorId };
      lines.push(`  • ${formatFamilyNode(node)}`);
    }
    lines.push("");
    currentLevel = nextLevel;
  }

  // If the response contained profile nodes without union edges, list them so nothing is lost.
  const unreached: string[] = [];
  for (const [id, node] of profileNodes) {
    if (!visited.has(id)) {
      unreached.push(formatFamilyNode(node));
    }
  }
  if (unreached.length > 0) {
    lines.push("**Additional ancestors:**");
    for (const entry of unreached) lines.push(`  • ${entry}`);
    lines.push("");
  }

  if (generation === 0 && unreached.length === 0) {
    lines.push("No ancestors found.");
  }

  return lines.join("\n").trimEnd();
}

function generationLabel(gen: number): string {
  if (gen === 1) return "Parents";
  if (gen === 2) return "Grandparents";
  if (gen === 3) return "Great-grandparents";
  return `${gen - 2}x Great-grandparents`;
}

function partnerGroupForStatus(status?: string): string {
  switch (status?.toLowerCase()) {
    case "ex_spouse":
      return "ex_spouse";
    case "ex_partner":
      return "ex_partner";
    case "partner":
    case "fiance":
      return "partner";
    default:
      return "spouse";
  }
}

function formatFamilyNode(node: GeniFamilyNode): string {
  const name = node.display_name ?? node.name ?? ([node.first_name, node.last_name].filter(Boolean).join(" ") || "Unknown");
  const born = formatDate(node.birth?.date);
  const died = formatDate(node.death?.date);
  const life =
    born !== "unknown" || died !== "unknown"
      ? ` (${[born !== "unknown" ? `b. ${born}` : "", died !== "unknown" ? `d. ${died}` : ""].filter(Boolean).join(", ")})`
      : "";
  return `${name}${life} [${node.id}]`;
}

function formatRelationshipPath(
  result: GeniRelationshipPathResponse,
  sourceProfileId: string,
  targetProfileId: string
): string {
  const status =
    typeof result.status === "string" ? result.status.toLowerCase() : undefined;
  const message = typeof result.message === "string" ? result.message : undefined;

  if (status === "pending" || status === "running" || /running/i.test(message ?? "")) {
    return (
      `Relationship path search is still running between ${sourceProfileId} and ${targetProfileId}.\n` +
      `Please try again in a few seconds.`
    );
  }

  if (status === "overloaded") {
    return (
      `Relationship path search is temporarily overloaded for ${sourceProfileId} -> ${targetProfileId}.\n` +
      `Please try again shortly.`
    );
  }

  if (status === "not found") {
    return `No relationship path found between ${sourceProfileId} and ${targetProfileId}.`;
  }

  const nodes = result.nodes ?? {};

  if (Array.isArray(result.relations) && result.relations.length > 0) {
    const lines = [
      `Relationship path (${result.relations.length - 1} hop${result.relations.length - 1 === 1 ? "" : "s"}):`,
    ];

    for (const [idx, step] of result.relations.entries()) {
      const inferredId =
        step.url?.match(/\/api\/(profile-[^/?#]+)/)?.[1] ??
        step.url?.match(/\/(profile-[^/?#]+)/)?.[1];
      const label = step.name ?? inferredId ?? `Step ${idx + 1}`;
      const rel = idx > 0 && step.relation ? ` (${step.relation})` : "";
      const idPart = inferredId ? ` [${inferredId}]` : "";
      lines.push(`${idx + 1}. ${label}${idPart}${rel}`);
    }

    if (result.relationship) {
      lines.push("");
      lines.push(`Relationship: ${result.relationship}`);
    }

    return lines.join("\n");
  }

  if (Array.isArray(result.path) && result.path.length > 0) {
    const steps = result.path.map((id) => {
      const node = nodes[id];
      const name =
        node?.display_name ??
        node?.name ??
        [node?.first_name, node?.last_name].filter(Boolean).join(" ") ??
        id;
      return `${name} [${id}]`;
    });

    return [
      `Relationship path (${steps.length - 1} hop${steps.length - 1 === 1 ? "" : "s"}):`,
      ...steps.map((step, i) => `${i + 1}. ${step}`),
    ].join("\n");
  }

  if (Array.isArray(result.relationships) && result.relationships.length > 0) {
    const lines = [
      `Relationship path (${result.relationships.length} step${result.relationships.length === 1 ? "" : "s"}):`,
    ];
    for (const [idx, step] of result.relationships.entries()) {
      const stepId =
        (step as unknown as { id?: string }).id ??
        step.url?.match(/\/api\/(profile-[^/?#]+)/)?.[1] ??
        step.url?.match(/\/(profile-[^/?#]+)/)?.[1] ??
        "unknown";
      const node = nodes[stepId];
      const name =
        step.name ??
        node?.display_name ??
        node?.name ??
        [node?.first_name, node?.last_name].filter(Boolean).join(" ") ??
        stepId;
      lines.push(
        `${idx + 1}. ${name} [${stepId}]${step.relation ? ` (${step.relation})` : ""}`
      );
    }
    return lines.join("\n");
  }

  if (result.relationship) {
    return `Relationship: ${result.relationship}`;
  }

  if (message) {
    return `Relationship path lookup returned: ${message}`;
  }

  return (
    `No relationship path found between ${sourceProfileId} and ${targetProfileId}, ` +
    `or the API returned an unrecognized response format.`
  );
}

/** Shared formatter for search results and merge candidates. */
function formatSearchHit(item: GeniSearchResult | GeniMergeCandidate, badge?: string): string {
  const name = item.display_name ?? item.name ?? "Unknown";
  const born = formatEvent(item.birth);
  const died = formatEvent(item.death);
  const life =
    born || died
      ? ` (${[born ? `b. ${born}` : "", died ? `d. ${died}` : ""].filter(Boolean).join(", ")})`
      : "";
  return (
    `• ${name}${badge ? ` ${badge}` : ""}${life}\n  ID: ${item.id}` +
    (item.url ? `\n  URL: ${item.url}` : "")
  );
}
