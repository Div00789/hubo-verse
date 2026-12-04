import { NextRequest, NextResponse } from 'next/server';
import {
  completeHubSpotOAuthConnection,
  resolveHubSpotClientCredentials,
  resolveHubSpotRedirectUri,
  resolveRequestOrigin,
} from '@/lib/hubspot-oauth-config';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  const error = searchParams.get('error');
  const errorDescription = searchParams.get('error_description');

  const origin = resolveRequestOrigin(request);

  if (error) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=${encodeURIComponent(
        errorDescription || error
      )}`
    );
  }

  if (!code) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=Missing+authorization+code`
    );
  }

  // Support both standard OAuth (hvoauth_*) and MCP PKCE (hvmcp_*) flows routed through
  // the registered callback path, as well as direct HubSpot Dev Portal test installs.
  const storedOAuthState = request.cookies.get('hubspot_oauth_state')?.value;
  const storedMcpState = request.cookies.get('hubspot_mcp_state')?.value;

  let codeVerifier: string | undefined;
  let initializeMcp = false;

  if (state?.startsWith('hvoauth_')) {
    if (!storedOAuthState || storedOAuthState !== state) {
      return NextResponse.redirect(
        `${origin}/app?tab=portals&error=Invalid+or+expired+OAuth+state+(CSRF+protection)`
      );
    }
    codeVerifier = undefined;
  } else if (state?.startsWith('hvmcp_')) {
    if (storedMcpState && storedMcpState !== state) {
      return NextResponse.redirect(
        `${origin}/app?tab=portals&error=Invalid+or+expired+OAuth+state+(CSRF+protection)`
      );
    }
    codeVerifier =
      request.cookies.get('hubspot_mcp_verifier')?.value ||
      process.env.HUBSPOT_MCP_CODE_VERIFIER;
    initializeMcp = true;
  } else {
    if (storedMcpState && state && storedMcpState !== state) {
      return NextResponse.redirect(
        `${origin}/app?tab=portals&error=Invalid+or+expired+OAuth+state+(CSRF+protection)`
      );
    }
    codeVerifier =
      request.cookies.get('hubspot_mcp_verifier')?.value ||
      process.env.HUBSPOT_MCP_CODE_VERIFIER ||
      undefined;
    initializeMcp = Boolean(codeVerifier);
  }

  const { clientId: configuredClientId, clientSecret: configuredClientSecret } =
    resolveHubSpotClientCredentials();
  const clientId =
    process.env.HUBSPOT_MCP_CLIENT_ID ||
    configuredClientId ||
    '9e468bc7-5fce-4556-b0bb-bbbeedf1b51e';
  const clientSecret =
    process.env.HUBSPOT_MCP_CLIENT_SECRET || configuredClientSecret;

  if (!clientSecret && !codeVerifier) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=Server+missing+HubSpot+OAuth+credentials`
    );
  }

  const redirectUri = resolveHubSpotRedirectUri(request, request.nextUrl.pathname);

  try {
    return await completeHubSpotOAuthConnection({
      request,
      origin,
      code,
      redirectUri,
      clientId,
      clientSecret,
      codeVerifier,
      initializeMcp,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Failed to exchange authorization code with HubSpot';
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=${encodeURIComponent(message)}`
    );
  }
}
