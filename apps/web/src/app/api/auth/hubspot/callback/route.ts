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

  const storedState = request.cookies.get('hubspot_oauth_state')?.value;
  if (!storedState || storedState !== state) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=Invalid+or+expired+OAuth+state+(CSRF+protection)`
    );
  }

  const { clientId, clientSecret } = resolveHubSpotClientCredentials();
  const redirectUri = resolveHubSpotRedirectUri(request, request.nextUrl.pathname);

  if (!clientId || !clientSecret) {
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=Server+missing+HubSpot+OAuth+credentials`
    );
  }

  try {
    return await completeHubSpotOAuthConnection({
      request,
      origin,
      code,
      redirectUri,
      clientId,
      clientSecret,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Failed to exchange authorization code for tokens';
    return NextResponse.redirect(
      `${origin}/app?tab=portals&error=${encodeURIComponent(message)}`
    );
  }
}
