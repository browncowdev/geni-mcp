import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import {
  formatImmediateFamily,
  formatAncestors,
  formatDate,
  formatProfile,
} from "../src/tools.js";
import {
  EnvTokenStore,
  buildAuthorizationUrl,
  FileTokenStore,
  createTokenStore,
  getGeniOrigin,
} from "../src/oauth.js";
import {
  GeniClient,
  normalizeId,
  formatGeniApiError,
} from "../src/geni-client.js";
import { createMcpServer } from "../src/server.js";
import type { GeniImmediateFamily, GeniProfile } from "../src/types.js";

describe("formatDate and formatProfile", () => {
  it("formats exact, circa, before, after, and between dates", () => {
    assert.equal(formatDate({ day: 15, month: 3, year: 1847 }), "15/3/1847");
    assert.equal(formatDate({ year: 1850, circa: true }), "c. 1850");
    assert.equal(formatDate({ year: 1840, range: "before" }), "before 1840");
    assert.equal(formatDate({ year: 1880, range: "after" }), "after 1880");
    assert.equal(
      formatDate({
        range: "between",
        year: 1841,
        end_year: 1850,
      }),
      "between 1841 and 1850"
    );
    assert.equal(formatDate(undefined), "unknown");
  });

  it("prints full about_me without truncating and includes vital/research fields", () => {
    const longBio = "Research note. ".repeat(80).trim(); // >1000 chars
    const profile: GeniProfile = {
      id: "profile-99",
      guid: "6000000000000099",
      display_name: "Dr. Johann Schmidt",
      title: "Dr.",
      nicknames: ["Hans", "Johnny"],
      occupation: "Physician",
      cause_of_death: "Pneumonia",
      public: true,
      master_profile: true,
      baptism: {
        date: { year: 1847, month: 4, day: 1 },
        location: { city: "Berlin" },
        description: "St. Nikolai parish",
      },
      about_me: longBio,
    };

    const out = formatProfile(profile);
    assert.ok(out.includes(longBio), "about_me must not be truncated");
    assert.match(out, /Title: Dr\./);
    assert.match(out, /Nicknames: Hans, Johnny/);
    assert.match(out, /Occupation: Physician/);
    assert.match(out, /Cause of death: Pneumonia/);
    assert.match(out, /Baptized: 1\/4\/1847 in Berlin \(St\. Nikolai parish\)/);
    assert.match(out, /Public: yes/);
    assert.match(out, /Master Profile: yes/);
  });

  it("handles missing focus in family/ancestor graphs without throwing", () => {
    const empty: GeniImmediateFamily = { nodes: {} };
    assert.match(formatImmediateFamily(empty), /No immediate family data/);
    assert.match(formatAncestors(empty), /No ancestor data/);
  });
});

describe("formatImmediateFamily and formatAncestors", () => {
  it("derives parents, siblings, half-siblings, spouses, ex-spouses, children, and union IDs", () => {
    const family: GeniImmediateFamily = {
      focus: { id: "profile-1", display_name: "Alice Smith" },
      nodes: {
        "profile-1": { id: "profile-1", display_name: "Alice Smith" },
        "profile-2": {
          id: "profile-2",
          display_name: "Robert Smith",
          birth: { date: { year: 1950 } },
        },
        "profile-3": {
          id: "profile-3",
          display_name: "Mary Jones",
          birth: { date: { year: 1952 } },
        },
        "profile-4": { id: "profile-4", display_name: "Bob Smith" },
        "profile-5": { id: "profile-5", display_name: "Carol Smith" },
        "profile-6": { id: "profile-6", display_name: "David Lee" },
        "profile-7": { id: "profile-7", display_name: "Eve Lee" },
        "profile-8": { id: "profile-8", display_name: "Frank Lee" },
        "profile-9": { id: "profile-9", display_name: "Grace Old" },
        "union-10": {
          id: "union-10",
          status: "spouse",
          edges: {
            "profile-2": { rel: "partner" },
            "profile-3": { rel: "partner" },
            "profile-1": { rel: "child" },
            "profile-4": { rel: "child" },
          },
        },
        "union-11": {
          id: "union-11",
          status: "ex_spouse",
          edges: {
            "profile-2": { rel: "partner" },
            "profile-5": { rel: "child" },
          },
        },
        "union-12": {
          id: "union-12",
          status: "spouse",
          edges: {
            "profile-1": { rel: "partner" },
            "profile-6": { rel: "partner" },
            "profile-7": { rel: "child" },
            "profile-8": { rel: "child", rel_modifier: "adopt" },
          },
        },
        "union-13": {
          id: "union-13",
          status: "ex_spouse",
          edges: {
            "profile-1": { rel: "partner" },
            "profile-9": { rel: "partner" },
          },
        },
      },
    };

    const output = formatImmediateFamily(family);

    assert.match(output, /Immediate family of: Alice Smith/);
    assert.match(
      output,
      /\*\*Parents:\*\*\n  • Robert Smith \(b\. 1950\) \[profile-2\]\n  • Mary Jones \(b\. 1952\) \[profile-3\]/
    );
    assert.match(output, /\*\*Spouse:\*\*\n  • David Lee \[profile-6\]/);
    assert.match(output, /\*\*Ex-spouse:\*\*\n  • Grace Old \[profile-9\]/);
    assert.match(output, /\*\*Sibling:\*\*\n  • Bob Smith \[profile-4\]/);
    assert.match(output, /\*\*Half-sibling:\*\*\n  • Carol Smith \[profile-5\]/);
    assert.match(
      output,
      /\*\*Children:\*\*\n  • Eve Lee \[profile-7\]\n  • Frank Lee \[profile-8\] \[adopt\]/
    );
    assert.match(output, /\*\*Unions:\*\*/);
    assert.match(output, /Parents union: union-10/);
    assert.match(output, /Partner union with David Lee \(spouse\): union-12/);
    assert.doesNotMatch(output, /\*\*unknown:\*\*/);
  });

  it("handles empty immediate family gracefully", () => {
    const family: GeniImmediateFamily = {
      focus: { id: "profile-1", name: "Solo Person" },
      nodes: { "profile-1": { id: "profile-1", name: "Solo Person" } },
    };

    const output = formatImmediateFamily(family);
    assert.match(output, /No immediate family members found\./);
  });

  it("formats multi-generation ancestors grouped by generation", () => {
    const graph: GeniImmediateFamily = {
      focus: { id: "profile-1", display_name: "Alice" },
      nodes: {
        "profile-1": { id: "profile-1", display_name: "Alice" },
        "profile-2": { id: "profile-2", display_name: "Dad" },
        "profile-3": { id: "profile-3", display_name: "Mom" },
        "profile-4": { id: "profile-4", display_name: "Grandpa" },
        "profile-5": { id: "profile-5", display_name: "Great-Grandma" },
        "union-1": {
          id: "union-1",
          edges: {
            "profile-1": { rel: "child" },
            "profile-2": { rel: "partner" },
            "profile-3": { rel: "partner" },
          },
        },
        "union-2": {
          id: "union-2",
          edges: {
            "profile-2": { rel: "child" },
            "profile-4": { rel: "partner" },
          },
        },
        "union-3": {
          id: "union-3",
          edges: {
            "profile-4": { rel: "child" },
            "profile-5": { rel: "partner" },
          },
        },
      },
    };

    const output = formatAncestors(graph);
    assert.match(output, /\*\*Generation 1 \(Parents\):\*\*/);
    assert.match(output, /Dad \[profile-2\]/);
    assert.match(output, /\*\*Generation 2 \(Grandparents\):\*\*/);
    assert.match(output, /Grandpa \[profile-4\]/);
    assert.match(output, /\*\*Generation 3 \(Great-grandparents\):\*\*/);
    assert.match(output, /Great-Grandma \[profile-5\]/);
  });
});

describe("TokenStore", () => {
  let tmpDir: string;
  const origEnv = { ...process.env };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "geni-mcp-test-"));
    delete process.env.GENI_ACCESS_TOKEN;
    delete process.env.GENI_REFRESH_TOKEN;
    delete process.env.GENI_TOKEN_FILE;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    process.env = { ...origEnv };
  });

  it("persists tokens to disk with 0600 permissions and reloads them", () => {
    const tokenPath = join(tmpDir, "nested", "tokens.json");
    const store1 = new FileTokenStore(tokenPath);
    store1.setTokens("acc-1", "ref-1", 3600);

    const mode = statSync(tokenPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const store2 = new FileTokenStore(tokenPath);
    assert.equal(store2.getAccessToken(), "acc-1");
    assert.equal(store2.getRefreshToken(), "ref-1");

    store2.invalidateAccessToken();
    assert.equal(store2.getAccessToken(), undefined);
    assert.equal(store2.getRefreshToken(), "ref-1");

    const store3 = new FileTokenStore(tokenPath);
    assert.equal(store3.getAccessToken(), undefined);
    assert.equal(store3.getRefreshToken(), "ref-1");

    // Even when GENI_ACCESS_TOKEN is set in env, an existing token file whose
    // access_token was invalidated must not resurrect the stale env token.
    process.env.GENI_ACCESS_TOKEN = "stale-env-token";
    const store4 = new FileTokenStore(tokenPath);
    assert.equal(store4.getAccessToken(), undefined);
    assert.equal(store4.getRefreshToken(), "ref-1");
  });

  it("uses EnvTokenStore when GENI_TOKEN_FILE is empty string", () => {
    process.env.GENI_TOKEN_FILE = "";
    const store = createTokenStore();
    assert.ok(store instanceof EnvTokenStore);
  });
});

describe("GeniClient helpers, sandbox, mutations, and 401 refresh", () => {
  const originalFetch = globalThis.fetch;
  const origSandbox = process.env.GENI_SANDBOX;
  const origMax429Retries = process.env.GENI_MAX_429_RETRIES;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (origSandbox === undefined) delete process.env.GENI_SANDBOX;
    else process.env.GENI_SANDBOX = origSandbox;
    if (origMax429Retries === undefined) delete process.env.GENI_MAX_429_RETRIES;
    else process.env.GENI_MAX_429_RETRIES = origMax429Retries;
  });

  it("validates and normalizes entity IDs", () => {
    assert.equal(normalizeId("12345", "profile"), "profile-12345");
    assert.equal(normalizeId("profile-12345", "profile"), "profile-12345");
    assert.equal(
      normalizeId("G6000000012345678", "profile"),
      "profile-G6000000012345678"
    );
    assert.equal(normalizeId("union-999", "union"), "union-999");

    assert.throws(
      () => normalizeId("123/../../user", "profile"),
      /Invalid profile ID/
    );
    assert.throws(
      () => normalizeId("123?fields=all", "profile"),
      /Invalid profile ID/
    );
    assert.throws(() => normalizeId("", "profile"), /Invalid profile ID/);
  });

  it("formats structured Geni API error objects without [object Object]", () => {
    const msg = formatGeniApiError(
      403,
      JSON.stringify({
        error: { type: "OAuthException", message: "Access denied" },
      })
    );
    assert.equal(msg, "Geni API error 403: OAuthException: Access denied");
    assert.doesNotMatch(msg, /\[object Object\]/);
  });

  it("respects GENI_SANDBOX and posts delete, union updates, and union child creation", async () => {
    process.env.GENI_SANDBOX = "true";
    assert.equal(getGeniOrigin(), "https://sandbox.geni.com");

    const store = new EnvTokenStore();
    store.setTokens("sandbox-token");

    const seen: Array<{ method: string; url: string; body: string }> = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = new Request(input).url;
      seen.push({
        method: init?.method ?? "GET",
        url,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response(
        JSON.stringify({ id: "profile-77", result: "deleted" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const client = new GeniClient(store, null);

    await client.deleteProfile("77");
    await client.updateUnion("union-10", {
      marriage: { date: { year: 1969 }, location: { city: "Los Angeles" } },
    });
    await client.addChildToUnion("10", {
      first_name: "Sam",
      nicknames: ["Sammy", "Junior"],
      relationship_modifier: "adopt",
    });

    assert.equal(seen[0]?.method, "POST");
    assert.equal(
      seen[0]?.url,
      "https://sandbox.geni.com/api/profile-77/delete"
    );

    assert.equal(seen[1]?.method, "POST");
    assert.equal(
      seen[1]?.url,
      "https://sandbox.geni.com/api/union-10/update"
    );
    const unionParams = new URLSearchParams(seen[1]?.body);
    assert.equal(unionParams.get("marriage[date][year]"), "1969");
    assert.equal(unionParams.get("marriage[location][city]"), "Los Angeles");

    assert.equal(seen[2]?.method, "POST");
    assert.equal(
      seen[2]?.url,
      "https://sandbox.geni.com/api/union-10/add-child"
    );
    const childParams = new URLSearchParams(seen[2]?.body);
    assert.equal(childParams.get("first_name"), "Sam");
    assert.equal(childParams.get("nicknames"), "Sammy, Junior");
    assert.equal(childParams.get("relationship_modifier"), "adopt");
  });

  it("sends Bearer header and refreshes once on 401", async () => {
    delete process.env.GENI_SANDBOX;
    const store = new EnvTokenStore();
    store.setTokens("stale-token", "refresh-token-1");

    const calls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const url = new Request(input).url;
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("authorization") });

      if (url.includes("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "fresh-token",
            refresh_token: "refresh-token-2",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (headers.get("authorization") === "Bearer stale-token") {
        return new Response(
          JSON.stringify({
            error: { type: "OAuthException", message: "Invalid token" },
          }),
          { status: 401 }
        );
      }

      return new Response(JSON.stringify({ id: "profile-42", name: "Jane" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const client = new GeniClient(store, {
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://localhost:3000/oauth/callback",
    });

    const profile = await client.getMyProfile();
    assert.equal(profile.id, "profile-42");
    assert.equal(store.getAccessToken(), "fresh-token");
    assert.equal(store.getRefreshToken(), "refresh-token-2");

    const apiCalls = calls.filter((c) => c.url.includes("/api/profile"));
    assert.equal(apiCalls.length, 2);
    assert.equal(apiCalls[0]?.auth, "Bearer stale-token");
    assert.equal(apiCalls[1]?.auth, "Bearer fresh-token");
    assert.ok(!apiCalls[0]?.url.includes("access_token="));
    assert.ok(!apiCalls[1]?.url.includes("access_token="));
  });

  it("rejects empty updates before sending anything to Geni", async () => {
    const store = new EnvTokenStore();
    store.setTokens("token");
    const bodies: string[] = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ id: "profile-1" }), { status: 200 });
    }) as typeof fetch;
    const client = new GeniClient(store, null);

    await assert.rejects(client.updateProfile("1", {}), /at least one field/);
    await assert.rejects(client.updateProfile("1", { birth: {} }), /'birth' is empty/);
    await assert.rejects(
      client.updateProfile("1", { first_name: "Ann", birth: { date: {} } }),
      /'birth\.date' is empty/
    );
    await assert.rejects(
      client.updateProfile("1", { nationalities: [] }),
      /'nationalities' is empty/
    );
    await assert.rejects(client.updateUnion("1", {}), /at least one field/);
    await assert.rejects(client.updateUnion("1", { marriage: {} }), /'marriage' is empty/);
    assert.deepEqual(bodies, []);

    // Falsy values and cleared text/nicknames are real changes and still go out.
    await client.updateProfile("1", { is_alive: false, suffix: "", nicknames: [] });
    assert.deepEqual(bodies, ["is_alive=false&suffix=&nicknames="]);
  });

  it("preserves full 429 retry budget after a 401 refresh", async () => {
    delete process.env.GENI_SANDBOX;
    process.env.GENI_MAX_429_RETRIES = "1";
    const store = new EnvTokenStore();
    store.setTokens("stale-token", "refresh-1");
    let apiAttempts = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new Request(input).url;
      if (url.includes("/oauth/token")) {
        return new Response(
          JSON.stringify({ access_token: "fresh-token", token_type: "Bearer" }),
          { status: 200 }
        );
      }
      apiAttempts++;
      if (apiAttempts === 1) return new Response("unauthorized", { status: 401 });
      if (apiAttempts === 2) {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "0" },
        });
      }
      return new Response(JSON.stringify({ id: "profile-7" }), { status: 200 });
    }) as typeof fetch;

    const client = new GeniClient(store, {
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://localhost:3000/oauth/callback",
    });
    const profile = await client.getMyProfile();
    assert.equal(profile.id, "profile-7");
    assert.equal(apiAttempts, 3);
  });
});

describe("MCP server tool exposure and validation", () => {
  async function connectServer(includeLocalOAuthTools: boolean) {
    const store = new EnvTokenStore();
    store.setTokens("test-token");
    const server = createMcpServer(store, null, { includeLocalOAuthTools });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return { server, client };
  }

  it("exposes local OAuth tools only when includeLocalOAuthTools is true", async () => {
    const local = await connectServer(true);
    const localTools = (await local.client.listTools()).tools.map((t) => t.name);
    assert.ok(localTools.includes("get_authorization_url"));
    assert.ok(localTools.includes("exchange_code"));
    assert.ok(localTools.includes("delete_profile"));
    assert.ok(localTools.includes("update_union"));
    assert.ok(localTools.includes("add_to_union"));
    assert.ok(localTools.includes("get_ancestors"));
    assert.ok(localTools.includes("list_managed_profiles"));
    assert.ok(localTools.includes("get_profile_documents"));
    assert.equal(localTools.length, 19);
    await local.client.close();
    await local.server.close();

    const remote = await connectServer(false);
    const remoteTools = (await remote.client.listTools()).tools.map(
      (t) => t.name
    );
    assert.ok(!remoteTools.includes("get_authorization_url"));
    assert.ok(!remoteTools.includes("exchange_code"));
    assert.equal(remoteTools.length, 17);
    await remote.client.close();
    await remote.server.close();
  });

  it("rejects invalid arguments via Zod validation before calling handlers", async () => {
    const { server, client } = await connectServer(false);
    const res = await client.callTool({
      name: "get_profile",
      arguments: { profile_id: "123/../../user" },
    });
    assert.equal(res.isError, true);
    const text =
      (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    assert.match(text, /Invalid arguments for get_profile/);

    const badDelete = await client.callTool({
      name: "delete_profile",
      arguments: { profile_id: "bad/id" },
    });
    assert.equal(badDelete.isError, true);

    const halfSibling = await client.callTool({
      name: "add_relation",
      arguments: {
        profile_id: "profile-1",
        relationship: "half_sibling",
        new_person: { first_name: "Alex" },
      },
    });
    assert.equal(halfSibling.isError, true);

    const emptyUpdate = await client.callTool({
      name: "update_profile",
      arguments: { profile_id: "profile-1", updates: {} },
    });
    assert.equal(emptyUpdate.isError, true);
    assert.match(JSON.stringify(emptyUpdate.content), /Nothing to update/);

    // Unknown fields are rejected at every level, not silently dropped.
    for (const [name, args, field] of [
      ["update_profile", { profile_id: "profile-1", updates: { first_name: "Ann", birthday: "1900" } }, "birthday"],
      ["update_profile", { profile_id: "profile-1", updates: { birth: { date: { yeer: 1900 } } } }, "yeer"],
      ["create_profile", { first_name: "Ann", birthplace: "Berlin" }, "birthplace"],
      ["update_union", { union_id: "union-1", marriage: { place: "Berlin" } }, "place"],
      ["get_profile", { profile_id: "profile-1", extra: true }, "extra"],
    ] as const) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, true);
      assert.match(
        JSON.stringify(res.content),
        new RegExp(`Invalid arguments.*Unrecognized key.*${field}`)
      );
    }

    const emptyUnionUpdate = await client.callTool({
      name: "update_union",
      arguments: { union_id: "union-1" },
    });
    assert.equal(emptyUnionUpdate.isError, true);
    assert.match(JSON.stringify(emptyUnionUpdate.content), /Nothing to update/);

    const invalidDateRange = await client.callTool({
      name: "update_profile",
      arguments: {
        profile_id: "profile-1",
        updates: { birth: { date: { year: 1850, end_year: 1860 } } },
      },
    });
    assert.equal(invalidDateRange.isError, true);

    await client.close();
    await server.close();
  });
});

describe("buildAuthorizationUrl", () => {
  const build = (redirectUri: string) =>
    new URL(
      buildAuthorizationUrl({ clientId: "cid", clientSecret: "s", redirectUri }, "st")
    ).searchParams;

  it("omits loopback redirect URIs, which Geni's firewall blocks", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const params = build(`http://${host}:3000/oauth/callback`);
      assert.equal(params.has("redirect_uri"), false);
      assert.equal(params.get("client_id"), "cid");
      assert.equal(params.get("state"), "st");
    }
  });

  it("keeps public redirect URIs", () => {
    const uri = "https://localhost.example.com/oauth/callback";
    assert.equal(build(uri).get("redirect_uri"), uri);
  });
});

describe("family graphs whose profile nodes carry edges (live Geni shape)", () => {
  // Fictional people; the structure mirrors a real /immediate-family response.
  const graph = {
    focus: { id: "profile-1", name: "Ann Example" },
    nodes: {
      "profile-1": {
        id: "profile-1",
        name: "Ann Example",
        edges: { "union-1": { rel: "partner" }, "union-2": { rel: "child" } },
      },
      "profile-2": {
        id: "profile-2",
        first_name: "Bob",
        last_name: "Sample",
        edges: { "union-1": { rel: "partner" } },
      },
      "profile-3": {
        id: "profile-3",
        name: "Cat Sample",
        birth: { date: { year: 1990 } },
        edges: { "union-1": { rel: "child" } },
      },
      "profile-4": {
        id: "profile-4",
        name: "Dan Example",
        edges: {
          "union-2": { rel: "partner" },
          // Unions outside the response, as Geni returns for parents.
          "union-9": { rel: "child", rel_modifier: "adopt" },
        },
      },
      "union-1": {
        url: "u",
        status: "spouse",
        edges: {
          "profile-1": { rel: "partner" },
          "profile-2": { rel: "partner" },
          "profile-3": { rel: "child" },
        },
      },
      "union-2": {
        url: "u",
        status: "ex_spouse",
        edges: {
          "profile-4": { rel: "partner" },
          "profile-1": { rel: "child" },
        },
      },
    },
  } as unknown as GeniImmediateFamily;

  it("names relatives in formatImmediateFamily", () => {
    const out = formatImmediateFamily(graph);
    assert.doesNotMatch(out, /Unknown|Other relative/);
    assert.match(out, /\*\*Parent:\*\*\n  • Dan Example \[profile-4\]/);
    assert.match(out, /\*\*Spouse:\*\*\n  • Bob Sample \[profile-2\]/);
    assert.match(out, /\*\*Child:\*\*\n  • Cat Sample \(b\. 1990\) \[profile-3\]/);
    assert.match(out, /Partner union with Bob Sample \(spouse\): union-1/);
  });

  it("names relatives in formatAncestors", () => {
    const out = formatAncestors(graph);
    assert.doesNotMatch(out, /Unknown/);
    assert.match(out, /Generation 1 \(Parents\):\*\*\n  • Dan Example \[profile-4\]/);
  });

  it("requests names, dates and edges for both graph endpoints", async () => {
    const originalFetch = globalThis.fetch;
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(new URL(new Request(input).url));
      return new Response(JSON.stringify(graph), { status: 200 });
    }) as typeof fetch;
    try {
      const store = new EnvTokenStore();
      store.setTokens("token");
      const client = new GeniClient(store, null);
      await client.getImmediateFamily("1");
      await client.getAncestors("1", 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(urls.length, 2);
    for (const url of urls) {
      const fields = url.searchParams.get("fields")?.split(",") ?? [];
      for (const f of ["name", "birth", "death", "edges", "status"]) {
        assert.ok(fields.includes(f), `${url.pathname} should request ${f}`);
      }
    }
    assert.equal(urls[1]?.searchParams.get("generations"), "3");
  });
});
