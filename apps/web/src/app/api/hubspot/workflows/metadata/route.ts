import { NextRequest, NextResponse } from 'next/server';
import { HubSpotWorkflowsV4Service } from '@huboverse/hubspot-sdk';
import { resolveAuthorizedPortal, mapHubSpotErrorResponse } from '@/lib/portal-api-guard';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const guard = resolveAuthorizedPortal(request);
  if (!guard.ok) return guard.response;

  try {
    const wfService = new HubSpotWorkflowsV4Service(guard.portalId);
    const metadata = await wfService.getPortalBuilderMetadata();

    return NextResponse.json({
      success: true,
      portalId: guard.portalId,
      metadata,
    });
  } catch (err: any) {
    return mapHubSpotErrorResponse(err, guard.portalId);
  }
}
