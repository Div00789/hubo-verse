import { NextRequest, NextResponse } from 'next/server';
import {
  getPersistentActivePortalId,
  getPersistentConnectionByPortalId,
  type PersistentConnectionRecord,
} from '@huboverse/database';

export function resolveAuthorizedPortal(
  request: NextRequest,
  explicitPortalId?: string | null
):
  | { ok: true; portalId: string; connection: PersistentConnectionRecord }
  | { ok: false; response: NextResponse } {
  const portalIdParam = explicitPortalId ?? request.nextUrl.searchParams.get('portalId');
  const cookiePortalId = request.cookies.get('active_hubspot_portal')?.value;
  const persistentActive = getPersistentActivePortalId();

  const portalId = String(portalIdParam || cookiePortalId || persistentActive || '').trim();

  if (!portalId) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'NO_PORTAL_SELECTED',
          message: 'No HubSpot portal is currently selected. Connect or select a HubSpot portal first.',
        },
        { status: 400 }
      ),
    };
  }

  const connection = getPersistentConnectionByPortalId(portalId);
  if (!connection) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'PORTAL_NOT_FOUND',
          message: `HubSpot portal #${portalId} is not connected.`,
          portalId,
        },
        { status: 404 }
      ),
    };
  }

  if (connection.status !== 'CONNECTED' || !connection.isLiveConnected) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'NEEDS_REAUTH',
          message: `HubSpot portal #${portalId} requires authentication. Please reconnect HubSpot OAuth.`,
          portalId,
        },
        { status: 401 }
      ),
    };
  }

  return { ok: true, portalId, connection };
}

export function mapHubSpotErrorResponse(err: any, portalId?: string): NextResponse {
  const msg = String(err?.message || 'Unexpected HubSpot API error');

  if (msg.startsWith('PORTAL_IDENTITY_MISMATCH')) {
    return NextResponse.json(
      {
        success: false,
        error: 'PORTAL_IDENTITY_MISMATCH',
        message: msg,
        portalId,
      },
      { status: 403 }
    );
  }

  if (msg.startsWith('PERMISSION_DENIED:')) {
    const parts = msg.split(':');
    const missingScope = parts[1] || 'automation';
    return NextResponse.json(
      {
        success: false,
        error: 'PERMISSION_DENIED',
        requiredScope: missingScope,
        message: parts.slice(2).join(':').trim() || msg,
        portalId,
      },
      { status: 403 }
    );
  }

  if (
    msg.startsWith('NO_TOKEN') ||
    msg.startsWith('TOKEN_INVALID') ||
    msg.startsWith('TOKEN_INACTIVE') ||
    msg.startsWith('NEEDS_REAUTH') ||
    msg.startsWith('NO_ACTIVE_HUBSPOT_TOKEN')
  ) {
    return NextResponse.json(
      {
        success: false,
        error: 'NEEDS_REAUTH',
        message: msg,
        portalId,
      },
      { status: 401 }
    );
  }

  if (msg.startsWith('WORKFLOW_NOT_FOUND')) {
    return NextResponse.json(
      {
        success: false,
        error: 'WORKFLOW_NOT_FOUND',
        message: msg,
        portalId,
      },
      { status: 404 }
    );
  }

  if (msg.startsWith('VALIDATION_FAILED') || msg.startsWith('UNSAFE_OVERWRITE_BLOCKED')) {
    return NextResponse.json(
      {
        success: false,
        error: msg.split(':')[0],
        message: msg,
        portalId,
      },
      { status: 400 }
    );
  }

  return NextResponse.json(
    {
      success: false,
      error: 'HUBSPOT_API_ERROR',
      message: msg,
      portalId,
    },
    { status: 500 }
  );
}
