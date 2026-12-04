import { NextRequest, NextResponse } from 'next/server';
import { getWorkflowChangeAudits } from '@huboverse/database';
import { resolveAuthorizedPortal } from '@/lib/portal-api-guard';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const guard = resolveAuthorizedPortal(request);
  if (!guard.ok) return guard.response;

  const logs = getWorkflowChangeAudits(guard.portalId);
  return NextResponse.json({
    success: true,
    portalId: guard.portalId,
    logs,
  });
}
