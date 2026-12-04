import { NextRequest, NextResponse } from 'next/server';
import {
  getPortalSchemaRegistry,
  savePortalSchemaRegistry,
  getPersistentActivePortalId,
  getPersistentConnectionByPortalId,
} from '@huboverse/database';
import { HubSpotWorkflowsV4Service } from '@huboverse/hubspot-sdk';

export const dynamic = 'force-dynamic';

async function fetchAndCacheLiveSchema(portalId: string) {
  const wfService = new HubSpotWorkflowsV4Service(portalId);
  const metadata = await wfService.getPortalBuilderMetadata();
  let existingWorkflows: any[] = [];
  try {
    const wfList = await wfService.listWorkflows();
    existingWorkflows = wfList.workflows.map((w) => ({
      id: w.id,
      name: w.name,
      type: w.type,
      isEnabled: w.isEnabled,
      insertedAt: w.createdAt,
      updatedAt: w.updatedAt,
    }));
  } catch {
    // Preserve empty if automation scope unavailable
  }

  const schema = {
    portalId,
    portalName: metadata.portalName,
    refreshedAt: metadata.retrievedAt,
    properties: metadata.properties,
    pipelines: {
      deals: metadata.dealPipelines,
      tickets: metadata.ticketPipelines,
    },
    owners: metadata.owners,
    lists: metadata.lists,
    marketingEmails: metadata.marketingEmails,
    existingWorkflows,
  };

  savePortalSchemaRegistry(portalId, schema);
  return schema;
}

export async function GET(request: NextRequest) {
  try {
    const portalId = (
      request.nextUrl.searchParams.get('portalId') ||
      request.cookies.get('active_hubspot_portal')?.value ||
      getPersistentActivePortalId() ||
      ''
    ).trim();

    if (!portalId) {
      return NextResponse.json(
        { error: 'NO_PORTAL_SELECTED', message: 'No portal selected.' },
        { status: 400 }
      );
    }

    const conn = getPersistentConnectionByPortalId(portalId);
    if (!conn || conn.status !== 'CONNECTED') {
      return NextResponse.json(
        { error: 'NEEDS_REAUTH', message: `Portal #${portalId} is not connected.` },
        { status: 401 }
      );
    }

    const forceRefresh = request.nextUrl.searchParams.get('refresh') === 'true';
    const existing = getPortalSchemaRegistry(portalId);
    const hasHydratedProps = (existing.properties.contacts?.length || 0) > 0;

    if (forceRefresh || !hasHydratedProps) {
      const liveSchema = await fetchAndCacheLiveSchema(portalId);
      return NextResponse.json(liveSchema);
    }

    return NextResponse.json(existing);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const portalId = (
      body.portalId ||
      request.cookies.get('active_hubspot_portal')?.value ||
      getPersistentActivePortalId() ||
      ''
    ).trim();

    if (!portalId) {
      return NextResponse.json(
        { error: 'NO_PORTAL_SELECTED', message: 'No portal selected.' },
        { status: 400 }
      );
    }

    const refreshedSchema = await fetchAndCacheLiveSchema(portalId);

    return NextResponse.json({
      success: true,
      portalId,
      refreshedAt: refreshedSchema.refreshedAt,
      schema: refreshedSchema,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
