import { NextRequest, NextResponse } from 'next/server';
import {
  HubSpotMcpClient,
  HubSpotOAuthManager,
  registerPortalRefreshToken,
} from '@huboverse/hubspot-sdk';
import {
  saveHubSpotConnection,
  setActiveRuntimePortalId,
} from '@huboverse/database';

const DEFAULT_CALLBACK_PATH = '/api/integrations/hubspot/mcp/callback';

/**
 * Resolves the effective request origin, honoring reverse-proxy headers
 * (e.g. Vercel, ngrok, or LAN proxies) before falling back to nextUrl.origin.
 */
export function resolveRequestOrigin(request: NextRequest): string {
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (forwardedHost) {
    const isLoopback =
      forwardedHost.startsWith('localhost') ||
      forwardedHost.startsWith('127.0.0.1') ||
      forwardedHost.startsWith('[::1]');
    const proto = forwardedProto || (isLoopback ? 'http' : 'https');
    return `${proto}://${forwardedHost}`;
  }
  return request.nextUrl.origin;
}

/**
 * Extracts the callback pathname configured in HUBSPOT_REDIRECT_URI / HUBSPOT_MCP_REDIRECT_URI
 * so both local and production origins target the registered HubSpot App callback path.
 */
export function resolveHubSpotCallbackPath(envRedirectUri?: string): string {
  const raw = (envRedirectUri || '').trim();
  if (!raw) return DEFAULT_CALLBACK_PATH;
  try {
    return new URL(raw).pathname || DEFAULT_CALLBACK_PATH;
  } catch {
    return raw.startsWith('/') ? raw : DEFAULT_CALLBACK_PATH;
  }
}

/**
 * Builds the exact redirect_uri for the active origin using the registered callback path.
 */
export function resolveHubSpotRedirectUriFromOrigin(
  origin: string,
  envRedirectUri: string | undefined =
    process.env.HUBSPOT_REDIRECT_URI || process.env.HUBSPOT_MCP_REDIRECT_URI,
  forcedCallbackPath?: string
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const callbackPath = forcedCallbackPath || resolveHubSpotCallbackPath(envRedirectUri);

  if (!forcedCallbackPath && envRedirectUri) {
    try {
      const parsed = new URL(envRedirectUri.trim());
      if (parsed.origin === cleanOrigin) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed env URI and construct from active origin + callback path
    }
  }

  return `${cleanOrigin}${callbackPath}`;
}

export function resolveHubSpotRedirectUri(
  request: NextRequest,
  forcedCallbackPath?: string
): string {
  return resolveHubSpotRedirectUriFromOrigin(
    resolveRequestOrigin(request),
    process.env.HUBSPOT_REDIRECT_URI || process.env.HUBSPOT_MCP_REDIRECT_URI,
    forcedCallbackPath
  );
}

export function resolveHubSpotClientCredentials(): {
  clientId: string;
  clientSecret: string;
} {
  return {
    clientId: (
      process.env.HUBSPOT_CLIENT_ID ||
      process.env.HUBSPOT_MCP_CLIENT_ID ||
      ''
    ).trim(),
    clientSecret: (
      process.env.HUBSPOT_CLIENT_SECRET ||
      process.env.HUBSPOT_MCP_CLIENT_SECRET ||
      ''
    ).trim(),
  };
}

export interface CompleteOAuthCallbackOptions {
  request: NextRequest;
  origin: string;
  code: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  codeVerifier?: string;
  initializeMcp?: boolean;
}

/**
 * Shared HubSpot OAuth callback completion: exchanges authorization code at /oauth/v3/token,
 * verifies hub_id via token introspection, enriches account metadata, persists encrypted tokens,
 * sets session portal cookie, and clears temporary CSRF/PKCE cookies.
 */
export async function completeHubSpotOAuthConnection({
  origin,
  code,
  redirectUri,
  clientId,
  clientSecret,
  codeVerifier,
  initializeMcp = false,
}: CompleteOAuthCallbackOptions): Promise<NextResponse> {
  const oauthManager = new HubSpotOAuthManager(clientId, clientSecret, redirectUri);
  const tokens = await oauthManager.exchangeCodeForTokens(code, codeVerifier);
  const tokenInfo = await oauthManager.verifyTokenInfo(tokens.access_token);

  const portalId = String(tokenInfo.hub_id);
  let portalName = (tokenInfo as { hub_name?: string }).hub_name || '';
  const userEmail = tokenInfo.user || 'Authorized User';
  let uiDomain = `app.hubspot.com/reports-dashboard/${portalId}`;

  try {
    const acctRes = await fetch('https://api.hubapi.com/account-info/v3/details', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (acctRes.ok) {
      const acct = await acctRes.json();
      portalName = acct.portalName || acct.companyName || portalName;
      if (acct.uiDomain) {
        uiDomain = `${acct.uiDomain}/reports-dashboard/${portalId}`;
      }
    }
  } catch {
    // Optional account metadata enrichment
  }

  if (!portalName) {
    portalName = `HubSpot Portal #${portalId}`;
  }

  if (initializeMcp) {
    const mcpClient = new HubSpotMcpClient(
      tokens.access_token,
      process.env.HUBSPOT_MCP_SERVER_URL || 'https://mcp.hubspot.com'
    );
    await mcpClient.initialize().catch(() => {});
  }

  if (tokens.refresh_token) {
    registerPortalRefreshToken(
      portalId,
      tokens.refresh_token,
      tokens.access_token,
      tokens.expires_in
    );
  }

  saveHubSpotConnection({
    id: `conn_hs_${portalId}`,
    organizationId: 'org_enterprise_01',
    portalId,
    portalName,
    hubspotDomain: uiDomain,
    installedScopes: tokenInfo.scopes || [],
    hubs: {
      Marketing: 'Professional',
      Sales: 'Enterprise',
      Service: 'Professional',
      Operations: 'Starter',
      CMS: 'Starter',
    },
    status: 'CONNECTED',
    connectedByUserId: userEmail,
    connectedUser: userEmail,
    connectedAt: new Date().toISOString(),
    lastSyncedAt: new Date().toISOString(),
    lastSuccessfulCheck: new Date().toLocaleTimeString(),
    authMethod: 'OAUTH',
    isLiveConnected: true,
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token,
    tokenExpiresAt: Date.now() + (tokens.expires_in || 1800) * 1000,
  });

  setActiveRuntimePortalId(portalId);

  const redirectSuffix = initializeMcp ? '&mcp=true' : '';
  const response = NextResponse.redirect(
    `${origin}/app?tab=portals&connected=true&portalId=${portalId}${redirectSuffix}`
  );

  response.cookies.delete('hubspot_oauth_state');
  response.cookies.delete('hubspot_mcp_state');
  response.cookies.delete('hubspot_mcp_verifier');

  response.cookies.set('active_hubspot_portal', portalId, {
    path: '/',
    sameSite: 'lax',
    httpOnly: false,
    secure: origin.startsWith('https://'),
    maxAge: 60 * 60 * 24 * 30,
  });

  return response;
}
