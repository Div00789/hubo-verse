import { NextRequest, NextResponse } from 'next/server';
import { HubSpotWorkflowsV4Service } from '@huboverse/hubspot-sdk';
import { resolveAuthorizedPortal, mapHubSpotErrorResponse } from '@/lib/portal-api-guard';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const guard = resolveAuthorizedPortal(request);
  if (!guard.ok) return guard.response;

  try {
    const wfService = new HubSpotWorkflowsV4Service(guard.portalId);
    const listResult = await wfService.listWorkflows();

    return NextResponse.json({
      success: true,
      portalId: guard.portalId,
      portalName: guard.connection.portalName,
      ...listResult,
    });
  } catch (err: any) {
    return mapHubSpotErrorResponse(err, guard.portalId);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const guard = resolveAuthorizedPortal(request, body?.portalId);
    if (!guard.ok) return guard.response;

    const { action = 'create', workflow, approved } = body;
    if (!workflow) {
      return NextResponse.json(
        { success: false, error: 'MISSING_WORKFLOW', message: 'Workflow definition is required.' },
        { status: 400 }
      );
    }

    const wfService = new HubSpotWorkflowsV4Service(guard.portalId);

    if (action === 'validate' || action === 'preview') {
      const translated = wfService.translateDefinitionToV4Payload(
        { ...workflow, isEnabled: false },
        { isUpdate: false }
      );
      return NextResponse.json({
        success: translated.validationErrors.length === 0,
        portalId: guard.portalId,
        validationErrors: translated.validationErrors,
        nativeV4Payload: translated.payload,
      });
    }

    if (!approved) {
      return NextResponse.json(
        {
          success: false,
          error: 'APPROVAL_REQUIRED',
          message: 'Explicit user confirmation is required before creating a workflow in HubSpot.',
        },
        { status: 403 }
      );
    }

    const userId = guard.connection.connectedUser || guard.connection.connectedByUserId || 'huboverse_user';
    const result = await wfService.createWorkflow(workflow, userId);

    return NextResponse.json({
      ...result,
      portalId: guard.portalId,
    });
  } catch (err: any) {
    return mapHubSpotErrorResponse(err);
  }
}
