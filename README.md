# geni-mcp

An MCP (Model Context Protocol) server that gives Claude access to [Geni](https://www.geni.com) — the collaborative genealogy platform. Use Claude to browse, search, correct, and extend your family tree.

## Features

| Tool | Description |
|---|---|
| `get_authorization_url` | Start the OAuth flow — get the URL to authorize Claude (stdio mode only) |
| `exchange_code` | Complete OAuth — exchange the code for tokens (stdio mode only) |
| `get_my_profile` | Get your own Geni profile |
| `get_profile` | Look up any profile by ID (full bio, vital events, locations, metadata) |
| `list_managed_profiles` | List profiles you manage (paginated) |
| `update_profile` | Update names, dates (exact/circa/before/after/between), places, occupation, bio |
| `create_profile` | Create a new standalone person on Geni |
| `delete_profile` | Permanently delete a managed profile |
| `get_immediate_family` | Get parents, spouses/ex-spouses, siblings, half-siblings, children, and union IDs |
| `get_ancestors` | Get multi-generation ancestors (up to 20 generations) |
| `get_relationship_path` | Find relationship path between two profiles |
| `get_union` | Get a family unit (couple, children, marriage/divorce dates) |
| `update_union` | Update marriage or divorce dates and locations on a union |
| `add_to_union` | Add a new child or partner directly to a specific existing union |
| `add_relation` | Add a parent, child, sibling, or spouse to a profile |
| `get_profile_documents` | List source documents and records attached to a profile |
| `search_profiles` | Search by name with optional birth/death filters |
| `get_merge_candidates` | Find potential duplicate profiles |
| `merge_profiles` | Merge a duplicate into a base profile |

## Prerequisites

1. A Geni account at [geni.com](https://www.geni.com)
2. A registered Geni app — create one at [geni.com/platform/developer/apps](https://www.geni.com/platform/developer/apps)
3. Node.js 22+

## Setup

### 1. Clone & install

```bash
git clone https://github.com/browncowdev/geni-mcp.git
cd geni-mcp
npm install
npm run build
```

### 2. Create a Geni developer app

1. Go to [geni.com/platform/developer/apps](https://www.geni.com/platform/developer/apps)
2. Create a new app
3. Set the **Callback URL** to exactly the value of `GENI_REDIRECT_URI`:
   - **Local use:** `http://localhost:3000/oauth/callback`
   - **GCP Functions:** `https://YOUR_FUNCTION_URL/oauth/callback`
4. Note your **App ID** (client ID) and **App Secret**

### 3. Configure environment variables

```bash
export GENI_CLIENT_ID="your_app_id"
export GENI_CLIENT_SECRET="your_app_secret"
export GENI_REDIRECT_URI="http://localhost:3000/oauth/callback"

# Optional — seed the token store if you already have a token:
export GENI_ACCESS_TOKEN="your_access_token"
export GENI_REFRESH_TOKEN="your_refresh_token"  # enables auto-renewal

# Optional — where tokens are saved between runs (default ~/.geni-mcp/tokens.json;
# set to "" to keep them in memory only):
export GENI_TOKEN_FILE="$HOME/.geni-mcp/tokens.json"

# Optional — target https://sandbox.geni.com for testing writes safely:
# export GENI_SANDBOX=true
```

Instead of exporting these, you can put them in `~/.geni-mcp/.env` (`chmod 600`) as `KEY=value` lines. `npm run auth` loads that file automatically; for the server, use `node --env-file="$HOME/.geni-mcp/.env" dist/index.js`.

Geni limits unapproved apps to 1 request per 10 seconds. Until yours is approved, set `GENI_RATE_LIMIT_MAX_REQUESTS=1` and `GENI_RATE_LIMIT_WINDOW_MS=10500`.

> Geni's firewall blocks authorization links containing a `localhost` address, so for local use the link omits `redirect_uri` and Geni falls back to the Callback URL registered in your app settings.

Tokens obtained through `exchange_code` (or `npm run auth`) and refreshed access tokens are persisted to `GENI_TOKEN_FILE` (mode `0600`), so authorization survives restarts. Expired access tokens are refreshed automatically on the first `401` response.

## Running locally (Claude Code / Claude Desktop)

### Stdio mode (recommended for Claude Code)

Add to your Claude Code MCP config (`.claude/mcp.json` or `~/.claude/mcp.json`):

```json
{
  "mcpServers": {
    "geni": {
      "command": "node",
      "args": ["/path/to/geni-mcp/dist/index.js"],
      "env": {
        "GENI_CLIENT_ID": "your_app_id",
        "GENI_CLIENT_SECRET": "your_app_secret",
        "GENI_REDIRECT_URI": "http://localhost:3000/oauth/callback"
      }
    }
  }
}
```

### Claude Desktop config

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "geni": {
      "command": "node",
      "args": ["/path/to/geni-mcp/dist/index.js"],
      "env": {
        "GENI_CLIENT_ID": "your_app_id",
        "GENI_CLIENT_SECRET": "your_app_secret",
        "GENI_REDIRECT_URI": "http://localhost:3000/oauth/callback"
      }
    }
  }
}
```

## Deploying to GCP Cloud Functions

Secrets are stored in [Cloud Secret Manager](https://cloud.google.com/secret-manager). Create them once:

```bash
echo -n "your_app_id" | gcloud secrets create GENI_CLIENT_ID --data-file=- --project=YOUR_PROJECT
echo -n "your_app_secret" | gcloud secrets create GENI_CLIENT_SECRET --data-file=- --project=YOUR_PROJECT
```

Grant the function's service account access to both secrets, then deploy:

```bash
./deploy.sh
```

Or manually:

```bash
gcloud functions deploy geni-mcp \
  --gen2 \
  --runtime=nodejs22 \
  --region=europe-west1 \
  --source=. \
  --entry-point=geniMcp \
  --trigger-http \
  --allow-unauthenticated \
  --remove-env-vars="GENI_CLIENT_ID,GENI_CLIENT_SECRET" \
  --set-secrets="GENI_CLIENT_ID=GENI_CLIENT_ID:latest,GENI_CLIENT_SECRET=GENI_CLIENT_SECRET:latest"
```

The function exposes two endpoints:
- `POST /mcp` — MCP protocol (StreamableHTTP)
- `GET /oauth/callback` — OAuth redirect handler

### Using the deployed function with Claude Code

```json
{
  "mcpServers": {
    "geni": {
      "type": "streamable-http",
      "url": "https://YOUR_FUNCTION_URL/mcp"
    }
  }
}
```

> **Authentication:** Every `POST /mcp` request must carry `Authorization: Bearer <token>`; requests without a valid token receive `401` with a `WWW-Authenticate` challenge pointing MCP clients at the built-in OAuth server. The HTTP server never falls back to `GENI_ACCESS_TOKEN` / `GENI_REFRESH_TOKEN`. Manual `get_authorization_url` / `exchange_code` tools are exposed only in stdio mode.
>
> **Firestore cleanup:** Pending OAuth sessions and authorization codes are stored in `mcp_pending_auths` and `mcp_pending_tokens` with short expirations; consider enabling a Firestore TTL policy on `expiresAt`.
>
> **Note on token persistence:** Cloud Functions are stateless. The OAuth flow issues fresh tokens per session via the built-in MCP OAuth server. `GENI_CLIENT_ID` and `GENI_CLIENT_SECRET` are loaded at runtime from Cloud Secret Manager. Set `SERVER_URL` to your function's public HTTPS URL.

## First use — OAuth flow

The first time you use the server (without pre-set tokens), ask Claude:

> "Authorize my Geni account"

Claude will:
1. Call `get_authorization_url` and give you a link
2. You visit the link in your browser and click "Allow"
3. Geni redirects to your callback URL with a `code` parameter
4. Tell Claude the code (or Claude will read it from the URL)
5. Claude calls `exchange_code` and you're authenticated

After authenticating, Claude can do things like:

> "Find all profiles named 'Johann Schmidt' born in the 1800s in Germany"

> "Show me the immediate family of profile-123456789"

> "Correct the birth date for profile-123456789 to 15 March 1847 in London, England"

> "Find duplicate profiles for profile-123456789 and merge them"

## Project structure

```
src/
  index.ts                # Stdio MCP server (local use)
  gcpFunction.ts          # GCP Cloud Functions HTTP handler
  server.ts               # Shared MCP server factory and Zod validation
  tools.ts                # MCP tool definitions and handlers
  geni-client.ts          # Geni REST API client
  oauth.ts                # OAuth 2.0 helpers and persistent FileTokenStore
  geni-oauth-provider.ts  # MCP OAuth server backed by Geni (HTTP mode)
  oauth-helper.ts         # One-off local OAuth helper (npm run auth)
  html.ts                 # Shared HTML escaping & security headers
  types.ts                # TypeScript types for Geni API
test/
  geni-mcp.test.ts        # Unit and MCP integration tests
dist/                     # Compiled output (after npm run build)
```

## Development

```bash
npm run dev         # Run with tsx (no compile step)
npm run build       # Compile TypeScript
npm run lint        # Type-check only
npm test            # Run unit & MCP integration tests
```

## License

[MIT](LICENSE)
