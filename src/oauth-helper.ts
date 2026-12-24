// Standalone local OAuth callback server
// Run once to get your tokens (saved to GENI_TOKEN_FILE, default ~/.geni-mcp/tokens.json).
//
// Usage:
//   node dist/oauth-helper.js
//   (or: npm run auth)
//
// It will:
//   1. Print the authorization URL
//   2. Start a local callback server matching GENI_REDIRECT_URI (default port 3000)
//   3. Wait for Geni to redirect back with the code and matching state
//   4. Exchange the code for tokens, persist them, and print env config

import { createServer } from "node:http";
import crypto from "node:crypto";
import {
  getOAuthConfig,
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  createTokenStore,
  DEFAULT_TOKEN_FILE,
} from "./oauth.js";
import { escapeHtml, HTML_SECURITY_HEADERS } from "./html.js";

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function resolveCallbackEndpoint(redirectUri: string): {
  port: number;
  callbackPath: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new Error(`Invalid GENI_REDIRECT_URI: "${redirectUri}"`);
  }

  const envPortRaw = process.env.OAUTH_HELPER_PORT;
  let port: number;
  if (envPortRaw !== undefined) {
    port = Number(envPortRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `Invalid OAUTH_HELPER_PORT "${envPortRaw}": expected an integer between 1 and 65535`
      );
    }
  } else if (parsed.port) {
    port = Number(parsed.port);
  } else {
    port = parsed.protocol === "https:" ? 443 : 3000;
  }

  return {
    port,
    callbackPath: parsed.pathname,
  };
}

async function main() {
  const config = getOAuthConfig();
  const { port, callbackPath } = resolveCallbackEndpoint(config.redirectUri);
  // Random state ties the callback to this run to prevent login CSRF.
  const expectedState = crypto.randomBytes(24).toString("hex");
  const authUrl = buildAuthorizationUrl(config, expectedState);

  console.log("\n=== Geni OAuth Helper ===\n");
  console.log("1. Open this URL in your browser to authorize:\n");
  console.log(`   ${authUrl}\n`);
  console.log(
    `2. Waiting for callback on http://127.0.0.1:${port}${callbackPath} ...\n`
  );

  console.log(
    `   The app's Callback URL on Geni must be: ${config.redirectUri}\n`
  );

  await new Promise<void>((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);

      if (url.pathname !== callbackPath) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      const state = url.searchParams.get("state");

      if (!state || !safeEqual(state, expectedState)) {
        res.writeHead(400, HTML_SECURITY_HEADERS);
        res.end("<h2>Invalid or missing state parameter</h2>");
        return; // keep waiting for the genuine callback
      }

      if (error) {
        res.writeHead(400, HTML_SECURITY_HEADERS);
        res.end(`<h2>Authorization failed: ${escapeHtml(error)}</h2>`);
        server.close();
        reject(new Error(`OAuth error: ${error}`));
        return;
      }

      if (!code) {
        res.writeHead(400, HTML_SECURITY_HEADERS);
        res.end("<h2>Missing code parameter</h2>");
        return;
      }

      try {
        const tokens = await exchangeCodeForTokens(config, code);
        const tokenStore = createTokenStore();
        tokenStore.setTokens(
          tokens.access_token,
          tokens.refresh_token,
          tokens.expires_in
        );

        res.writeHead(200, HTML_SECURITY_HEADERS);
        res.end(
          `<h2>✅ Authorization successful!</h2>` +
            `<p>You can close this window.</p>` +
            `<p>Tokens have been saved and printed to your terminal.</p>`
        );

        console.log("✅ Authorization successful!\n");
        if (process.env.GENI_TOKEN_FILE !== "") {
          const targetPath = process.env.GENI_TOKEN_FILE ?? DEFAULT_TOKEN_FILE;
          console.log(`Saved tokens to: ${targetPath}\n`);
        }
        console.log("Or set these environment variables:\n");
        console.log(`GENI_ACCESS_TOKEN=${tokens.access_token}`);
        if (tokens.refresh_token) {
          console.log(`GENI_REFRESH_TOKEN=${tokens.refresh_token}`);
        }
        if (tokens.expires_in) {
          console.log(`\n(Token expires in ${tokens.expires_in} seconds)`);
        }

        server.close(() => resolve());
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, HTML_SECURITY_HEADERS);
        res.end(`<h2>Token exchange failed</h2><p>${escapeHtml(msg)}</p>`);
        server.close();
        reject(err);
      }
    });

    server.listen(port, "127.0.0.1");
    server.on("error", reject);
  });
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
