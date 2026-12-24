// Main entry point: stdio MCP server (for local use with Claude Code / Claude Desktop)
//
// Run with:
//   GENI_CLIENT_ID=xxx GENI_CLIENT_SECRET=yyy node dist/index.js
//   or:
//   GENI_ACCESS_TOKEN=xxx node dist/index.js

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { createTokenStore, getOAuthConfig } from "./oauth.js";

async function main() {
  const tokenStore = createTokenStore();
  let oauthConfig = null;
  try {
    oauthConfig = getOAuthConfig();
  } catch (err) {
    // Allow running with a pre-supplied access token even without OAuth app credentials.
    if (!tokenStore.getAccessToken()) {
      throw err;
    }
  }

  // Single-user local server: manual OAuth tools are available here.
  const server = createMcpServer(tokenStore, oauthConfig, {
    includeLocalOAuthTools: true,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Geni MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
