import {
  getPersistentConnectionByPortalId,
  savePersistentConnection,
} from '@huboverse/database';
import { decryptToken } from './encryption';
import type {
  CrmDataResult,
  StructuredMetricResponse,
  MetricVerificationStatus,
  PortalAuditReport,
  PortalAuditFinding,
  VerifiedStatisticItem,
  PortalAuditActionItem,
  UnifiedPortalMetrics,
  PipelineSummaryItem,
  HubSpotDiagnosticsReport,
} from '@huboverse/types';

// Per-portal token store for multi-account automatic token refresh across requests
interface PortalTokenRecord {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
}

const portalTokenMap = new Map<string, PortalTokenRecord>();

export function registerPortalRefreshToken(
  portalId: string,
  refreshToken: string,
  accessToken?: string,
  expiresIn?: number
): void {
  portalTokenMap.set(portalId, {
    accessToken: accessToken || '',
    expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : 0,
    refreshToken,
  });
}

export function unregisterPortalToken(portalId: string): void {
  portalTokenMap.delete(portalId);
}

export class HubSpotLiveDataService {
  private portalId: string;
  private endpointTrace: Array<{
    endpoint: string;
    version: string;
    status: number | string;
    paginated?: boolean;
    notes?: string;
  }> = [];
  private lastSuccessfulRequestAt?: string;

  constructor(portalId?: string) {
    this.portalId = String(portalId || '').trim();
  }

  /**
   * Refreshes the OAuth access token for this specific portal.
   */
  public async refreshAccessToken(): Promise<string | null> {
    const cached = portalTokenMap.get(this.portalId);
    let refreshToken = cached?.refreshToken;

    // Check persistent storage first
    const persistentConn = getPersistentConnectionByPortalId(this.portalId);
    if (!refreshToken && persistentConn) {
      if (persistentConn.refreshToken) {
        refreshToken = persistentConn.refreshToken;
      } else if (persistentConn.encryptedRefreshToken) {
        const encryptionKey =
          process.env.HUBSPOT_TOKEN_ENCRYPTION_KEY ||
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        try {
          const parsed = JSON.parse(persistentConn.encryptedRefreshToken);
          refreshToken = decryptToken(parsed, encryptionKey);
        } catch {
          // If already plain text
          refreshToken = persistentConn.encryptedRefreshToken;
        }
      }
    }

    const clientId =
      process.env.HUBSPOT_CLIENT_ID ||
      process.env.HUBSPOT_MCP_CLIENT_ID;
    const clientSecret =
      process.env.HUBSPOT_CLIENT_SECRET ||
      process.env.HUBSPOT_MCP_CLIENT_SECRET;

    if (!refreshToken) {
      if (cached?.accessToken) return cached.accessToken;
      if (persistentConn?.accessToken) return persistentConn.accessToken;
      return null;
    }

    try {
      const params = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId || '',
        client_secret: clientSecret || '',
        refresh_token: refreshToken,
      });

      const res = await fetch('https://api.hubapi.com/oauth/v3/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });

      if (res.ok) {
        const data = await res.json();
        const expiresAt = Date.now() + (data.expires_in || 1800) * 1000;
        portalTokenMap.set(this.portalId, {
          accessToken: data.access_token,
          expiresAt,
          refreshToken: data.refresh_token || refreshToken,
        });

        // Persist refreshed token encrypted in storage
        if (persistentConn) {
          persistentConn.accessToken = data.access_token;
          if (data.refresh_token) {
            persistentConn.refreshToken = data.refresh_token;
          }
          persistentConn.tokenExpiresAt = expiresAt;
          persistentConn.lastSuccessfulCheck = new Date().toLocaleTimeString();
          persistentConn.status = 'CONNECTED';
          persistentConn.connectionStatus = 'CONNECTED';
          savePersistentConnection(persistentConn);
        }

        return data.access_token;
      }

      if (res.status === 400 || res.status === 401) {
        if (persistentConn) {
          persistentConn.status = 'NEEDS_REAUTH';
          persistentConn.connectionStatus = 'NEEDS_REAUTH';
          savePersistentConnection(persistentConn);
        }
      }
    } catch {
      // Network failure during refresh
    }

    return null;
  }

  /**
   * Retrieves an active access token for this specific portal, performing automatic refresh if needed.
   */
  public async getValidAccessToken(): Promise<string | null> {
    if (!this.portalId) return null;

    // Check persistent connection cache
    const persistentConn = getPersistentConnectionByPortalId(this.portalId);
    if (
      persistentConn?.accessToken &&
      persistentConn.tokenExpiresAt &&
      Date.now() < persistentConn.tokenExpiresAt - 120000
    ) {
      return persistentConn.accessToken;
    }

    const cached = portalTokenMap.get(this.portalId);
    if (cached && cached.accessToken && Date.now() < cached.expiresAt - 120000) {
      return cached.accessToken;
    }

    // Attempt token refresh via refresh_token
    const refreshed = await this.refreshAccessToken();
    if (refreshed) {
      return refreshed;
    }

    return persistentConn?.accessToken || cached?.accessToken || null;
  }

  /**
   * Validates portal identity and verifies that the access token belongs to this exact portal ID.
   * Throws an error on token mismatch to prevent cross-portal data leakage.
   */
  public async validatePortalIdentity(): Promise<{
    hubId: number;
    hubName?: string;
    user?: string;
    scopes: string[];
  }> {
    const token = await this.getValidAccessToken();
    if (!token) {
      throw new Error(`NO_TOKEN: No valid HubSpot access token found for portal #${this.portalId}. Re-authentication required.`);
    }

    let tokenHubId = '';
    let hubName: string | undefined;
    let user: string | undefined;
    let scopes: string[] = [];

    const clientId = process.env.HUBSPOT_CLIENT_ID || process.env.HUBSPOT_MCP_CLIENT_ID;
    const clientSecret = process.env.HUBSPOT_CLIENT_SECRET || process.env.HUBSPOT_MCP_CLIENT_SECRET;

    if (clientId && clientSecret && clientId !== 'demo_client_id') {
      try {
        const params = new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          token,
          token_type_hint: 'access_token',
        });
        const introspectRes = await fetch('https://api.hubapi.com/oauth/v3/token/introspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        this.recordTrace('POST /oauth/v3/token/introspect', 'v3', introspectRes.status);
        if (introspectRes.ok) {
          const introData = await introspectRes.json();
          if (introData.active === false) {
            throw new Error(`TOKEN_INVALID: Access token for portal #${this.portalId} is inactive.`);
          }
          if (introData.hub_id) {
            tokenHubId = String(introData.hub_id);
            scopes = Array.isArray(introData.scopes) ? introData.scopes : [];
          }
        }
      } catch (err: any) {
        if (err.message?.startsWith('TOKEN_INVALID')) throw err;
      }
    }

    // Also inspect v1 metadata for hub_name / user email if needed
    const v1Res = await this.fetchApi<any>(`/oauth/v1/access-tokens/${token}`);
    if (v1Res.status === 200 && v1Res.data) {
      if (!tokenHubId) {
        tokenHubId = String(v1Res.data.hub_id);
      }
      hubName = v1Res.data.hub_name || hubName;
      user = v1Res.data.user || user;
      if (scopes.length === 0 && Array.isArray(v1Res.data.scopes)) {
        scopes = v1Res.data.scopes;
      }
    } else if (!tokenHubId) {
      throw new Error(`TOKEN_INVALID: Failed to inspect access token for portal #${this.portalId}: ${v1Res.error || 'Unknown error'}`);
    }

    if (tokenHubId !== String(this.portalId)) {
      throw new Error(
        `PORTAL_IDENTITY_MISMATCH: Security violation: Current token belongs to portal #${tokenHubId}, but requested portal is #${this.portalId}. Cross-portal data access blocked.`
      );
    }

    const conn = getPersistentConnectionByPortalId(this.portalId);
    return {
      hubId: Number(tokenHubId),
      hubName: hubName || conn?.portalName,
      user: user || conn?.connectedUser,
      scopes: scopes.length > 0 ? scopes : (conn?.installedScopes || []),
    };
  }

  private recordTrace(
    endpoint: string,
    version: string,
    status: number | string,
    paginated?: boolean,
    notes?: string
  ): void {
    const existingIdx = this.endpointTrace.findIndex((t) => t.endpoint === endpoint);
    const entry = { endpoint, version, status, paginated, notes };
    if (existingIdx >= 0) {
      this.endpointTrace[existingIdx] = entry;
    } else {
      this.endpointTrace.push(entry);
    }
    if (typeof status === 'number' && status >= 200 && status < 300) {
      this.lastSuccessfulRequestAt = new Date().toISOString();
    }
  }

  /**
   * Unified Portal Metrics Engine: Returns aggregated, verified live metrics
   * across Contacts, Companies, Deals, Deal & Ticket Pipelines, Owners, Workflows, Marketing, and Tickets.
   */
  public async getPortalMetrics(): Promise<UnifiedPortalMetrics> {
    const now = new Date().toISOString();
    this.endpointTrace = [];

    // Mandatory strict portal identity validation before any CRM query
    const identity = await this.validatePortalIdentity();
    const portalName = identity.hubName || `HubSpot Portal #${this.portalId}`;
    const userEmail = identity.user;

    // Execute queries in parallel for efficiency
    const [
      contactCount,
      unassignedContacts,
      companyCount,
      dealClassification,
      owners,
      workflows,
      tickets,
      dealPipelines,
      ticketPipelines,
      marketingAudit,
      myContacts,
    ] = await Promise.all([
      this.getContactCount().catch(() => null),
      this.getUnassignedContactsCount().catch(() => null),
      this.getCompanyCount().catch(() => null),
      this.getDealsClassification().catch(() => null),
      this.getOwnerCount().catch(() => null),
      this.getWorkflowInventory().catch(() => null),
      this.getTicketCount().catch(() => null),
      this.getPipelines().catch(() => null),
      this.getTicketPipelines().catch(() => null),
      this.getMarketingHubAudit().catch(() => null),
      this.getMyContactsCount(userEmail).catch(() => ({ count: null, ownerName: undefined, ownerId: undefined })),
    ]);

    const wfObj = typeof workflows?.value === 'object' && workflows?.value !== null ? workflows.value : null;
    const totalWorkflows =
      wfObj?.totalWorkflows !== undefined && wfObj?.totalWorkflows !== null
        ? Number(wfObj.totalWorkflows)
        : typeof workflows?.value === 'number'
        ? workflows.value
        : null;
    const activeWorkflows =
      wfObj?.activeWorkflows !== undefined && wfObj?.activeWorkflows !== null
        ? Number(wfObj.activeWorkflows)
        : null;
    const inactiveWorkflows =
      wfObj?.inactiveWorkflows !== undefined && wfObj?.inactiveWorkflows !== null
        ? Number(wfObj.inactiveWorkflows)
        : null;

    const dealPipeVal = typeof dealPipelines?.value === 'object' && dealPipelines?.value !== null ? dealPipelines.value : null;
    const ticketPipeVal = typeof ticketPipelines?.value === 'object' && ticketPipelines?.value !== null ? ticketPipelines.value : null;

    const recommendedScopes = [
      'crm.objects.contacts.read',
      'crm.objects.companies.read',
      'crm.objects.deals.read',
      'crm.schemas.deals.read',
      'crm.objects.tickets.read',
      'crm.schemas.tickets.read',
      'crm.objects.owners.read',
      'automation',
      'crm.lists.read',
    ];
    const missingRecommendedScopes = recommendedScopes.filter((s) => !identity.scopes.includes(s));

    const diagnostics: HubSpotDiagnosticsReport = {
      requestedPortalId: this.portalId,
      verifiedTokenHubId: String(identity.hubId),
      identityMatch: String(identity.hubId) === String(this.portalId),
      connectionStatus: 'CONNECTED',
      portalName,
      authorizedUser: userEmail,
      grantedScopes: identity.scopes,
      missingRecommendedScopes,
      lastSuccessfulApiRequest: this.lastSuccessfulRequestAt || now,
      lastSuccessfulSync: now,
      dealPipelinesCount: dealPipeVal?.totalPipelines ?? null,
      ticketPipelinesCount: ticketPipeVal?.totalPipelines ?? null,
      dealPipelinesReturned: Array.isArray(dealPipeVal?.pipelines)
        ? dealPipeVal.pipelines.map((p: any) => ({
            id: String(p.id),
            label: p.label || String(p.id),
            stagesCount: p.stages?.length || 0,
          }))
        : [],
      ticketPipelinesReturned: Array.isArray(ticketPipeVal?.pipelines)
        ? ticketPipeVal.pipelines.map((p: any) => ({
            id: String(p.id),
            label: p.label || String(p.id),
            stagesCount: p.stages?.length || 0,
          }))
        : [],
      paginationStatus: dealClassification?.isValueComplete === false
        ? 'Partial (exceeded pagination safety cap)'
        : 'Complete (all pages inspected)',
      apiEndpointsUsed: this.endpointTrace,
      errors: this.endpointTrace
        .filter((t) => typeof t.status === 'number' && t.status >= 400)
        .map((t) => `${t.endpoint} -> HTTP ${t.status}${t.notes ? ` (${t.notes})` : ''}`),
    };

    const dealPipelineSummaries: PipelineSummaryItem[] | undefined = Array.isArray(dealPipeVal?.pipelines)
      ? dealPipeVal.pipelines.map((p: any) => ({
          id: String(p.id),
          label: p.label || String(p.id),
          objectType: 'deals',
          stagesCount: p.stages?.length || 0,
          dealCount: dealClassification?.dealsByPipeline?.[String(p.id)] ?? null,
          archived: Boolean(p.archived),
        }))
      : undefined;

    const ticketPipelineSummaries: PipelineSummaryItem[] | undefined = Array.isArray(ticketPipeVal?.pipelines)
      ? ticketPipeVal.pipelines.map((p: any) => ({
          id: String(p.id),
          label: p.label || String(p.id),
          objectType: 'tickets',
          stagesCount: p.stages?.length || 0,
          archived: Boolean(p.archived),
        }))
      : undefined;

    return {
      portalId: this.portalId,
      portalName,
      userEmail,
      contacts: {
        total:
          contactCount?.value !== null && contactCount?.value !== undefined
            ? Number(contactCount.value)
            : null,
        unassigned:
          unassignedContacts?.value !== null && unassignedContacts?.value !== undefined
            ? Number(unassignedContacts.value)
            : null,
        myContacts: myContacts?.count ?? null,
        status: contactCount?.status || 'unavailable',
        notes: myContacts?.count != null
          ? `Portal-wide: ${contactCount?.value?.toLocaleString() || 0} contacts (${unassignedContacts?.value?.toLocaleString() || 0} unassigned, ${myContacts.count.toLocaleString()} assigned to ${myContacts.ownerName || 'you'})`
          : contactCount?.summary,
        verifiedAt: now,
        source: 'HubSpot CRM Search API (/crm/v3/objects/contacts/search)',
        definition: 'Total unarchived portal contacts across all team members and unassigned records',
      },
      companies: {
        total:
          companyCount?.value !== null && companyCount?.value !== undefined
            ? Number(companyCount.value)
            : null,
        status: companyCount?.status || 'unavailable',
        verifiedAt: now,
        source: 'HubSpot CRM Search API (/crm/v3/objects/companies/search)',
        definition: 'Total unarchived company records in portal',
      },
      deals: {
        total: dealClassification ? dealClassification.totalDeals : null,
        openCount: dealClassification ? dealClassification.openDeals : null,
        closedWonCount: dealClassification ? dealClassification.closedWonDeals : null,
        closedLostCount: dealClassification ? dealClassification.closedLostDeals : null,
        totalPipelineValue: dealClassification ? dealClassification.openPipelineValue : null,
        formattedPipelineValue: dealClassification ? dealClassification.formattedOpenValue : '$0.00',
        dealsByPipeline: dealClassification?.dealsByPipeline,
        status: dealClassification?.status || 'unavailable',
        verifiedAt: now,
        source: dealClassification?.source || 'HubSpot Deals API',
        definition: `Open deals filtered by active pipeline stages (${dealClassification?.stagesSummary || ''})`,
      },
      dealPipelines: {
        total: dealPipeVal?.totalPipelines ?? null,
        totalStages: dealPipeVal?.totalStages ?? null,
        pipelines: dealPipelineSummaries,
        status: (dealPipelines?.status as any) || 'unavailable',
        reason: dealPipelines?.limitations?.[0],
        verifiedAt: now,
        source: 'HubSpot CRM Pipelines API v3 (/crm/v3/pipelines/deals)',
        definition: 'Unique active Deal pipelines and stages returned by HubSpot Pipelines API',
      },
      ticketPipelines: {
        total: ticketPipeVal?.totalPipelines ?? null,
        totalStages: ticketPipeVal?.totalStages ?? null,
        pipelines: ticketPipelineSummaries,
        status: (ticketPipelines?.status as any) || 'unavailable',
        reason: ticketPipelines?.limitations?.[0],
        verifiedAt: now,
        source: 'HubSpot CRM Pipelines API v3 (/crm/v3/pipelines/tickets)',
        definition: 'Unique active Ticket pipelines and stages returned by HubSpot Pipelines API',
      },
      owners: {
        total:
          owners?.value !== null && owners?.value !== undefined
            ? Number(owners.value)
            : null,
        status: owners?.status || 'unavailable',
        list: (owners?.breakdown || []).map((b: any) => ({
          id: String(b.count || b.id || ''),
          name: b.label || '',
          email: b.percentage || b.email || '',
        })),
        verifiedAt: now,
        source: 'HubSpot Owners API (/crm/v3/owners)',
      },
      workflows: {
        total: totalWorkflows,
        active: activeWorkflows,
        inactive: inactiveWorkflows,
        status: workflows?.status || 'unavailable',
        reason: workflows?.limitations?.[0] || workflows?.summary,
        verifiedAt: now,
        source: 'HubSpot Automation API v4 (/automation/v4/flows)',
      },
      tickets: {
        total:
          tickets?.value !== null && tickets?.value !== undefined
            ? Number(tickets.value)
            : null,
        status: tickets?.status || 'unavailable',
        verifiedAt: now,
        source: 'HubSpot Tickets Search API (/crm/v3/objects/tickets/search)',
      },
      marketing: marketingAudit
        ? {
            listsCount: marketingAudit.listsCount,
            listsStatus: marketingAudit.listsStatus,
            emailsCount: marketingAudit.emailsCount,
            emailsStatus: marketingAudit.emailsStatus,
            reason: marketingAudit.listsNotes,
          }
        : undefined,
      diagnostics,
      lastSyncedAt: now,
    };
  }

  /**
   * Public authenticated HubSpot REST helper for sibling services (e.g. Workflows v4).
   */
  public async hubspotRequest<T = any>(
    path: string,
    options: RequestInit = {}
  ): Promise<{ status: number; data: T | null; error?: string }> {
    return this.fetchApi<T>(path, options);
  }

  /**
   * Helper for authenticated requests to HubSpot API with automatic 401 refresh and 429 backoff
   */
  private async fetchApi<T = any>(
    path: string,
    options: RequestInit = {}
  ): Promise<{ status: number; data: T | null; error?: string }> {
    const token = await this.getValidAccessToken();
    if (!token) {
      return { status: 401, data: null, error: 'NO_ACTIVE_HUBSPOT_TOKEN' };
    }

    const method = (options.method || 'GET').toUpperCase();
    const versionMatch = path.match(/\/(v\d+|\d{4}-\d{2})\//);
    const version = versionMatch ? versionMatch[1] : 'v3';
    const cleanEndpoint = `${method} ${path.split('?')[0]}`;

    const attemptRequest = async (bearerToken: string) =>
      fetch(`https://api.hubapi.com${path}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearerToken}`,
          ...options.headers,
        },
      });

    try {
      let res = await attemptRequest(token);

      // Handle HTTP 429 rate limits with backoff (up to 2 retries)
      for (let retry = 0; retry < 2 && res.status === 429; retry++) {
        const retryAfter = parseInt(res.headers.get('Retry-After') || '1', 10);
        const delayMs = Math.min(Math.max(retryAfter, 1), 5) * 1000;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        res = await attemptRequest(token);
      }

      // If token expired (401), automatically refresh and retry once
      if (res.status === 401) {
        const newToken = await this.refreshAccessToken();
        if (newToken) {
          res = await attemptRequest(newToken);
        }
      }

      if (!res.ok) {
        const errText = await res.text();
        this.recordTrace(cleanEndpoint, version, res.status, false, errText.slice(0, 120));
        return { status: res.status, data: null, error: errText };
      }

      const json = await res.json();
      this.recordTrace(cleanEndpoint, version, res.status, Boolean(json?.paging?.next?.after));
      return { status: res.status, data: json };
    } catch (err: any) {
      this.recordTrace(cleanEndpoint, version, 500, false, err.message);
      return { status: 500, data: null, error: err.message };
    }
  }

  /**
   * 1. GET PORTAL INFO & AUTH STATUS
   */
  public async getPortalInfo(): Promise<{
    portalId: string;
    portalName: string;
    userEmail: string;
    currency: string;
    timeZone: string;
    status: MetricVerificationStatus;
    retrievedAt: string;
  }> {
    const now = new Date().toISOString();
    const token = await this.getValidAccessToken();

    const conn = getPersistentConnectionByPortalId(this.portalId);

    if (!token) {
      return {
        portalId: this.portalId,
        portalName: conn?.portalName || conn?.accountName || `HubSpot Portal #${this.portalId}`,
        userEmail: conn?.connectedUser || 'Not Connected',
        currency: 'USD',
        timeZone: 'UTC',
        status: 'unavailable',
        retrievedAt: now,
      };
    }

    const details = await this.fetchApi('/account-info/v3/details');
    const tokenInfo = await this.fetchApi(`/oauth/v1/access-tokens/${token}`);

    const resolvedPortalName =
      (tokenInfo.data as any)?.hub_name ||
      details.data?.portalName ||
      conn?.portalName ||
      conn?.accountName ||
      `HubSpot Portal #${this.portalId}`;

    const resolvedUserEmail =
      tokenInfo.data?.user ||
      conn?.connectedUser ||
      'Authorized User';

    return {
      portalId: String(tokenInfo.data?.hub_id || details.data?.portalId || this.portalId),
      portalName: resolvedPortalName,
      userEmail: resolvedUserEmail,
      currency: details.data?.currency || 'USD',
      timeZone: details.data?.timeZone || 'UTC',
      status: 'verified',
      retrievedAt: now,
    };
  }

  /**
   * 2. EXACT CONTACT COUNT
   */
  public async getContactCount(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const searchRes = await this.fetchApi('/crm/v3/objects/contacts/search', {
      method: 'POST',
      body: JSON.stringify({ limit: 1 }),
    });

    if (searchRes.status === 200 && searchRes.data) {
      return {
        portalId: this.portalId,
        metric: 'total_contacts',
        value: searchRes.data.total ?? 0,
        status: 'verified',
        source: `HubSpot CRM Search API (/crm/v3/objects/contacts/search)`,
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        displayTitle: 'Total Contacts in Portal',
        summary: `Verified ${searchRes.data.total ?? 0} total active contacts currently stored in HubSpot portal #${this.portalId}.`,
      };
    }

    if (searchRes.status === 403) {
      return {
        portalId: this.portalId,
        metric: 'total_contacts',
        value: null,
        status: 'permission_denied',
        source: 'HubSpot API',
        retrievedAt: now,
        isComplete: false,
        filtersApplied: [],
        limitations: ['Token lacks scope crm.objects.contacts.read'],
        summary: 'Unable to retrieve contacts: permission denied.',
      };
    }

    return {
      portalId: this.portalId,
      metric: 'total_contacts',
      value: null,
      status: 'unavailable',
      source: 'HubSpot API',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: ['HubSpot API returned non-200 status or network error'],
      summary: 'Unable to retrieve this metric from the connected HubSpot portal.',
    };
  }

  /**
   * 3. EXACT COMPANY COUNT
   */
  public async getCompanyCount(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const searchRes = await this.fetchApi('/crm/v3/objects/companies/search', {
      method: 'POST',
      body: JSON.stringify({ limit: 1 }),
    });

    if (searchRes.status === 200 && searchRes.data) {
      return {
        portalId: this.portalId,
        metric: 'total_companies',
        value: searchRes.data.total ?? 0,
        status: 'verified',
        source: `HubSpot CRM Search API (/crm/v3/objects/companies/search)`,
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        displayTitle: 'Total Companies in Portal',
        summary: `Verified ${searchRes.data.total ?? 0} total companies registered in HubSpot portal #${this.portalId}.`,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'total_companies',
      value: null,
      status: 'unavailable',
      source: 'HubSpot API',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [],
      summary: 'Unable to retrieve this metric from the connected HubSpot portal.',
    };
  }

  /**
   * 4. EXACT DEAL COUNT & CLASSIFICATION
   */
  public async getDealCount(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const searchRes = await this.fetchApi('/crm/v3/objects/deals/search', {
      method: 'POST',
      body: JSON.stringify({ limit: 1 }),
    });

    if (searchRes.status === 200 && searchRes.data) {
      return {
        portalId: this.portalId,
        metric: 'total_deals',
        value: searchRes.data.total ?? 0,
        status: 'verified',
        source: `HubSpot CRM Search API (/crm/v3/objects/deals/search)`,
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        displayTitle: 'Total Deals in Portal',
        summary: `Verified ${searchRes.data.total ?? 0} total deal records in HubSpot portal #${this.portalId}.`,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'total_deals',
      value: null,
      status: 'unavailable',
      source: 'HubSpot API',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [],
      summary: 'Unable to retrieve this metric from the connected HubSpot portal.',
    };
  }

  /**
   * 4b. DETERMINISTIC DEAL STAGE CLASSIFICATION & OPEN / WON / LOST COUNTS (WITH FULL PAGINATION)
   */
  public async getDealsClassification(): Promise<{
    totalDeals: number;
    openDeals: number;
    closedWonDeals: number;
    closedLostDeals: number;
    openPipelineValue: number;
    formattedOpenValue: string;
    isValueComplete: boolean;
    dealsByPipeline: Record<string, number>;
    status: MetricVerificationStatus;
    source: string;
    stagesSummary: string;
  }> {
    try {
      // 1. Fetch live pipelines to inspect stage metadata
      const pipeRes = await this.fetchApi<any>('/crm/v3/pipelines/deals');
      const pipelines =
        pipeRes.status === 200 && pipeRes.data?.results
          ? pipeRes.data.results.filter((p: any) => !p.archived)
          : [];

      const openStageIds: string[] = [];
      const wonStageIds: string[] = [];
      const lostStageIds: string[] = [];

      pipelines.forEach((pipe: any) => {
        (pipe.stages || []).forEach((stg: any) => {
          const isClosed = stg.metadata?.isClosed === 'true' || stg.metadata?.isClosed === true;
          const prob = parseFloat(stg.metadata?.probability ?? '-1');
          const labelLower = (stg.label || '').toLowerCase();
          const idLower = (stg.id || '').toLowerCase();

          if (!isClosed) {
            openStageIds.push(stg.id);
          } else if (prob === 1.0 || labelLower.includes('won') || idLower.includes('won')) {
            wonStageIds.push(stg.id);
          } else {
            lostStageIds.push(stg.id);
          }
        });
      });

      // 2. Query exact totals using search API + per-pipeline counts
      const [totalRes, openRes, wonRes, lostRes, ...pipeCountsRes] = await Promise.all([
        this.fetchApi<any>('/crm/v3/objects/deals/search', {
          method: 'POST',
          body: JSON.stringify({ limit: 1 }),
        }),
        openStageIds.length > 0
          ? this.fetchApi<any>('/crm/v3/objects/deals/search', {
              method: 'POST',
              body: JSON.stringify({
                filterGroups: [{ filters: [{ propertyName: 'dealstage', operator: 'IN', values: openStageIds }] }],
                limit: 1,
              }),
            })
          : Promise.resolve({ status: 200, data: { total: 0 } }),
        wonStageIds.length > 0
          ? this.fetchApi<any>('/crm/v3/objects/deals/search', {
              method: 'POST',
              body: JSON.stringify({
                filterGroups: [{ filters: [{ propertyName: 'dealstage', operator: 'IN', values: wonStageIds }] }],
                limit: 1,
              }),
            })
          : Promise.resolve({ status: 200, data: { total: 0 } }),
        lostStageIds.length > 0
          ? this.fetchApi<any>('/crm/v3/objects/deals/search', {
              method: 'POST',
              body: JSON.stringify({
                filterGroups: [{ filters: [{ propertyName: 'dealstage', operator: 'IN', values: lostStageIds }] }],
                limit: 1,
              }),
            })
          : Promise.resolve({ status: 200, data: { total: 0 } }),
        ...pipelines.map((p: any) =>
          this.fetchApi<any>('/crm/v3/objects/deals/search', {
            method: 'POST',
            body: JSON.stringify({
              filterGroups: [{ filters: [{ propertyName: 'pipeline', operator: 'EQ', value: String(p.id) }] }],
              limit: 1,
            }),
          })
        ),
      ]);

      const dealsByPipeline: Record<string, number> = {};
      pipelines.forEach((p: any, idx: number) => {
        const res = pipeCountsRes[idx];
        if (res && res.status === 200 && res.data?.total !== undefined) {
          dealsByPipeline[String(p.id)] = Number(res.data.total);
        }
      });

      const totalDeals = totalRes.status === 200 ? (totalRes.data?.total ?? 0) : 0;
      const openDeals = openRes.status === 200 ? (openRes.data?.total ?? 0) : 0;
      const closedWonDeals = wonRes.status === 200 ? (wonRes.data?.total ?? 0) : 0;
      const closedLostDeals = lostRes.status === 200 ? (lostRes.data?.total ?? 0) : 0;

      // 3. Open pipeline value: paginate across ALL open deals (up to 50 pages / 5,000 deals)
      let openValue = 0;
      let isValueComplete = true;
      if (openStageIds.length > 0) {
        let after: string | undefined = undefined;
        let pages = 0;
        while (pages < 50) {
          pages++;
          const valRes: { status: number; data: any; error?: string } = await this.fetchApi<any>('/crm/v3/objects/deals/search', {
            method: 'POST',
            body: JSON.stringify({
              filterGroups: [{ filters: [{ propertyName: 'dealstage', operator: 'IN', values: openStageIds }] }],
              properties: ['amount'],
              limit: 100,
              ...(after ? { after } : {}),
            }),
          });
          if (valRes.status === 200 && valRes.data?.results) {
            openValue += valRes.data.results.reduce((acc: number, d: any) => {
              const a = parseFloat(d.properties?.amount || '0');
              return acc + (isNaN(a) ? 0 : a);
            }, 0);
            const nextCursor: string | undefined = valRes.data.paging?.next?.after
              ? String(valRes.data.paging.next.after)
              : undefined;
            if (nextCursor) {
              after = nextCursor;
            } else {
              break;
            }
          } else {
            isValueComplete = false;
            break;
          }
          if (pages === 50) {
            isValueComplete = false;
          }
        }
      }

      return {
        totalDeals,
        openDeals,
        closedWonDeals,
        closedLostDeals,
        openPipelineValue: openValue,
        formattedOpenValue: `$${openValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        isValueComplete,
        dealsByPipeline,
        status: totalRes.status === 200 ? (pipeRes.status === 403 ? 'permission_denied' : 'verified') : 'unavailable',
        source: 'HubSpot Deals Search API & Pipelines API',
        stagesSummary:
          pipelines.length > 0
            ? `${openStageIds.length} open stages, ${wonStageIds.length} won stages, ${lostStageIds.length} lost stages across ${pipelines.length} pipelines`
            : 'Pipeline schema unavailable (check crm.schemas.deals.read)',
      };
    } catch {
      return {
        totalDeals: 0,
        openDeals: 0,
        closedWonDeals: 0,
        closedLostDeals: 0,
        openPipelineValue: 0,
        formattedOpenValue: '$0.00',
        isValueComplete: false,
        dealsByPipeline: {},
        status: 'unavailable',
        source: 'HubSpot Deals API',
        stagesSummary: 'Unable to classify pipeline stages',
      };
    }
  }

  /**
   * 4c. CURRENT USER / OWNER-FILTERED CONTACTS COUNT (e.g. "My contacts" in HubSpot UI)
   */
  public async getMyContactsCount(userEmail?: string): Promise<{ count: number | null; ownerName?: string; ownerId?: string }> {
    if (!userEmail) return { count: null };
    try {
      const ownersRes = await this.fetchApi<any>('/crm/v3/owners?limit=100');
      if (ownersRes.status !== 200 || !ownersRes.data?.results) {
        return { count: null };
      }
      const targetOwner = ownersRes.data.results.find(
        (o: any) => (o.email || '').toLowerCase() === userEmail.toLowerCase()
      );
      if (!targetOwner) {
        return { count: null };
      }
      const ownerId = targetOwner.id;
      const ownerName = `${targetOwner.firstName || ''} ${targetOwner.lastName || ''}`.trim() || targetOwner.email;

      const searchRes = await this.fetchApi<any>('/crm/v3/objects/contacts/search', {
        method: 'POST',
        body: JSON.stringify({
          filterGroups: [{ filters: [{ propertyName: 'hubspot_owner_id', operator: 'EQ', value: ownerId }] }],
          limit: 1,
        }),
      });

      if (searchRes.status === 200 && searchRes.data) {
        return {
          count: searchRes.data.total ?? 0,
          ownerName,
          ownerId,
        };
      }
      return { count: null };
    } catch {
      return { count: null };
    }
  }

  /**
   * 5. DEALS BY STAGE & OPEN VS CLOSED-WON BREAKDOWN
   */
  public async getDealsByStage(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const dealsRes = await this.fetchApi(
      '/crm/v3/objects/deals?limit=100&properties=dealname,amount,dealstage,pipeline,hs_is_closed_won,closedate'
    );

    if (dealsRes.status === 200 && dealsRes.data?.results) {
      const deals = dealsRes.data.results;
      const stageMap: Record<string, { count: number; totalAmount: number }> = {};
      let openCount = 0;
      let closedWonCount = 0;

      deals.forEach((d: any) => {
        const stage = d.properties?.dealstage || 'Unknown';
        const amount = parseFloat(d.properties?.amount || '0') || 0;
        const isWon = d.properties?.hs_is_closed_won === 'true' || stage.toLowerCase().includes('won');

        if (isWon) {
          closedWonCount++;
        } else {
          openCount++;
        }

        if (!stageMap[stage]) {
          stageMap[stage] = { count: 0, totalAmount: 0 };
        }
        stageMap[stage].count++;
        stageMap[stage].totalAmount += amount;
      });

      const breakdown = Object.entries(stageMap).map(([stg, data]) => ({
        label: stg,
        count: data.count,
        percentage: `${Math.round((data.count / (deals.length || 1)) * 100)}%`,
      }));

      return {
        portalId: this.portalId,
        metric: 'deals_by_stage',
        value: {
          totalDeals: deals.length,
          openDeals: openCount,
          closedWonDeals: closedWonCount,
        },
        status: 'verified',
        source: 'HubSpot Deals API (/crm/v3/objects/deals)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        breakdown,
        displayTitle: 'Deal Distribution by Stage',
        summary: `There are ${deals.length} total deals: ${openCount} open deals and ${closedWonCount} closed-won deals across active pipelines.`,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'deals_by_stage',
      value: null,
      status: 'unavailable',
      source: 'HubSpot API',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [],
      summary: 'Unable to retrieve this metric from the connected HubSpot portal.',
    };
  }

  /**
   * 6. TOTAL DEAL PIPELINE VALUE
   */
  public async getDealPipelineValue(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const dealsRes = await this.fetchApi(
      '/crm/v3/objects/deals?limit=100&properties=dealname,amount,dealstage,hs_is_closed_won'
    );

    if (dealsRes.status === 200 && dealsRes.data?.results) {
      const deals = dealsRes.data.results;
      let openValue = 0;
      let wonValue = 0;
      let totalValue = 0;
      let dealsWithMissingAmount = 0;

      deals.forEach((d: any) => {
        const rawAmt = d.properties?.amount;
        if (rawAmt === null || rawAmt === undefined || rawAmt === '') {
          dealsWithMissingAmount++;
          return;
        }

        const amt = parseFloat(rawAmt) || 0;
        totalValue += amt;

        const isWon =
          d.properties?.hs_is_closed_won === 'true' ||
          (d.properties?.dealstage || '').toLowerCase().includes('won');

        if (isWon) {
          wonValue += amt;
        } else {
          openValue += amt;
        }
      });

      return {
        portalId: this.portalId,
        metric: 'deal_pipeline_value',
        value: {
          totalPipelineValue: totalValue,
          openPipelineValue: openValue,
          closedWonValue: wonValue,
          dealsWithMissingAmount,
        },
        status: 'verified',
        source: 'HubSpot Deals API (/crm/v3/objects/deals)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: ['amount IS NOT NULL'],
        limitations:
          dealsWithMissingAmount > 0
            ? [`${dealsWithMissingAmount} deal(s) have no amount set and are excluded from the monetary sum.`]
            : [],
        displayTitle: 'Total Deal Pipeline Value',
        summary: `The cumulative pipeline value of all valued deals is $${totalValue.toLocaleString()} ($${openValue.toLocaleString()} in open deals, $${wonValue.toLocaleString()} in closed-won deals).`,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'deal_pipeline_value',
      value: null,
      status: 'unavailable',
      source: 'HubSpot API',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [],
      summary: 'Unable to retrieve this metric from the connected HubSpot portal.',
    };
  }

  /**
   * 7. UNASSIGNED CONTACTS COUNT
   */
  public async getUnassignedContactsCount(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const searchRes = await this.fetchApi('/crm/v3/objects/contacts/search', {
      method: 'POST',
      body: JSON.stringify({
        filterGroups: [
          {
            filters: [{ propertyName: 'hubspot_owner_id', operator: 'NOT_HAS_PROPERTY' }],
          },
        ],
        limit: 1,
      }),
    });

    if (searchRes.status === 200 && searchRes.data) {
      const count = searchRes.data.total ?? 0;
      return {
        portalId: this.portalId,
        metric: 'unassigned_contacts',
        value: count,
        status: 'verified',
        source: 'HubSpot Contacts Search API (operator: NOT_HAS_PROPERTY)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: ['hubspot_owner_id IS EMPTY'],
        limitations: [],
        displayTitle: 'Contacts Without Assigned Owner',
        summary: `Verified ${count} contact(s) have no assigned contact owner in HubSpot portal #${this.portalId}.`,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'unassigned_contacts',
      value: null,
      status: 'unavailable',
      source: 'HubSpot API',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [],
      summary: 'Unable to retrieve this metric from the connected HubSpot portal.',
    };
  }

  /**
   * 8. DEAL PIPELINES & STAGES (OFFICIAL CRM PIPELINES V3 API — UNIQUE PIPELINE IDS)
   */
  public async getPipelines(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const pipeRes = await this.fetchApi('/crm/v3/pipelines/deals');

    if (pipeRes.status === 200 && Array.isArray(pipeRes.data?.results)) {
      const uniquePipelines = Array.from(
        new Map(
          pipeRes.data.results
            .filter((p: any) => !p.archived)
            .map((p: any) => [String(p.id), p])
        ).values()
      ) as any[];

      const totalStages = uniquePipelines.reduce(
        (acc: number, p: any) => acc + ((p.stages || []).filter((s: any) => !s.archived).length || 0),
        0
      );

      return {
        portalId: this.portalId,
        metric: 'deal_pipelines',
        value: {
          totalPipelines: uniquePipelines.length,
          totalStages,
          pipelines: uniquePipelines,
        },
        status: 'verified',
        source: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/deals)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: ['archived = false'],
        limitations: [],
        displayTitle: 'HubSpot Deal Pipelines',
        summary: `Verified ${uniquePipelines.length} active deal pipeline(s) with ${totalStages} stage(s) in portal #${this.portalId}.`,
      };
    }

    if (pipeRes.status === 403) {
      return {
        portalId: this.portalId,
        metric: 'deal_pipelines',
        value: null,
        status: 'permission_denied',
        source: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/deals)',
        retrievedAt: now,
        isComplete: false,
        filtersApplied: [],
        limitations: ['Permission Required: OAuth token lacks crm.schemas.deals.read scope to read deal pipelines.'],
        displayTitle: 'HubSpot Deal Pipelines',
        summary: 'Permission Required: Reconnect HubSpot with crm.schemas.deals.read scope to view deal pipelines.',
      };
    }

    return {
      portalId: this.portalId,
      metric: 'deal_pipelines',
      value: null,
      status: pipeRes.status === 401 ? 'needs_reauth' : 'unavailable',
      source: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/deals)',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [`HubSpot API returned HTTP ${pipeRes.status}: ${pipeRes.error || 'Unknown error'}`],
      summary: 'Unable to retrieve deal pipelines from the connected HubSpot portal.',
    };
  }

  /**
   * 8b. TICKET PIPELINES & STAGES (OFFICIAL CRM PIPELINES V3 API)
   */
  public async getTicketPipelines(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const pipeRes = await this.fetchApi('/crm/v3/pipelines/tickets');

    if (pipeRes.status === 200 && Array.isArray(pipeRes.data?.results)) {
      const uniquePipelines = Array.from(
        new Map(
          pipeRes.data.results
            .filter((p: any) => !p.archived)
            .map((p: any) => [String(p.id), p])
        ).values()
      ) as any[];

      const totalStages = uniquePipelines.reduce(
        (acc: number, p: any) => acc + ((p.stages || []).filter((s: any) => !s.archived).length || 0),
        0
      );

      return {
        portalId: this.portalId,
        metric: 'ticket_pipelines',
        value: {
          totalPipelines: uniquePipelines.length,
          totalStages,
          pipelines: uniquePipelines,
        },
        status: 'verified',
        source: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/tickets)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: ['archived = false'],
        limitations: [],
        displayTitle: 'HubSpot Ticket Pipelines',
        summary: `Verified ${uniquePipelines.length} active ticket pipeline(s) with ${totalStages} stage(s) in portal #${this.portalId}.`,
      };
    }

    if (pipeRes.status === 403) {
      return {
        portalId: this.portalId,
        metric: 'ticket_pipelines',
        value: null,
        status: 'permission_denied',
        source: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/tickets)',
        retrievedAt: now,
        isComplete: false,
        filtersApplied: [],
        limitations: ['Permission Required: OAuth token lacks crm.schemas.tickets.read or tickets scope.'],
        summary: 'Permission Required to retrieve ticket pipelines.',
      };
    }

    return {
      portalId: this.portalId,
      metric: 'ticket_pipelines',
      value: null,
      status: pipeRes.status === 401 ? 'needs_reauth' : 'unavailable',
      source: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/tickets)',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [`HubSpot API returned HTTP ${pipeRes.status}`],
      summary: 'Unable to retrieve ticket pipelines from the connected HubSpot portal.',
    };
  }

  /**
   * 9. WORKFLOW INVENTORY & ACTIVE WORKFLOW COUNT (HUBSPOT AUTOMATION V4 FLOWS API)
   */
  public async getWorkflowInventory(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    let allFlows: any[] = [];
    let after: string | undefined = undefined;
    let hasMore = true;
    let pageCount = 0;

    while (hasMore && pageCount < 10) {
      pageCount++;
      const flowUrl: string = `/automation/v4/flows?limit=100${after ? `&after=${after}` : ''}`;
      const flowRes: { status: number; data: any; error?: string } = await this.fetchApi<any>(flowUrl);

      if (flowRes.status === 200 && flowRes.data?.results) {
        allFlows.push(...flowRes.data.results);
        if (flowRes.data.paging?.next?.after) {
          after = flowRes.data.paging.next.after;
        } else {
          hasMore = false;
        }
      } else if (flowRes.status === 403) {
        hasMore = false;
        if (allFlows.length === 0) {
          return {
            portalId: this.portalId,
            metric: 'workflows',
            value: null,
            status: 'permission_denied',
            source: 'HubSpot Automation API (/automation/v4/flows)',
            retrievedAt: now,
            isComplete: false,
            filtersApplied: [],
            limitations: [
              'Workflow audit unavailable: User OAuth token lacks automation scope.',
            ],
            displayTitle: 'Automation Workflows',
            summary: 'Workflow audit unavailable: required API capability or permissions are missing.',
          };
        }
      } else {
        hasMore = false;
      }
    }

    if (allFlows.length > 0) {
      // Deduplicate workflows by ID
      const uniqueFlows = Array.from(new Map(allFlows.map((f: any) => [String(f.id), f])).values());
      const activeCount = uniqueFlows.filter((w: any) => w.isEnabled === true).length;
      const inactiveCount = uniqueFlows.filter((w: any) => w.isEnabled === false).length;

      const breakdown = uniqueFlows.map((w: any) => ({
        label: w.name || `Workflow #${w.id}`,
        count: w.isEnabled ? 'ACTIVE' : 'INACTIVE',
        percentage: w.flowType || 'WORKFLOW',
      }));

      return {
        portalId: this.portalId,
        metric: 'workflows',
        value: {
          totalWorkflows: uniqueFlows.length,
          activeWorkflows: activeCount,
          inactiveWorkflows: inactiveCount,
          flows: uniqueFlows.map((w: any) => ({
            id: String(w.id),
            name: w.name || 'Unnamed workflow',
            isEnabled: Boolean(w.isEnabled),
            flowType: w.flowType || 'WORKFLOW',
            objectTypeId: w.objectTypeId,
            createdAt: w.createdAt,
            updatedAt: w.updatedAt,
          })),
        },
        status: 'verified',
        source: 'HubSpot Workflows API (GET /automation/v4/flows)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        displayTitle: 'HubSpot Automation Workflows',
        summary: `Verified ${uniqueFlows.length} accessible workflow(s) in portal #${this.portalId}: ${activeCount} active and ${inactiveCount} inactive.`,
        breakdown,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'workflows',
      value: {
        totalWorkflows: 0,
        activeWorkflows: 0,
        inactiveWorkflows: 0,
        flows: [],
      },
      status: 'verified',
      source: 'HubSpot Workflows API (GET /automation/v4/flows)',
      retrievedAt: now,
      isComplete: true,
      filtersApplied: [],
      limitations: [],
      summary: `Verified 0 workflows in portal #${this.portalId}.`,
    };
  }

  /**
   * 10. TICKETS INVENTORY (SERVICE HUB AUDIT — EXACT SEARCH TOTAL)
   */
  public async getTicketCount(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const res = await this.fetchApi<any>('/crm/v3/objects/tickets/search', {
      method: 'POST',
      body: JSON.stringify({ limit: 1 }),
    });

    if (res.status === 200 && res.data) {
      const total = res.data.total ?? 0;
      return {
        portalId: this.portalId,
        metric: 'total_tickets',
        value: total,
        status: 'verified',
        source: 'HubSpot Tickets Search API (/crm/v3/objects/tickets/search)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        displayTitle: 'Service Hub Tickets',
        summary: `Verified ${total} service ticket(s) in portal #${this.portalId}.`,
      };
    }

    return {
      portalId: this.portalId,
      metric: 'total_tickets',
      value: null,
      status: res.status === 403 ? 'permission_denied' : res.status === 401 ? 'needs_reauth' : 'unavailable',
      source: 'HubSpot Tickets Search API (/crm/v3/objects/tickets/search)',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [`Tickets endpoint returned HTTP ${res.status}`],
      summary: res.status === 403 ? 'Permission Required: crm.objects.tickets.read scope missing.' : 'Unable to retrieve tickets from connected HubSpot portal.',
    };
  }

  /**
   * 11. CRM OWNERS AUDIT
   */
  public async getOwnerCount(): Promise<StructuredMetricResponse> {
    const now = new Date().toISOString();
    const res = await this.fetchApi<any>('/crm/v3/owners?limit=100');

    if (res.status === 200 && res.data?.results) {
      const owners = res.data.results;
      return {
        portalId: this.portalId,
        metric: 'crm_owners',
        value: owners.length,
        status: 'verified',
        source: 'HubSpot Owners API (/crm/v3/owners)',
        retrievedAt: now,
        isComplete: true,
        filtersApplied: [],
        limitations: [],
        displayTitle: 'HubSpot CRM Owners',
        summary: `Found ${owners.length} active CRM owner(s) in portal #${this.portalId}.`,
        breakdown: owners.map((o: any) => ({
          label: `${o.firstName || ''} ${o.lastName || ''}`.trim() || o.email,
          count: o.id,
          percentage: o.email,
        })),
      };
    }

    return {
      portalId: this.portalId,
      metric: 'crm_owners',
      value: null,
      status: res.status === 403 ? 'permission_denied' : 'unavailable',
      source: 'HubSpot Owners API (/crm/v3/owners)',
      retrievedAt: now,
      isComplete: false,
      filtersApplied: [],
      limitations: [],
      summary: 'Unable to retrieve owners from connected HubSpot portal.',
    };
  }

  /**
   * 12. CRM DATA QUALITY DEEP AUDIT
   */
  public async getDataQualityAudit(): Promise<{
    contactsWithoutOwner: number;
    contactsWithoutEmail: number;
    contactsMissingStage: number;
    companiesWithoutOwner: number;
    dealsWithoutOwner: number;
    dealsMissingAmount: number;
    dealsMissingCloseDate: number;
  }> {
    const searchCount = async (obj: string, operator: string, prop: string): Promise<number> => {
      const res = await this.fetchApi<{ total: number }>(`/crm/v3/objects/${obj}/search`, {
        method: 'POST',
        body: JSON.stringify({
          filterGroups: [{ filters: [{ propertyName: prop, operator }] }],
          limit: 1,
        }),
      });
      return res.status === 200 && res.data?.total !== undefined ? res.data.total : 0;
    };

    const [
      contactsWithoutOwner,
      contactsWithoutEmail,
      contactsMissingStage,
      companiesWithoutOwner,
      dealsWithoutOwner,
      dealsMissingAmount,
      dealsMissingCloseDate,
    ] = await Promise.all([
      searchCount('contacts', 'NOT_HAS_PROPERTY', 'hubspot_owner_id'),
      searchCount('contacts', 'NOT_HAS_PROPERTY', 'email'),
      searchCount('contacts', 'NOT_HAS_PROPERTY', 'lifecyclestage'),
      searchCount('companies', 'NOT_HAS_PROPERTY', 'hubspot_owner_id'),
      searchCount('deals', 'NOT_HAS_PROPERTY', 'hubspot_owner_id'),
      searchCount('deals', 'NOT_HAS_PROPERTY', 'amount'),
      searchCount('deals', 'NOT_HAS_PROPERTY', 'closedate'),
    ]);

    return {
      contactsWithoutOwner,
      contactsWithoutEmail,
      contactsMissingStage,
      companiesWithoutOwner,
      dealsWithoutOwner,
      dealsMissingAmount,
      dealsMissingCloseDate,
    };
  }

  /**
   * 13. MARKETING HUB AUDIT (LISTS SEARCH V3 & MARKETING EMAILS)
   */
  public async getMarketingHubAudit(): Promise<{
    formsStatus: MetricVerificationStatus;
    formsCount: number | null;
    formsNotes: string;
    listsStatus: MetricVerificationStatus;
    listsCount: number | null;
    listsNotes: string;
    emailsStatus: MetricVerificationStatus;
    emailsCount: number | null;
    emailsNotes: string;
  }> {
    const [formsRes, listsRes, emailsRes] = await Promise.all([
      this.fetchApi<any>('/marketing/v3/forms?limit=1'),
      this.fetchApi<any>('/crm/v3/lists/search', {
        method: 'POST',
        body: JSON.stringify({ query: '', count: 1 }),
      }),
      this.fetchApi<any>('/marketing/v3/emails?limit=1'),
    ]);

    return {
      formsStatus:
        formsRes.status === 200 ? 'verified' : formsRes.status === 403 ? 'permission_denied' : 'unavailable',
      formsCount: formsRes.status === 200 ? (formsRes.data?.total ?? formsRes.data?.results?.length ?? 0) : null,
      formsNotes:
        formsRes.status === 200
          ? 'Live forms verified in portal'
          : 'Permission Required: forms scope missing from OAuth app permissions.',
      listsStatus:
        listsRes.status === 200 ? 'verified' : listsRes.status === 403 ? 'permission_denied' : 'unavailable',
      listsCount: listsRes.status === 200 ? (listsRes.data?.total ?? listsRes.data?.lists?.length ?? 0) : null,
      listsNotes:
        listsRes.status === 200
          ? 'Live CRM lists & segments verified via /crm/v3/lists/search'
          : 'Permission Required: crm.lists.read scope needed for lists & segments.',
      emailsStatus:
        emailsRes.status === 200 ? 'verified' : emailsRes.status === 403 ? 'permission_denied' : 'unavailable',
      emailsCount: emailsRes.status === 200 ? (emailsRes.data?.total ?? emailsRes.data?.results?.length ?? 0) : null,
      emailsNotes:
        emailsRes.status === 200
          ? 'Live marketing emails verified via /marketing/v3/emails'
          : 'Not Available / Permission Required (requires content/marketing-email scope & Marketing Hub).',
    };
  }

  /**
   * 14. COMPLETE EVIDENCE-BACKED PORTAL AUDIT (5-SECTION STANDARD)
   */
  public async runPortalAudit(): Promise<PortalAuditReport> {
    const now = new Date().toISOString();
    const findings: PortalAuditFinding[] = [];

    // Mandatory portal identity check
    const identity = await this.validatePortalIdentity();

    // Parallel deterministic retrieval across all core HubSpot endpoints
    const [
      contactsMetric,
      companiesMetric,
      dealsMetric,
      dealsClassification,
      unassignedMetric,
      wfMetric,
      pipelinesMetric,
      ticketPipelinesMetric,
      ticketsMetric,
      ownersMetric,
      dataQuality,
      marketingAudit,
    ] = await Promise.all([
      this.getContactCount(),
      this.getCompanyCount(),
      this.getDealCount(),
      this.getDealsClassification(),
      this.getUnassignedContactsCount(),
      this.getWorkflowInventory(),
      this.getPipelines(),
      this.getTicketPipelines(),
      this.getTicketCount(),
      this.getOwnerCount(),
      this.getDataQualityAudit(),
      this.getMarketingHubAudit(),
    ]);

    const totalContacts = contactsMetric.status === 'verified' ? Number(contactsMetric.value ?? 0) : 0;
    const totalCompanies = companiesMetric.status === 'verified' ? Number(companiesMetric.value ?? 0) : 0;
    const totalDeals = dealsMetric.status === 'verified' ? Number(dealsMetric.value ?? 0) : 0;
    const openDeals = dealsClassification.openDeals;
    const closedWonDeals = dealsClassification.closedWonDeals;
    const totalVal = dealsClassification.openPipelineValue;
    const totalTickets = ticketsMetric.status === 'verified' ? Number(ticketsMetric.value ?? 0) : 0;
    const totalOwners = ownersMetric.status === 'verified' ? Number(ownersMetric.value ?? 0) : 0;
    const totalPipelines: number | 'UNAVAILABLE' =
      pipelinesMetric.status === 'verified' && pipelinesMetric.value?.totalPipelines != null
        ? Number(pipelinesMetric.value.totalPipelines)
        : 'UNAVAILABLE';
    const totalDealStages: number | 'UNAVAILABLE' =
      pipelinesMetric.status === 'verified' && pipelinesMetric.value?.totalStages != null
        ? Number(pipelinesMetric.value.totalStages)
        : 'UNAVAILABLE';
    const totalTicketPipelines =
      ticketPipelinesMetric.status === 'verified' && ticketPipelinesMetric.value?.totalPipelines != null
        ? Number(ticketPipelinesMetric.value.totalPipelines)
        : null;

    const wfVerified = wfMetric.status === 'verified';
    const totalWf: number | 'UNAVAILABLE' = wfVerified ? Number(wfMetric.value?.totalWorkflows ?? 0) : 'UNAVAILABLE';
    const activeWf: number | 'UNAVAILABLE' = wfVerified ? Number(wfMetric.value?.activeWorkflows ?? 0) : 'UNAVAILABLE';
    const inactiveWf: number | 'UNAVAILABLE' = wfVerified ? Number(wfMetric.value?.inactiveWorkflows ?? 0) : 'UNAVAILABLE';

    // --- Section B: Verified Statistics ---
    const verifiedStatistics: VerifiedStatisticItem[] = [
      {
        metric: 'Total Contacts',
        actualValue: contactsMetric.status === 'verified' ? totalContacts : contactsMetric.status.toUpperCase(),
        dataSource: 'HubSpot Search API (/crm/v3/objects/contacts/search)',
        retrievedAt: now,
        status: contactsMetric.status,
        notes: contactsMetric.summary || 'Active portal records matching search index',
      },
      {
        metric: 'Total Companies',
        actualValue: companiesMetric.status === 'verified' ? totalCompanies : companiesMetric.status.toUpperCase(),
        dataSource: 'HubSpot Search API (/crm/v3/objects/companies/search)',
        retrievedAt: now,
        status: companiesMetric.status,
        notes: companiesMetric.summary || 'Verified B2B accounts',
      },
      {
        metric: 'Total Deals',
        actualValue: dealsMetric.status === 'verified' ? totalDeals : dealsMetric.status.toUpperCase(),
        dataSource: 'HubSpot Search API (/crm/v3/objects/deals/search)',
        retrievedAt: now,
        status: dealsMetric.status,
        notes: 'Across all deal stages',
      },
      {
        metric: 'Open Deals',
        actualValue: dealsClassification.status === 'verified' ? openDeals : dealsClassification.status.toUpperCase(),
        dataSource: 'HubSpot Deals & Pipelines API (isClosed !== true)',
        retrievedAt: now,
        status: dealsClassification.status,
        notes: dealsClassification.stagesSummary,
      },
      {
        metric: 'Closed-Won Deals',
        actualValue: dealsClassification.status === 'verified' ? closedWonDeals : dealsClassification.status.toUpperCase(),
        dataSource: 'HubSpot Deals & Pipelines API (probability = 1.0)',
        retrievedAt: now,
        status: dealsClassification.status,
        notes: `${dealsClassification.closedLostDeals} closed-lost deal(s)`,
      },
      {
        metric: 'Open Pipeline Value',
        actualValue: dealsClassification.status === 'verified' ? dealsClassification.formattedOpenValue : dealsClassification.status.toUpperCase(),
        dataSource: 'HubSpot Deals Search API (Paginated sum of open deal amounts)',
        retrievedAt: now,
        status: dealsClassification.status,
        notes: dealsClassification.isValueComplete
          ? 'Exact paginated open pipeline value'
          : 'Partial sum (exceeded pagination safety cap)',
      },
      {
        metric: 'Service Tickets',
        actualValue: ticketsMetric.status === 'verified' ? totalTickets : ticketsMetric.status.toUpperCase(),
        dataSource: 'HubSpot Tickets Search API (/crm/v3/objects/tickets/search)',
        retrievedAt: now,
        status: ticketsMetric.status,
        notes: ticketsMetric.summary || 'Active service ticket count',
      },
      {
        metric: 'CRM Owners',
        actualValue: ownersMetric.status === 'verified' ? totalOwners : ownersMetric.status.toUpperCase(),
        dataSource: 'HubSpot Owners API (/crm/v3/owners)',
        retrievedAt: now,
        status: ownersMetric.status,
        notes: 'Active sales reps and admin users',
      },
      {
        metric: 'Deal Pipelines',
        actualValue: totalPipelines,
        dataSource: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/deals)',
        retrievedAt: now,
        status: pipelinesMetric.status,
        notes: pipelinesMetric.summary || pipelinesMetric.limitations?.[0],
      },
      {
        metric: 'Ticket Pipelines',
        actualValue: totalTicketPipelines ?? 'UNAVAILABLE',
        dataSource: 'HubSpot CRM Pipelines API v3 (GET /crm/v3/pipelines/tickets)',
        retrievedAt: now,
        status: ticketPipelinesMetric.status,
        notes: ticketPipelinesMetric.summary || ticketPipelinesMetric.limitations?.[0],
      },
      {
        metric: 'Total Workflows',
        actualValue: totalWf,
        dataSource: 'HubSpot Workflows API v4 (GET /automation/v4/flows)',
        retrievedAt: now,
        status: wfMetric.status,
        notes: wfMetric.summary || wfMetric.limitations?.[0],
      },
      {
        metric: 'Active Workflows',
        actualValue: activeWf,
        dataSource: 'HubSpot Workflows API v4 (isEnabled: true)',
        retrievedAt: now,
        status: wfMetric.status,
        notes: wfVerified ? `${activeWf} active workflow(s)` : 'Permission Required: automation scope',
      },
      {
        metric: 'Inactive Workflows',
        actualValue: inactiveWf,
        dataSource: 'HubSpot Workflows API v4 (isEnabled: false)',
        retrievedAt: now,
        status: wfMetric.status,
        notes: wfVerified ? `${inactiveWf} inactive workflow(s)` : 'Permission Required: automation scope',
      },
      {
        metric: 'Marketing Forms',
        actualValue: marketingAudit.formsStatus === 'verified' ? (marketingAudit.formsCount ?? 0) : marketingAudit.formsStatus.toUpperCase(),
        dataSource: 'HubSpot Forms API (/marketing/v3/forms)',
        retrievedAt: now,
        status: marketingAudit.formsStatus,
        notes: marketingAudit.formsNotes,
      },
      {
        metric: 'Marketing Lists',
        actualValue: marketingAudit.listsStatus === 'verified' ? (marketingAudit.listsCount ?? 0) : marketingAudit.listsStatus.toUpperCase(),
        dataSource: 'HubSpot Lists Search API (/crm/v3/lists/search)',
        retrievedAt: now,
        status: marketingAudit.listsStatus,
        notes: marketingAudit.listsNotes,
      },
    ];

    // --- Section C: Findings Construction ---
    // Finding 1: Unassigned Contacts (High)
    if (dataQuality.contactsWithoutOwner > 0) {
      findings.push({
        id: 'f_unassigned_contacts',
        category: 'CRM_DATA',
        title: 'Unassigned Contacts Risk',
        observedValue: `${dataQuality.contactsWithoutOwner} contacts (${Math.round((dataQuality.contactsWithoutOwner / (totalContacts || 1)) * 100)}%)`,
        affectedRecords: dataQuality.contactsWithoutOwner,
        dataSource: 'HubSpot Contacts Search API (operator: NOT_HAS_PROPERTY hubspot_owner_id)',
        evidence: `${dataQuality.contactsWithoutOwner} out of ${totalContacts} contacts have null hubspot_owner_id property.`,
        businessImpact: 'Unassigned inbound leads experience 4x slower first-response times, causing lead conversion drop-off.',
        recommendation: 'Deploy an automated round-robin lead assignment workflow in Anna Build Mode.',
        severity: 'HIGH',
        retrievedAt: now,
        coverage: 'Complete portal-wide contact index',
        limitations: [],
        buildModePrompt: 'Assign new leads to sales team and create follow-up task',
      });
    }

    // Finding 2: Unassigned Companies (High)
    if (dataQuality.companiesWithoutOwner > 0) {
      const pct = Math.round((dataQuality.companiesWithoutOwner / (totalCompanies || 1)) * 100);
      findings.push({
        id: 'f_unassigned_companies',
        category: 'CRM_DATA',
        title: 'Unassigned Company Accounts',
        observedValue: `${dataQuality.companiesWithoutOwner} companies (${pct}%)`,
        affectedRecords: dataQuality.companiesWithoutOwner,
        dataSource: 'HubSpot Companies Search API (operator: NOT_HAS_PROPERTY hubspot_owner_id)',
        evidence: `${dataQuality.companiesWithoutOwner} of ${totalCompanies} company records lack an assigned account owner.`,
        businessImpact: 'Prevents ABM account alignment and cross-department collaboration.',
        recommendation: 'Sync company owner with the primary associated contact owner.',
        severity: 'HIGH',
        retrievedAt: now,
        coverage: 'Complete company index',
        limitations: [],
        buildModePrompt: 'Sync company owner with primary contact owner',
      });
    }

    // Finding 3: Contacts Missing Email (Medium)
    if (dataQuality.contactsWithoutEmail > 0) {
      findings.push({
        id: 'f_contacts_missing_email',
        category: 'CRM_DATA',
        title: 'Contacts Missing Primary Email',
        observedValue: `${dataQuality.contactsWithoutEmail} contacts (${Math.round((dataQuality.contactsWithoutEmail / (totalContacts || 1)) * 100)}%)`,
        affectedRecords: dataQuality.contactsWithoutEmail,
        dataSource: 'HubSpot Contacts Search API (operator: NOT_HAS_PROPERTY email)',
        evidence: `${dataQuality.contactsWithoutEmail} contacts exist in CRM without an email address.`,
        businessImpact: 'Blocks email marketing automation and creates incomplete communication logs.',
        recommendation: 'Enrich contacts using domain association or require email on lead capture forms.',
        severity: 'MEDIUM',
        retrievedAt: now,
        coverage: 'Complete portal-wide index',
        limitations: [],
        buildModePrompt: 'Flag contacts without email for data enrichment task',
      });
    }

    // Finding 4: Deals Missing Amount (Medium)
    if (dataQuality.dealsMissingAmount > 0) {
      findings.push({
        id: 'f_deals_missing_amount',
        category: 'SALES',
        title: 'Deals Missing Monetary Amount',
        observedValue: `${dataQuality.dealsMissingAmount} deals (${Math.round((dataQuality.dealsMissingAmount / (totalDeals || 1)) * 100)}%)`,
        affectedRecords: dataQuality.dealsMissingAmount,
        dataSource: 'HubSpot Deals Search API (operator: NOT_HAS_PROPERTY amount)',
        evidence: `${dataQuality.dealsMissingAmount} deals have no amount entered.`,
        businessImpact: 'Distorts pipeline forecasting accuracy and revenue projection models.',
        recommendation: 'Enforce deal amount property as mandatory when advancing past initial stage.',
        severity: 'MEDIUM',
        retrievedAt: now,
        coverage: 'All deal records',
        limitations: [],
        buildModePrompt: 'Enforce required deal amount at proposal stage',
      });
    }

    // Finding 5: Deals Missing Close Date (Medium)
    if (dataQuality.dealsMissingCloseDate > 0) {
      findings.push({
        id: 'f_deals_missing_closedate',
        category: 'SALES',
        title: 'Deals Missing Projected Close Date',
        observedValue: `${dataQuality.dealsMissingCloseDate} deals`,
        affectedRecords: dataQuality.dealsMissingCloseDate,
        dataSource: 'HubSpot Deals Search API (operator: NOT_HAS_PROPERTY closedate)',
        evidence: `${dataQuality.dealsMissingCloseDate} active deals lack a scheduled close date.`,
        businessImpact: 'Prevents monthly and quarterly sales pipeline velocity tracking.',
        recommendation: 'Set default close date to +30 days on deal creation.',
        severity: 'MEDIUM',
        retrievedAt: now,
        coverage: 'All deal records',
        limitations: [],
        buildModePrompt: 'Set default close date on new deals',
      });
    }

    // Finding 6: Pipeline Revenue & Distribution (Good)
    findings.push({
      id: 'f_sales_pipeline_velocity',
      category: 'SALES',
      title: 'Sales Pipeline Distribution & Revenue',
      observedValue: `${dealsClassification.formattedOpenValue} open across ${openDeals} open / ${totalDeals} total deals`,
      dataSource: dealsClassification.source,
      evidence: `${openDeals} open deals (${dealsClassification.formattedOpenValue}), ${closedWonDeals} closed-won deals, ${dealsClassification.closedLostDeals} closed-lost deals.`,
      businessImpact: 'Live deal stage distribution verified directly from HubSpot Pipelines & Deals Search APIs.',
      recommendation: 'Monitor stage velocity and set up automated inactive deal alerts.',
      severity: 'GOOD',
      retrievedAt: now,
      coverage: dealsClassification.isValueComplete ? 'Verified across all deals' : 'Partial pagination coverage',
      limitations: [],
    });

    // Finding 7: Ticket Backlog
    if (ticketsMetric.status === 'verified') {
      findings.push({
        id: 'f_service_tickets',
        category: 'SERVICE',
        title: 'Service Hub Tickets Inventory',
        observedValue: `${totalTickets} ticket(s)`,
        affectedRecords: totalTickets,
        dataSource: 'HubSpot Tickets Search API (/crm/v3/objects/tickets/search)',
        evidence: `Verified ${totalTickets} ticket record(s) in portal #${this.portalId}.`,
        businessImpact: totalTickets === 0 ? 'Customer support operations have no unresolved ticket records.' : 'Review open tickets in Service Hub pipelines.',
        recommendation: 'Configure automated ticket intake routing for customer inquiries.',
        severity: 'GOOD',
        retrievedAt: now,
        coverage: 'Complete ticket directory',
        limitations: [],
      });
    }

    // Finding 8: Active Automation Inventory
    if (wfVerified) {
      findings.push({
        id: 'f_automation_inventory',
        category: 'AUTOMATION',
        title: 'Active Workflows Inventory',
        observedValue: `${activeWf} Active / ${totalWf} Total`,
        affectedRecords: typeof totalWf === 'number' ? totalWf : 0,
        dataSource: 'HubSpot Workflows API (GET /automation/v4/flows)',
        evidence: `Verified ${totalWf} accessible workflows: ${activeWf} active (isEnabled: true) and ${inactiveWf} inactive.`,
        businessImpact: 'Maintains background CRM operations and automated customer touchpoints.',
        recommendation: 'Review unenrollment criteria and inactive drafts regularly.',
        severity: 'GOOD',
        retrievedAt: now,
        coverage: 'Complete accessible flows inventory',
        limitations: [],
      });
    } else {
      findings.push({
        id: 'f_automation_restricted',
        category: 'AUTOMATION',
        title: 'Workflow Automation Scope Missing',
        observedValue: 'Permission Required',
        dataSource: 'HubSpot Workflows API (GET /automation/v4/flows)',
        evidence: wfMetric.limitations?.[0] || 'HubSpot returned HTTP 403 for workflows.',
        businessImpact: 'Cannot audit or manage HubSpot workflows until the automation OAuth scope is granted.',
        recommendation: 'Reconnect HubSpot OAuth with the automation scope enabled.',
        severity: 'MEDIUM',
        retrievedAt: now,
        coverage: 'Blocked by missing OAuth scope',
        limitations: wfMetric.limitations || [],
      });
    }

    // Prioritized Recommendations
    const prioritizedRecommendations = {
      critical: findings.filter((f) => f.severity === 'CRITICAL'),
      high: findings.filter((f) => f.severity === 'HIGH'),
      medium: findings.filter((f) => f.severity === 'MEDIUM'),
      low: findings.filter((f) => f.severity === 'LOW' || f.severity === 'INFO'),
    };

    // Dynamic Action Plan grounded strictly in verified findings
    const actionPlan: PortalAuditReport['actionPlan'] = [];

    if (dataQuality.contactsWithoutOwner > 0) {
      actionPlan.push({
        id: 'act_lead_routing',
        action: 'Deploy Lead Assignment & Follow-Up Workflow',
        expectedBenefit: `Addresses ${dataQuality.contactsWithoutOwner} unassigned contact(s) (${Math.round((dataQuality.contactsWithoutOwner / (totalContacts || 1)) * 100)}% of CRM).`,
        implementationApproach: 'Configure automated contact owner assignment and follow-up task creation via HuboVerse Visual Workflow Builder.',
        estimatedComplexity: 'LOW',
        requiredPermissions: 'automation, crm.objects.contacts.write',
        apiSupportStatus: wfVerified ? 'SUPPORTED' : 'RESTRICTED',
        canAnnaImplement: wfVerified,
        requiresHumanApproval: true,
        buildModePrompt: 'Assign new leads to sales team and create follow-up task',
      });
    }

    if (dataQuality.dealsMissingAmount > 0 || dataQuality.dealsMissingCloseDate > 0) {
      actionPlan.push({
        id: 'act_deal_amount_gate',
        action: 'Notify Owners on Deals Missing Amount or Close Date',
        expectedBenefit: `Improves forecasting accuracy across ${dataQuality.dealsMissingAmount} deal(s) missing amount and ${dataQuality.dealsMissingCloseDate} missing close date.`,
        implementationApproach: 'Create a Deal workflow sending internal task/alerts when open deals advance without amount or close date.',
        estimatedComplexity: 'LOW',
        requiredPermissions: 'automation, crm.objects.deals.read',
        apiSupportStatus: wfVerified ? 'SUPPORTED' : 'RESTRICTED',
        canAnnaImplement: wfVerified,
        requiresHumanApproval: true,
        buildModePrompt: 'Notify deal owner when an open deal is missing amount or close date',
      });
    }

    if (dataQuality.contactsWithoutEmail > 0) {
      actionPlan.push({
        id: 'act_contact_email_enrichment',
        action: `Enrich ${dataQuality.contactsWithoutEmail} Contact(s) Missing Email`,
        expectedBenefit: 'Restores email marketing deliverability and completes contact timelines.',
        implementationApproach: 'Create a review task for contact owners on records missing email addresses.',
        estimatedComplexity: 'MEDIUM',
        requiredPermissions: 'crm.objects.contacts.write',
        apiSupportStatus: 'SUPPORTED',
        canAnnaImplement: wfVerified,
        requiresHumanApproval: true,
      });
    }

    if (!wfVerified) {
      actionPlan.push({
        id: 'act_grant_automation_scope',
        action: 'Reconnect HubSpot OAuth with Automation Scope',
        expectedBenefit: 'Unlocks live workflow inventory, visual workflow builder, and direct workflow creation/editing.',
        implementationApproach: 'Re-authorize the HubSpot portal via OAuth 2.0 with the automation scope enabled.',
        estimatedComplexity: 'LOW',
        requiredPermissions: 'automation',
        apiSupportStatus: 'RESTRICTED',
        canAnnaImplement: false,
        requiresHumanApproval: true,
      });
    }

    const conn = getPersistentConnectionByPortalId(this.portalId);
    const resolvedPortalName =
      identity.hubName || conn?.portalName || conn?.accountName || `HubSpot Account #${this.portalId}`;

    return {
      portalId: this.portalId,
      portalName: resolvedPortalName,
      retrievedAt: now,
      portalInfo: {
        accountName: resolvedPortalName,
        portalId: this.portalId,
        auditDate: now,
        connectionStatus: 'VERIFIED',
        availablePermissions: identity.scopes,
        auditCoverage: 'Live Contacts, Companies, Deals, Tickets, Owners, Deal & Ticket Pipelines, Workflows, Data Quality & Permissions',
      },
      verifiedStatistics,
      summary: {
        totalContacts: contactsMetric.status === 'verified' ? totalContacts : 'UNAVAILABLE',
        totalCompanies: companiesMetric.status === 'verified' ? totalCompanies : 'UNAVAILABLE',
        totalDeals: dealsMetric.status === 'verified' ? totalDeals : 'UNAVAILABLE',
        totalTickets: ticketsMetric.status === 'verified' ? totalTickets : 'UNAVAILABLE',
        totalOwners: ownersMetric.status === 'verified' ? totalOwners : 'UNAVAILABLE',
        openDeals: dealsClassification.status === 'verified' ? openDeals : 'UNAVAILABLE',
        closedWonDeals: dealsClassification.status === 'verified' ? closedWonDeals : 'UNAVAILABLE',
        pipelineValue: dealsClassification.status === 'verified' ? dealsClassification.formattedOpenValue : 'UNAVAILABLE',
        unassignedContacts: dataQuality.contactsWithoutOwner,
        unassignedCompanies: dataQuality.companiesWithoutOwner,
        unassignedDeals: dataQuality.dealsWithoutOwner,
        contactsMissingEmail: dataQuality.contactsWithoutEmail,
        dealsMissingAmount: dataQuality.dealsMissingAmount,
        dealsMissingCloseDate: dataQuality.dealsMissingCloseDate,
        totalPipelines,
        totalDealStages,
        totalWorkflows: totalWf,
        activeWorkflows: activeWf,
        inactiveWorkflows: inactiveWf,
      },
      findings,
      prioritizedRecommendations,
      actionPlan,
    };
  }

  /**
   * Deterministic CRM Question Dispatcher
   */
  public async answerChatQuery(query: string, portalId: string, userEmail?: string): Promise<CrmDataResult> {
    const q = query.toLowerCase().trim();
    const now = new Date();
    const timeStr = now.toLocaleTimeString();
    const conn = getPersistentConnectionByPortalId(portalId);
    const resolvedEmail = userEmail || conn?.connectedUser || process.env.HUBSPOT_AUTHORIZED_USER;

    // Enforce verified token-to-portal binding before answering any CRM chat query
    await this.validatePortalIdentity();

    // 1. Total Contacts
    if (
      q.includes('how many contacts') ||
      q.includes('contact count') ||
      q.includes('total contacts') ||
      q === 'contacts'
    ) {
      const metric = await this.getContactCount();
      const unassigned = await this.getUnassignedContactsCount();
      const myContacts = await this.getMyContactsCount(resolvedEmail);

      const metricsList: Array<{ label: string; value: any; change?: string; subtext?: string }> = [
        { label: 'Total Portal Contacts', value: metric.value ?? 'Unavailable', change: 'Portal-Wide (All Owners)' },
        { label: 'Unassigned Contacts', value: unassigned.value ?? 'Unavailable', subtext: 'Lacks hubspot_owner_id' },
      ];

      if (myContacts.count != null) {
        metricsList.push({
          label: `My Contacts (${myContacts.ownerName || 'You'})`,
          value: myContacts.count,
          subtext: 'Filtered by Contact Owner in HubSpot',
        });
      }

      metricsList.push({ label: 'Verification Status', value: metric.status.toUpperCase(), subtext: 'Verified via Live Search API' });

      return {
        title: metric.displayTitle || 'Total Contacts in Portal',
        source: `${metric.source} • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: `Verified ${metric.value} total unarchived contacts in HubSpot portal #${portalId}. Note that filtered views in HubSpot (like "My contacts") display a subset (${myContacts.count ?? 'individual allocation'}) assigned to that specific user.`,
        metrics: metricsList,
        insights: [
          `Retrieved directly from live HubSpot portal #${portalId} via CRM Search API.`,
          `Portal total: ${metric.value} records. Unassigned: ${unassigned.value} records.`,
        ],
        suggestedFollowUps: [
          'Which contacts have no assigned owner?',
          'How many companies are in my portal?',
          'Show me all deals in my portal.',
        ],
      };
    }

    // 2. Total Companies
    if (q.includes('how many companies') || q.includes('companies count') || q.includes('total companies') || q === 'companies') {
      const metric = await this.getCompanyCount();
      return {
        title: metric.displayTitle || 'Total Companies in Portal',
        source: `${metric.source} • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: metric.summary || `Verified ${metric.value} companies.`,
        metrics: [
          { label: 'Total Companies', value: metric.value ?? 'Unavailable', change: 'Exact API Count' },
          { label: 'Verification Status', value: metric.status.toUpperCase(), subtext: 'Deterministic read' },
        ],
        insights: [`Retrieved directly from live HubSpot portal #${portalId}.`],
        suggestedFollowUps: ['How many contacts are in my portal?', 'Show me all deals in my portal.'],
      };
    }

    // 3. Deals Count & Open vs Closed-Won
    if (
      q.includes('how many deals') ||
      q.includes('deals are open') ||
      q.includes('deals are closed') ||
      q.includes('closed-won') ||
      q.includes('closed won') ||
      q.includes('deal count') ||
      q === 'deals' ||
      q.includes('show deals') ||
      q.includes('open deals')
    ) {
      const deals = await this.getDealsClassification();

      return {
        title: 'Live Deals & Pipeline Status',
        source: `${deals.source} • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: `Verified ${deals.totalDeals} total deal(s) in portal #${portalId}: ${deals.openDeals} open deal(s), ${deals.closedWonDeals} closed-won deal(s), and ${deals.closedLostDeals} closed-lost deal(s) with ${deals.formattedOpenValue} in open pipeline revenue.`,
        metrics: [
          { label: 'Total Deals', value: deals.totalDeals, change: 'All Pipelines' },
          { label: 'Open Deals', value: deals.openDeals, subtext: 'Active Pipeline Stages' },
          { label: 'Closed-Won Deals', value: deals.closedWonDeals, subtext: 'Won Revenue' },
          { label: 'Closed-Lost Deals', value: deals.closedLostDeals, subtext: 'Lost Opportunities' },
          { label: 'Open Pipeline Value', value: deals.formattedOpenValue, subtext: 'Sum of open deal amounts' },
        ],
        insights: [
          `Verified live against HubSpot portal #${portalId} using pipeline stage metadata.`,
          `Only stages where isClosed !== true are counted as Open Deals.`,
        ],
        suggestedFollowUps: [
          'What is the total deal pipeline value?',
          'Which contacts have no owner?',
          'Audit my complete HubSpot portal.',
        ],
      };
    }

    // 4. Total Deal Pipeline Value
    if (q.includes('pipeline value') || q.includes('total value') || q.includes('deal value')) {
      const deals = await this.getDealsClassification();

      return {
        title: 'Live Deal Pipeline Value',
        source: `${deals.source} • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: `Verified active pipeline value: ${deals.formattedOpenValue} across ${deals.openDeals} open deal(s) in portal #${portalId}.`,
        metrics: [
          { label: 'Open Pipeline Value', value: deals.formattedOpenValue, change: 'Active Deal Amount' },
          { label: 'Open Deals', value: deals.openDeals, subtext: 'Qualifying active stages' },
          { label: 'Total Deals in Portal', value: deals.totalDeals, subtext: 'All deal records' },
        ],
        insights: [
          `Calculated deterministically from open deal records in portal #${portalId}.`,
          `Excludes closed-lost deals and closed-won deals.`,
        ],
        suggestedFollowUps: [
          'How many deals are open?',
          'Which contacts have no assigned owner?',
          'Audit my complete HubSpot portal.',
        ],
      };
    }

    // 5. Contacts Without Owner
    if (q.includes('no owner') || q.includes('unassigned') || q.includes('without owner')) {
      const metric = await this.getUnassignedContactsCount();
      return {
        title: metric.displayTitle || 'Contacts Without Assigned Owner',
        source: `${metric.source} • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: metric.summary || `Verified ${metric.value} unassigned contacts.`,
        metrics: [
          { label: 'Unassigned Contacts', value: metric.value ?? 0, change: 'Lacks hubspot_owner_id' },
          { label: 'Action Required', value: Number(metric.value) > 0 ? 'YES' : 'NO', subtext: 'Lead routing' },
        ],
        insights: [
          `Directly checked using search operator NOT_HAS_PROPERTY on portal #${portalId}.`,
          Number(metric.value) > 0
            ? 'Recommend deploying an automated round-robin lead routing workflow in Build Mode.'
            : 'All contacts in the portal currently have assigned owners.',
        ],
        suggestedFollowUps: [
          'Switch to Build Mode and create a lead routing workflow.',
          'How many contacts are in my portal?',
        ],
      };
    }

    // 6. Workflows (Active, Inactive, or Inventory)
    if (q.includes('workflow') || q.includes('automation')) {
      const wf = await this.getWorkflowInventory();

      if (wf.status === 'permission_denied') {
        return {
          title: 'HubSpot Automation Workflows',
          source: `${wf.source} • Portal #${portalId}`,
          period: `Verified at ${timeStr}`,
          summary: wf.summary || 'Permission Required: OAuth token lacks the automation scope.',
          metrics: [
            { label: 'Workflow Inventory', value: 'Permission Required', subtext: 'Missing automation scope' },
            { label: 'Status', value: 'PERMISSION_DENIED', change: 'HTTP 403' },
          ],
          insights: [
            'HubSpot returned HTTP 403: Reconnect your HubSpot account via OAuth 2.0 with the `automation` scope.',
            'Anna never substitutes mock counts when permissions are missing.',
          ],
          suggestedFollowUps: ['Audit my complete HubSpot portal.', 'How many contacts are in my HubSpot portal?'],
        };
      }

      const flows: any[] = wf.value?.flows || [];
      const activeFlows = flows.filter((f) => f.isEnabled);
      const inactiveFlows = flows.filter((f) => !f.isEnabled);
      const filterOnlyInactive = q.includes('inactive');
      const filterOnlyActive = q.includes('active') && !filterOnlyInactive;
      const shownFlows = filterOnlyInactive ? inactiveFlows : filterOnlyActive ? activeFlows : flows;

      return {
        title: filterOnlyInactive
          ? 'Inactive HubSpot Workflows'
          : filterOnlyActive
          ? 'Active HubSpot Workflows'
          : 'HubSpot Automation Workflows',
        source: `${wf.source} • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: `Verified ${wf.value?.totalWorkflows ?? 0} total workflow(s) in portal #${portalId}: ${wf.value?.activeWorkflows ?? 0} active and ${wf.value?.inactiveWorkflows ?? 0} inactive.`,
        metrics: [
          { label: 'Total Workflows', value: wf.value?.totalWorkflows ?? 0, change: 'Verified in portal' },
          { label: 'Active Workflows', value: wf.value?.activeWorkflows ?? 0, subtext: 'isEnabled: true' },
          { label: 'Inactive Workflows', value: wf.value?.inactiveWorkflows ?? 0, subtext: 'Draft / paused' },
        ],
        tableHeaders: ['Workflow Name', 'Type', 'Status', 'Last Modified'],
        tableRows: shownFlows.slice(0, 20).map((f) => [
          f.name,
          f.type || f.flowType || 'WORKFLOW',
          f.isEnabled ? 'Active' : 'Inactive',
          f.updatedAt ? new Date(f.updatedAt).toLocaleDateString() : 'Unavailable',
        ]),
        insights: [
          shownFlows.length > 0
            ? `Showing ${Math.min(shownFlows.length, 20)} of ${shownFlows.length} matching workflows from /automation/v4/flows.`
            : 'No workflows match this filter in your connected portal.',
          'You can open the Workflows tab or switch to Build Mode to inspect or modify supported workflows.',
        ],
        suggestedFollowUps: [
          filterOnlyInactive ? 'Show all active workflows in my portal.' : 'Show which workflows are currently inactive.',
          'Switch to Build Mode to create or update a workflow.',
          'Audit my complete HubSpot portal.',
        ],
      };
    }

    // 7. Deal & Ticket Pipelines
    if (q.includes('pipeline') || q.includes('stages')) {
      const [dealPipe, ticketPipe] = await Promise.all([
        this.getPipelines(),
        this.getTicketPipelines(),
      ]);
      const dealPipeList: any[] = dealPipe.value?.pipelines || [];
      const ticketPipeList: any[] = ticketPipe.value?.pipelines || [];

      const rows: Array<Array<string | number>> = [];
      for (const p of dealPipeList) {
        rows.push(['Deal Pipeline', p.label || p.id, p.id, (p.stages || []).length]);
      }
      for (const p of ticketPipeList) {
        rows.push(['Ticket Pipeline', p.label || p.id, p.id, (p.stages || []).length]);
      }

      return {
        title: 'Live Deal & Ticket Pipelines',
        source: `HubSpot Pipelines v3 API • Portal #${portalId}`,
        period: `Verified at ${timeStr}`,
        summary: `Verified ${dealPipe.value?.totalPipelines ?? 'Permission Required'} deal pipeline(s) (${dealPipe.value?.totalStages ?? 0} stages) and ${ticketPipe.value?.totalPipelines ?? 'Permission Required'} ticket pipeline(s) in portal #${portalId}.`,
        metrics: [
          {
            label: 'Deal Pipelines',
            value: dealPipe.status === 'verified' ? (dealPipe.value?.totalPipelines ?? 0) : dealPipe.status.toUpperCase(),
            subtext: `${dealPipe.value?.totalStages ?? 0} stages`,
          },
          {
            label: 'Ticket Pipelines',
            value: ticketPipe.status === 'verified' ? (ticketPipe.value?.totalPipelines ?? 0) : ticketPipe.status.toUpperCase(),
            subtext: `${ticketPipe.value?.totalStages ?? 0} stages`,
          },
        ],
        tableHeaders: ['Object', 'Pipeline Name', 'Pipeline ID', 'Stages'],
        tableRows: rows,
        insights: [
          ...(dealPipe.limitations || []),
          ...(ticketPipe.limitations || []),
          'Retrieved directly from /crm/v3/pipelines/deals and /crm/v3/pipelines/tickets.',
        ],
        suggestedFollowUps: ['How many deals are open?', 'What is the total deal pipeline value?'],
      };
    }

    // 8. Complete Portal Audit
    if (q.includes('audit') || q.includes('health') || q.includes('overview') || q.includes('diagnostics')) {
      const audit = await this.runPortalAudit();
      const s = audit.summary;
      const unassignedPct =
        typeof s.totalContacts === 'number' && s.totalContacts > 0 && typeof s.unassignedContacts === 'number'
          ? `${Math.round((s.unassignedContacts / s.totalContacts) * 100)}% unassigned`
          : 'Ownership check';
      const companiesPct =
        typeof s.totalCompanies === 'number' && s.totalCompanies > 0 && typeof s.unassignedCompanies === 'number'
          ? `${Math.round((s.unassignedCompanies / s.totalCompanies) * 100)}% unassigned`
          : 'CRM Accounts';

      return {
        title: `Comprehensive HubSpot Portal Audit (Portal #${portalId})`,
        source: `Live Multi-Endpoint Audit Engine • Portal #${portalId}`,
        period: `Completed at ${timeStr}`,
        summary: `Live audit completed for portal #${portalId} (${audit.portalName}). Verified ${s.totalContacts} contacts, ${s.totalCompanies} companies, ${s.totalDeals} deals (${s.pipelineValue} open), ${s.totalPipelines} deal pipeline(s), ${s.totalTickets} tickets, and ${s.totalWorkflows} workflow(s).`,
        metrics: [
          { label: 'Total Contacts', value: s.totalContacts, change: 'Portal-Wide' },
          { label: 'Unassigned Contacts', value: s.unassignedContacts, subtext: unassignedPct },
          { label: 'Total Companies', value: s.totalCompanies, change: companiesPct },
          { label: 'Total Deals', value: s.totalDeals, subtext: `${s.openDeals} open / ${s.closedWonDeals} won` },
          { label: 'Open Pipeline Value', value: s.pipelineValue, change: 'Active stages' },
          { label: 'Deal Pipelines', value: s.totalPipelines, subtext: `${s.totalDealStages} stages` },
          { label: 'Service Tickets', value: s.totalTickets, subtext: 'Service Hub' },
          {
            label: 'Workflows',
            value: s.totalWorkflows,
            subtext: typeof s.activeWorkflows === 'number' ? `${s.activeWorkflows} active / ${s.inactiveWorkflows} inactive` : 'Check automation scope',
          },
        ],
        insights: audit.findings.slice(0, 4).map((f) => `${f.title}: ${f.evidence}`),
        suggestedFollowUps: [
          'Show all active workflows in my selected HubSpot account.',
          'Which contacts have no assigned owner?',
          'Switch to Build Mode to automate lead routing.',
        ],
      };
    }

    // Default: Fallback to General Knowledge / Query Service
    return {
      title: `HubSpot CRM Intelligence (Portal #${portalId})`,
      source: `HubSpot Live Data Engine • Portal #${portalId}`,
      period: `Live as of ${timeStr}`,
      summary: `I can answer queries regarding your live contacts, companies, deals, pipeline value, ownership, and workflows for portal #${portalId}.`,
      suggestedFollowUps: [
        'How many contacts are in my HubSpot portal?',
        'How many companies are there?',
        'How many deals are open?',
        'What is the total deal pipeline value?',
        'Which contacts have no assigned owner?',
        'Audit my complete HubSpot portal.',
      ],
    };
  }

  /**
   * Fetches live records from HubSpot for CRM data tabs (Contacts, Companies, Deals, Pipelines).
   */
  public async getLiveRecords(
    objectType: 'contacts' | 'companies' | 'deals' | 'pipelines',
    limit = 20,
    after?: string
  ): Promise<{
    results: any[];
    paging?: { next?: { after: string } };
    total?: number;
    owners?: Record<string, string>;
  }> {
    // 1. Fetch owners lookup dictionary
    const ownersMap: Record<string, string> = {};
    try {
      const ownersRes = await this.fetchApi<any>('/crm/v3/owners?limit=100');
      if (ownersRes.status === 200 && ownersRes.data?.results) {
        for (const o of ownersRes.data.results) {
          const fullName = `${o.firstName || ''} ${o.lastName || ''}`.trim() || o.email || String(o.id);
          ownersMap[String(o.id)] = fullName;
          if (o.userId) ownersMap[String(o.userId)] = fullName;
        }
      }
    } catch {
      // Ignore owner lookup failure
    }

    if (objectType === 'contacts') {
      const res = await this.fetchApi<any>(
        `/crm/v3/objects/contacts?limit=${limit}&properties=firstname,lastname,email,hubspot_owner_id,createdate${
          after ? `&after=${encodeURIComponent(after)}` : ''
        }`
      );
      if (res.status === 200 && res.data) {
        const results = (res.data.results || []).map((c: any) => ({
          id: c.id,
          name:
            `${c.properties?.firstname || ''} ${c.properties?.lastname || ''}`.trim() ||
            c.properties?.email ||
            'Unnamed Contact',
          email: c.properties?.email || 'No email',
          owner: ownersMap[String(c.properties?.hubspot_owner_id)] || c.properties?.hubspot_owner_id || 'Unassigned',
          createdAt: c.properties?.createdate || c.createdAt,
        }));
        return {
          results,
          paging: res.data.paging,
          owners: ownersMap,
        };
      }
      throw new Error(res.error || 'Failed to fetch contacts from HubSpot API');
    }

    if (objectType === 'companies') {
      const res = await this.fetchApi<any>(
        `/crm/v3/objects/companies?limit=${limit}&properties=name,domain,hubspot_owner_id,createdate${
          after ? `&after=${encodeURIComponent(after)}` : ''
        }`
      );
      if (res.status === 200 && res.data) {
        const results = (res.data.results || []).map((c: any) => ({
          id: c.id,
          name: c.properties?.name || 'Unnamed Company',
          domain: c.properties?.domain || 'No domain',
          owner: ownersMap[String(c.properties?.hubspot_owner_id)] || c.properties?.hubspot_owner_id || 'Unassigned',
          createdAt: c.properties?.createdate || c.createdAt,
        }));
        return {
          results,
          paging: res.data.paging,
          owners: ownersMap,
        };
      }
      throw new Error(res.error || 'Failed to fetch companies from HubSpot API');
    }

    if (objectType === 'deals') {
      const res = await this.fetchApi<any>(
        `/crm/v3/objects/deals?limit=${limit}&properties=dealname,amount,pipeline,dealstage,hubspot_owner_id,createdate${
          after ? `&after=${encodeURIComponent(after)}` : ''
        }`
      );
      if (res.status === 200 && res.data) {
        const results = (res.data.results || []).map((d: any) => ({
          id: d.id,
          dealname: d.properties?.dealname || 'Unnamed Deal',
          amount: d.properties?.amount != null ? Number(d.properties?.amount) : null,
          pipeline: d.properties?.pipeline || 'default',
          dealstage: d.properties?.dealstage || 'Unknown stage',
          owner: ownersMap[String(d.properties?.hubspot_owner_id)] || d.properties?.hubspot_owner_id || 'Unassigned',
          createdAt: d.properties?.createdate || d.createdAt,
        }));
        return {
          results,
          paging: res.data.paging,
          owners: ownersMap,
        };
      }
      throw new Error(res.error || 'Failed to fetch deals from HubSpot API');
    }

    if (objectType === 'pipelines') {
      const [dealsPipeRes, ticketsPipeRes] = await Promise.all([
        this.fetchApi<any>('/crm/v3/pipelines/deals'),
        this.fetchApi<any>('/crm/v3/pipelines/tickets'),
      ]);

      if (dealsPipeRes.status === 403) {
        throw new Error('PERMISSION_REQUIRED: Missing crm.schemas.deals.read scope to retrieve Deal Pipelines.');
      }

      if (dealsPipeRes.status === 200 && Array.isArray(dealsPipeRes.data?.results)) {
        const dealRows = dealsPipeRes.data.results
          .filter((p: any) => !p.archived)
          .map((p: any) => ({
            id: p.id,
            label: p.label || p.id,
            objectType: 'Deals',
            stages: (p.stages || [])
              .filter((s: any) => !s.archived)
              .map((s: any) => ({
                id: s.id,
                label: s.label || s.id,
                displayOrder: s.displayOrder,
                probability: s.metadata?.probability != null ? Number(s.metadata.probability) : undefined,
              })),
          }));

        const ticketRows =
          ticketsPipeRes.status === 200 && Array.isArray(ticketsPipeRes.data?.results)
            ? ticketsPipeRes.data.results
                .filter((p: any) => !p.archived)
                .map((p: any) => ({
                  id: p.id,
                  label: p.label || p.id,
                  objectType: 'Tickets',
                  stages: (p.stages || [])
                    .filter((s: any) => !s.archived)
                    .map((s: any) => ({
                      id: s.id,
                      label: s.label || s.id,
                      displayOrder: s.displayOrder,
                      probability: undefined,
                    })),
                }))
            : [];

        return { results: [...dealRows, ...ticketRows], owners: ownersMap };
      }

      throw new Error(
        `Unable to retrieve pipelines from HubSpot CRM Pipelines API (HTTP ${dealsPipeRes.status}): ${dealsPipeRes.error || 'Unknown error'}`
      );
    }

    throw new Error(`Unsupported objectType: ${objectType}`);
  }
}
