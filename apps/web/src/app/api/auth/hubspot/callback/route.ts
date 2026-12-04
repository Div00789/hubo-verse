import { NextRequest, NextResponse } from 'next/server';
import {
  HubSpotOAuthManager,
  registerPortalRefreshToken,
} from '@huboverse/hubspot-sdk';
import {
  saveHubSpotConnection,
  setActiveRuntimePortalId,
} from '@huboverse/database';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  const error = searchParams.get('error');
  const errorDescription = searchParams.get('error_description');

  const origin = request.nextUrl.origin;

  // Handle user cancellation or HubSpot authorization errors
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

  // Validate CSRF state
  const storedState = request.cookies.get('hubspot_oauth_state')?.value;
  if (!storedState || storedState !== state) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=Invalid+or+expired+OAuth+state+(CSRF+protection)`
    );
  }

  const clientId = process.env.HUBSPOT_CLIENT_ID;
  const clientSecret = process.env.HUBSPOT_CLIENT_SECRET;
  const isLocalhost = origin.includes('localhost') || origin.includes('127.0.0.1');
  const envRedirect = process.env.HUBSPOT_REDIRECT_URI;
  const redirectUri = isLocalhost
    ? `${origin}/api/auth/hubspot/callback`
    : envRedirect && envRedirect.includes('/api/auth/hubspot/callback')
    ? envRedirect
    : `${origin}/api/auth/hubspot/callback`;

  if (!clientId || !clientSecret) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=Server+missing+HubSpot+OAuth+credentials`
    );
  }

  try {
    const oauthManager = new HubSpotOAuthManager(clientId, clientSecret, redirectUri);
    const tokens = await oauthManager.exchangeCodeForTokens(code);
    const tokenInfo = await oauthManager.verifyTokenInfo(tokens.access_token);

    const portalId = String(tokenInfo.hub_id);
    let portalName = (tokenInfo as any).hub_name || '';
    const userEmail = tokenInfo.user || 'Authorized User';
    let uiDomain = `app.hubspot.com/reports-dashboard/${portalId}`;

    // Retrieve live account details from HubSpot Account Info API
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
      // Optional account detail enrichment
    }

    if (!portalName) {
      portalName = `HubSpot Portal #${portalId}`;
    }

    if (tokens.refresh_token) {
      registerPortalRefreshToken(
        portalId,
        tokens.refresh_token,
        tokens.access_token,
        tokens.expires_in
      );
    }

    // Save Connected Account in encrypted server-side store (no demo schema seeding!)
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

    const response = NextResponse.redirect(
      `${origin}/app?tab=portals&connected=true&portalId=${portalId}`
    );

    // Clear the state cookie
    response.cookies.delete('hubspot_oauth_state');

    // Set connected portal cookie for session routing (no tokens stored in client-readable cookies)
    response.cookies.set('active_hubspot_portal', portalId, {
      path: '/',
      sameSite: 'lax',
      httpOnly: false,
      secure: process.env.NODE_ENV === 'production',
      maxAge: 60 * 60 * 24 * 30, // 30 days
    });

    return response;
  } catch (err: any) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=${encodeURIComponent(
        err.message || 'Failed to exchange authorization code for tokens'
      )}`
    );
  }
}
