import { NextRequest, NextResponse } from 'next/server';
import { generatePkceChallenge } from '@huboverse/hubspot-sdk';
import crypto from 'crypto';
import {
  resolveHubSpotClientCredentials,
  resolveHubSpotRedirectUri,
  resolveRequestOrigin,
} from '@/lib/hubspot-oauth-config';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const { clientId: configuredClientId } = resolveHubSpotClientCredentials();
  const clientId =
    process.env.HUBSPOT_MCP_CLIENT_ID ||
    configuredClientId ||
    '9e468bc7-5fce-4556-b0bb-bbbeedf1b51e';

  const origin = resolveRequestOrigin(request);
  const redirectUri = resolveHubSpotRedirectUri(
    request,
    '/api/integrations/hubspot/mcp/callback'
  );

  // Generate cryptographically secure CSRF state
  const state = `hvmcp_${crypto.randomBytes(16).toString('hex')}`;

  // Generate PKCE code verifier and challenge (S256)
  const pkce = generatePkceChallenge();

  const scopes = [
    'crm.objects.contacts.read',
    'crm.objects.contacts.write',
    'crm.schemas.contacts.read',
    'crm.schemas.contacts.write',
    'crm.objects.deals.read',
    'crm.objects.deals.write',
    'crm.schemas.deals.read',
    'crm.objects.companies.read',
    'crm.objects.companies.write',
    'crm.objects.owners.read',
    'automation',
    'crm.lists.read',
    'crm.lists.write',
  ];

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: scopes.join(' '),
    state,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: pkce.codeChallengeMethod,
  });

  const authUrl = `https://mcp.hubspot.com/oauth/authorize/user?${params.toString()}`;

  const response = NextResponse.redirect(authUrl);

  // Store CSRF state and PKCE code_verifier in short-lived cookies
  const isHttps = origin.startsWith('https://');

  response.cookies.set('hubspot_mcp_state', state, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax',
    maxAge: 60 * 15, // 15 mins
    path: '/',
  });

  response.cookies.set('hubspot_mcp_verifier', pkce.codeVerifier, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'lax',
    maxAge: 60 * 15,
    path: '/',
  });

  return response;
}
