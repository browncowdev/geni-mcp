// OAuth 2.0 helper for Geni
// Geni uses standard OAuth 2.0 Authorization Code flow.
//
// Setup:
//   1. Register your app at https://www.geni.com/platform/developer/apps
//   2. Set GENI_CLIENT_ID and GENI_CLIENT_SECRET environment variables.
//   3. Set GENI_REDIRECT_URI to your callback URL (e.g. http://localhost:3000/oauth/callback).
//
// Tokens are persisted to a local JSON file (default ~/.geni-mcp/tokens.json,
// override with GENI_TOKEN_FILE, set to "" to keep tokens in memory only) so
// authorization survives restarts. GENI_ACCESS_TOKEN / GENI_REFRESH_TOKEN env
// vars seed the store when no saved token file exists yet. For stateless/cloud
// deployments, implement TokenStore directly.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { GeniTokenResponse } from "./types.js";

/**
 * Resolve Geni origin. Set GENI_SANDBOX=true (or 1) to target sandbox.geni.com
 * for safely testing tree writes before modifying the live World Family Tree.
 */
export function getGeniOrigin(): string {
  const flag = process.env.GENI_SANDBOX?.toLowerCase();
  return flag === "true" || flag === "1"
    ? "https://sandbox.geni.com"
    : "https://www.geni.com";
}

function getGeniAuthUrl(): string {
  return `${getGeniOrigin()}/oauth/authorize`;
}

function getGeniTokenUrl(): string {
  return `${getGeniOrigin()}/oauth/token`;
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface TokenStore {
  getAccessToken(): string | undefined;
  getRefreshToken(): string | undefined;
  setTokens(access: string, refresh?: string, expiresIn?: number): void;
  /** Forget the access token (e.g. after a 401) so the next call refreshes. */
  invalidateAccessToken?(): void;
}

/** In-memory token store seeded from environment variables on startup. */
export class EnvTokenStore implements TokenStore {
  private accessToken: string | undefined;
  private refreshToken: string | undefined;
  private expiresAt: number | undefined;

  constructor() {
    this.accessToken = process.env.GENI_ACCESS_TOKEN;
    this.refreshToken = process.env.GENI_REFRESH_TOKEN;
  }

  getAccessToken(): string | undefined {
    if (this.expiresAt !== undefined && Date.now() >= this.expiresAt) {
      return undefined; // expired
    }
    return this.accessToken;
  }

  getRefreshToken(): string | undefined {
    return this.refreshToken;
  }

  setTokens(access: string, refresh?: string, expiresIn?: number): void {
    this.accessToken = access;
    if (refresh) this.refreshToken = refresh;
    this.expiresAt =
      expiresIn !== undefined ? Date.now() + (expiresIn - 60) * 1000 : undefined;
  }

  invalidateAccessToken(): void {
    this.accessToken = undefined;
    this.expiresAt = undefined;
  }
}

interface StoredTokens {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
}

/**
 * Token store persisted to a JSON file (mode 0600) so one authorization
 * outlives process restarts. Seeds from env vars when no file exists yet.
 */
export class FileTokenStore implements TokenStore {
  private accessToken: string | undefined;
  private refreshToken: string | undefined;
  private expiresAt: number | undefined;

  constructor(private readonly filePath: string) {
    this.accessToken = process.env.GENI_ACCESS_TOKEN;
    this.refreshToken = process.env.GENI_REFRESH_TOKEN;
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const saved = parsed as StoredTokens;
        // Once a token file exists, treat it as authoritative so an
        // invalidated access_token is never resurrected from env vars.
        this.accessToken =
          typeof saved.access_token === "string"
            ? saved.access_token
            : undefined;
        this.refreshToken =
          typeof saved.refresh_token === "string"
            ? saved.refresh_token
            : undefined;
        this.expiresAt =
          typeof saved.expires_at === "number" ? saved.expires_at : undefined;
      }
    } catch {
      // No file yet or unreadable: fall back to the env seed.
    }
  }

  getAccessToken(): string | undefined {
    if (this.expiresAt !== undefined && Date.now() >= this.expiresAt) {
      return undefined; // expired
    }
    return this.accessToken;
  }

  getRefreshToken(): string | undefined {
    return this.refreshToken;
  }

  setTokens(access: string, refresh?: string, expiresIn?: number): void {
    this.accessToken = access;
    if (refresh) this.refreshToken = refresh;
    this.expiresAt =
      expiresIn !== undefined ? Date.now() + (expiresIn - 60) * 1000 : undefined;
    this.save();
  }

  invalidateAccessToken(): void {
    this.accessToken = undefined;
    this.expiresAt = undefined;
    this.save();
  }

  private save(): void {
    const data: StoredTokens = {
      ...(this.accessToken !== undefined && { access_token: this.accessToken }),
      ...(this.refreshToken !== undefined && { refresh_token: this.refreshToken }),
      ...(this.expiresAt !== undefined && { expires_at: this.expiresAt }),
    };
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      writeFileSync(this.filePath, JSON.stringify(data, null, 2) + "\n", {
        mode: 0o600,
      });
      chmodSync(this.filePath, 0o600);
    } catch (err) {
      console.error(`Could not save Geni tokens to ${this.filePath}:`, err);
    }
  }
}

/** Default token file location. */
export const DEFAULT_TOKEN_FILE = join(homedir(), ".geni-mcp", "tokens.json");

/**
 * Pick the token store from the environment: a file store at GENI_TOKEN_FILE
 * (default ~/.geni-mcp/tokens.json), or the in-memory store when
 * GENI_TOKEN_FILE is explicitly set to "".
 */
export function createTokenStore(): TokenStore {
  const file = process.env.GENI_TOKEN_FILE;
  if (file === "") return new EnvTokenStore();
  return new FileTokenStore(file ?? DEFAULT_TOKEN_FILE);
}

export function getOAuthConfig(): OAuthConfig {
  const clientId = process.env.GENI_CLIENT_ID;
  const clientSecret = process.env.GENI_CLIENT_SECRET;
  const redirectUri =
    process.env.GENI_REDIRECT_URI ?? "http://localhost:3000/oauth/callback";

  if (!clientId || !clientSecret) {
    throw new Error(
      "Missing GENI_CLIENT_ID or GENI_CLIENT_SECRET environment variables. " +
        "Register your app at https://www.geni.com/platform/developer/apps"
    );
  }

  return { clientId, clientSecret, redirectUri };
}

/** Default OAuth scopes requested. Override via GENI_SCOPES env var (space-separated). */
export const DEFAULT_SCOPES = "basic offline";

function isLoopbackUrl(url: string): boolean {
  return (
    URL.canParse(url) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
  );
}

/**
 * Build the URL to redirect the user to for authorization.
 * Default scopes: basic (profile read), offline (refresh token).
 * Add "collaborate" for merge support.
 */
export function buildAuthorizationUrl(
  config: OAuthConfig,
  state?: string,
  scopes: string = process.env.GENI_SCOPES ?? DEFAULT_SCOPES
): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    scope: scopes,
  });
  // Geni's firewall answers 403 to any authorize URL containing a loopback
  // redirect_uri. Omitting it makes Geni use the app's registered Callback URL.
  if (!isLoopbackUrl(config.redirectUri)) {
    params.set("redirect_uri", config.redirectUri);
  }
  if (state) params.set("state", state);
  return `${getGeniAuthUrl()}?${params.toString()}`;
}

/**
 * Exchange an authorization code for tokens.
 */
export async function exchangeCodeForTokens(
  config: OAuthConfig,
  code: string
): Promise<GeniTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    code,
  });

  const res = await fetch(getGeniTokenUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed (${res.status}): ${text}`);
  }

  return res.json() as Promise<GeniTokenResponse>;
}

/**
 * Refresh an expired access token using the refresh token.
 */
export async function refreshAccessToken(
  config: OAuthConfig,
  refreshToken: string
): Promise<GeniTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
  });

  const res = await fetch(getGeniTokenUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token refresh failed (${res.status}): ${text}`);
  }

  return res.json() as Promise<GeniTokenResponse>;
}
