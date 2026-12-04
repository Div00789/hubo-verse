import { NextRequest, NextResponse } from 'next/server';
import { HubSpotWorkflowsV4Service } from '@huboverse/hubspot-sdk';
import { resolveAuthorizedPortal, mapHubSpotErrorResponse } from '@/lib/portal-api-guard';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ flowId: string }> }
) {
  const guard = resolveAuthorizedPortal(request);
  if (!guard.ok) return guard.response;

  try {
    const { flowId } = await context.params;
    const wfService = new HubSpotWorkflowsV4Service(guard.portalId);
    const parsed = await wfService.getWorkflow(flowId);

    return NextResponse.json({
      success: true,
      portalId: guard.portalId,
      flowId,
      ...parsed,
    });
  } catch (err: any) {
    return mapHubSpotErrorResponse(err, guard.portalId);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ flowId: string }> }
) {
  try {
    const { flowId } = await context.params;
    const body = await request.json();
    const guard = resolveAuthorizedPortal(request, body?.portalId);
    if (!guard.ok) return guard.response;

    const { action = 'update', workflow, expectedRevisionId, approved, isEnabled } = body;
    const wfService = new HubSpotWorkflowsV4Service(guard.portalId);
    const userId = guard.connection.connectedUser || guard.connection.connectedByUserId || 'huboverse_user';

    if (action === 'validate' || action === 'preview') {
      const current = await wfService.getWorkflow(flowId);
      const translated = wfService.translateDefinitionToV4Payload(workflow, {
        isUpdate: true,
        existingRawFlow: current.flow,
        preserveRawEnrollment: (workflow?.enrollmentTrigger?.filters || []).length === 0,
      });
      return NextResponse.json({
        success: translated.validationErrors.length === 0,
        portalId: guard.portalId,
        flowId,
        currentRevisionId: current.definition.revisionId,
        validationErrors: translated.validationErrors,
        nativeV4Payload: translated.payload,
        beforeFlow: current.flow,
        afterFlow: translated.payload,
      });
    }

    if (!approved) {
      return NextResponse.json(
        {
          success: false,
          error: 'APPROVAL_REQUIRED',
          message: 'Explicit human approval is required before modifying or activating a HubSpot workflow.',
        },
        { status: 403 }
      );
    }

    if (action === 'activate' || action === 'deactivate') {
      const result = await wfService.toggleActivation(
        flowId,
        action === 'activate' ? true : Boolean(isEnabled ?? false),
        expectedRevisionId,
        userId
      );
      if (result.conflict) {
        return NextResponse.json(
          {
            ...result,
            error: 'REVISION_CONFLICT',
            portalId: guard.portalId,
          },
          { status: 409 }
        );
      }
      return NextResponse.json({ ...result, portalId: guard.portalId });
    }

    if (!workflow) {
      return NextResponse.json(
        { success: false, error: 'MISSING_WORKFLOW', message: 'Updated workflow definition is required.' },
        { status: 400 }
      );
    }

    const result = await wfService.updateWorkflow(flowId, workflow, expectedRevisionId, userId);

    if (result.conflict) {
      return NextResponse.json(
        {
          ...result,
          error: 'REVISION_CONFLICT',
          portalId: guard.portalId,
        },
        { status: 409 }
      );
    }

    return NextResponse.json({
      ...result,
      portalId: guard.portalId,
    });
  } catch (err: any) {
    return mapHubSpotErrorResponse(err);
  }
}
