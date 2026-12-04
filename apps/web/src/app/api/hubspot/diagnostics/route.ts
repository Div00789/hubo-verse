import { NextRequest, NextResponse } from 'next/server';
import { HubSpotLiveDataService } from '@huboverse/hubspot-sdk';
import {
  getPersistentActivePortalId,
  getPersistentConnectionByPortalId,
} from '@huboverse/database';
import type { HubSpotDiagnosticsReport } from '@huboverse/types';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const portalIdParam = request.nextUrl.searchParams.get('portalId');
  const cookiePortalId = request.cookies.get('active_hubspot_portal')?.value;
  const persistentActive = getPersistentActivePortalId();
  const portalId = String(portalIdParam || cookiePortalId || persistentActive || '').trim();

  if (!portalId) {
    return NextResponse.json(
      {
        success: false,
        error: 'NO_PORTAL_SELECTED',
        message: 'No HubSpot portal is currently selected.',
      },
      { status: 400 }
    );
  }

  const conn = getPersistentConnectionByPortalId(portalId);
  if (!conn) {
    return NextResponse.json(
      {
        success: false,
        error: 'PORTAL_NOT_FOUND',
        message: `HubSpot portal #${portalId} is not connected.`,
      },
      { status: 404 }
    );
  }

  if (conn.status !== 'CONNECTED' || !conn.isLiveConnected) {
    const disconnectedReport: HubSpotDiagnosticsReport = {
      requestedPortalId: portalId,
      verifiedTokenHubId: null,
      identityMatch: false,
      connectionStatus: conn.status === 'NEEDS_REAUTH' ? 'NEEDS_REAUTH' : 'DISCONNECTED',
      portalName: conn.portalName || `HubSpot Portal #${portalId}`,
      authorizedUser: conn.connectedUser,
      grantedScopes: conn.installedScopes || [],
      missingRecommendedScopes: [],
      lastSuccessfulSync: conn.lastSyncedAt,
      dealPipelinesCount: null,
      ticketPipelinesCount: null,
      dealPipelinesReturned: [],
      ticketPipelinesReturned: [],
      paginationStatus: 'Not queried (connection inactive)',
      apiEndpointsUsed: [],
      errors: [`Portal #${portalId} status is ${conn.status}. Reconnect HubSpot via OAuth 2.0.`],
    };

    return NextResponse.json({
      success: false,
      error: 'NEEDS_REAUTH',
      portalId,
      diagnostics: disconnectedReport,
    });
  }

  try {
    const liveService = new HubSpotLiveDataService(portalId);
    const metrics = await liveService.getPortalMetrics();

    return NextResponse.json({
      success: true,
      portalId,
      diagnostics: metrics.diagnostics,
    });
  } catch (err: any) {
    const msg = String(err?.message || 'Diagnostics check failed');
    const isMismatch = msg.startsWith('PORTAL_IDENTITY_MISMATCH');
    const mismatchMatch = msg.match(/belongs to portal #(\d+)/);

    const failureReport: HubSpotDiagnosticsReport = {
      requestedPortalId: portalId,
      verifiedTokenHubId: mismatchMatch ? mismatchMatch[1] : null,
      identityMatch: false,
      connectionStatus: isMismatch ? 'IDENTITY_MISMATCH' : 'NEEDS_REAUTH',
      portalName: conn.portalName || `HubSpot Portal #${portalId}`,
      authorizedUser: conn.connectedUser,
      grantedScopes: conn.installedScopes || [],
      missingRecommendedScopes: [],
      lastSuccessfulSync: conn.lastSyncedAt,
      dealPipelinesCount: null,
      ticketPipelinesCount: null,
      dealPipelinesReturned: [],
      ticketPipelinesReturned: [],
      paginationStatus: 'Blocked due to token verification error',
      apiEndpointsUsed: [],
      errors: [msg],
    };

    return NextResponse.json(
      {
        success: false,
        error: isMismatch ? 'PORTAL_IDENTITY_MISMATCH' : 'NEEDS_REAUTH',
        portalId,
        diagnostics: failureReport,
      },
      { status: isMismatch ? 403 : 401 }
    );
  }
}
