// GCP Cloud Functions HTTP handler (MCP over StreamableHTTP + MCP OAuth server)
//
// The function exposes:
//   GET  /.well-known/oauth-authorization-server  — OAuth discovery metadata
//   GET  /authorize                               — OAuth authorization endpoint
//   POST /token                                   — OAuth token endpoint
//   POST /register                                — Dynamic client registration
//   GET  /oauth/callback                          — Geni OAuth redirect handler
//   POST /mcp                                     — MCP protocol endpoint (StreamableHTTP)
//   GET  /health                                  — Health check

import express from "express";
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";
import { getOAuthConfig } from "./oauth.js";
import type { TokenStore } from "./oauth.js";
import { GeniOAuthProvider } from "./geni-oauth-provider.js";
import { HTML_SECURITY_HEADERS } from "./html.js";

const oauthConfig = (() => {
  try {
    return getOAuthConfig();
  } catch {
    return null;
  }
})();

// NOTE: the HTTP server deliberately has NO fallback to GENI_ACCESS_TOKEN /
// GENI_REFRESH_TOKEN env vars. Every /mcp request must carry its own Bearer
// token so anonymous callers cannot access a shared token.

const app = express();
// Trust exactly one proxy hop (Cloud Run's load balancer) so req.protocol and
// req.ip are correct. Using a number (not `true`) satisfies express-rate-limit.
app.set("trust proxy", 1);

// Derive server URL from environment. Set SERVER_URL explicitly or let Cloud
// Run populate K_SERVICE / FUNCTION_REGION / GOOGLE_CLOUD_PROJECT_NUMBER.
function getServerUrl(): string {
  if (process.env.SERVER_URL) return process.env.SERVER_URL.replace(/\/$/, "");
  const service = process.env.K_SERVICE;
  const region = process.env.FUNCTION_REGION ?? "us-central1";
  const projectNumber = process.env.GOOGLE_CLOUD_PROJECT_NUMBER;
  if (service && projectNumber) {
    return `https://${service}-${projectNumber}.${region}.run.app`;
  }
  const port = process.env.PORT ?? "8080";
  return `http://localhost:${port}`;
}

// ── OAuth authorization server (requires GENI_CLIENT_ID / GENI_CLIENT_SECRET) ─
let provider: GeniOAuthProvider | null = null;
if (oauthConfig) {
  const serverUrl = getServerUrl();
  provider = new GeniOAuthProvider(oauthConfig, serverUrl);

  // Create auth router at init time (express-rate-limit requires this).
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(serverUrl),
      resourceName: "Geni Genealogy MCP",
      scopesSupported: ["basic", "offline", "collaborate"],
    })
  );

  // Geni redirects here after the user grants access.
  app.get("/oauth/callback", (req, res) => {
    // Query values can be arrays/objects (?state[]=…); accept plain strings only.
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const code = str(req.query["code"]);
    const error = str(req.query["error"]);
    const state = str(req.query["state"]);
    provider!.handleGeniCallback(code, error, state, res).catch((err) => {
      console.error("OAuth callback error:", err);
      if (!res.headersSent) {
        res.set(HTML_SECURITY_HEADERS);
        res.status(500).send("<h2>Internal server error</h2>");
      }
    });
  });
}

// ── MCP StreamableHTTP endpoint ───────────────────────────────────────────────
// With the OAuth server configured, verify the Bearer token up front so
// unauthenticated clients get a proper 401 + WWW-Authenticate challenge.
// Without it, still require a Bearer token; Geni validates it on each API call.
const requireAuth: express.RequestHandler = provider
  ? requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(
        new URL(getServerUrl())
      ),
    })
  : (req, res, next) => {
      const header = req.headers["authorization"];
      const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
      if (!token) {
        res.set(
          "WWW-Authenticate",
          'Bearer error="invalid_token", error_description="Missing Bearer token"'
        );
        res.status(401).json({
          error: "invalid_token",
          error_description: "Missing Bearer token",
        });
        return;
      }
      req.auth = { token, clientId: "geni", scopes: [] };
      next();
    };

app.post(
  "/mcp",
  requireAuth,
  express.json({ limit: "1mb" }),
  async (req, res) => {
    const bearerToken = req.auth!.token;

    // Per-request, read-only token store bound to the caller's own token.
    const tokenStore: TokenStore = {
      getAccessToken: () => bearerToken,
      getRefreshToken: () => undefined,
      setTokens: () => {},
    };

    const server = createMcpServer(tokenStore, oauthConfig, {
      includeLocalOAuthTools: false,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless mode for Cloud Functions
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body ?? {});
    } catch (err) {
      console.error(
        "MCP request error:",
        err instanceof Error ? err.message : err
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal error" },
          id: null,
        });
      }
    }
  }
);

// ── Health check ──────────────────────────────────────────────────────────────
app.get(["/", "/health"], (_req, res) => {
  res.json({ status: "ok", server: SERVER_NAME, version: SERVER_VERSION });
});

export const geniMcp = app;
