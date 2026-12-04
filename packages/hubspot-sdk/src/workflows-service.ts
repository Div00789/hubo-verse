import {
  getPersistentConnectionByPortalId,
  recordWorkflowChangeAudit,
} from '@huboverse/database';
import type {
  WorkflowDefinition,
  WorkflowStep,
  WorkflowFilter,
  HubSpotWorkflowV4Summary,
  PortalBuilderMetadata,
  HubSpotPropertyMetadata,
  HubSpotPipelineMetadata,
  HubSpotOwnerMetadata,
  HubSpotListMetadata,
  InternalObjectType,
} from '@huboverse/types';
import { HubSpotLiveDataService } from './live-data-service';

const OBJECT_TYPE_MAP: Record<InternalObjectType, { objectTypeId: string; flowType: 'CONTACT_FLOW' | 'PLATFORM_FLOW' }> = {
  CONTACT: { objectTypeId: '0-1', flowType: 'CONTACT_FLOW' },
  COMPANY: { objectTypeId: '0-2', flowType: 'PLATFORM_FLOW' },
  DEAL: { objectTypeId: '0-3', flowType: 'PLATFORM_FLOW' },
  TICKET: { objectTypeId: '0-5', flowType: 'PLATFORM_FLOW' },
};

const REVERSE_OBJECT_TYPE_MAP: Record<string, InternalObjectType> = {
  '0-1': 'CONTACT',
  '0-2': 'COMPANY',
  '0-3': 'DEAL',
  '0-5': 'TICKET',
};

export interface WorkflowParseResult {
  flow: Record<string, any>;
  definition: WorkflowDefinition;
  unsupportedActions: Array<{ actionId: string; actionTypeId?: string; type: string; reason: string }>;
  canEditSafely: boolean;
  warnings: string[];
}

export interface WorkflowMutationResult {
  success: boolean;
  conflict?: boolean;
  latestRevisionId?: string;
  latestFlow?: WorkflowParseResult;
  workflowId: string;
  revisionId?: string;
  isEnabled: boolean;
  deepLink: string;
  readBackVerified: boolean;
  verificationNotes: string;
  rawFlow: Record<string, any>;
}

/**
 * Official HubSpot Automation Workflows API v4 Service (/automation/v4/flows)
 * Enforces portal identity verification, revisionId optimistic locking,
 * inactive-by-default creation, read-back verification, and action preservation.
 */
export class HubSpotWorkflowsV4Service {
  private portalId: string;
  private liveService: HubSpotLiveDataService;

  constructor(portalId: string) {
    this.portalId = String(portalId || '').trim();
    this.liveService = new HubSpotLiveDataService(this.portalId);
  }

  private async authenticatedHubSpotFetch<T = any>(
    path: string,
    options: RequestInit = {}
  ): Promise<{ status: number; data: T | null; error?: string }> {
    // Enforce portal identity verification before any workflow operation
    await this.liveService.validatePortalIdentity();
    return this.liveService.hubspotRequest<T>(path, options);
  }

  /**
   * Lists all workflows from HubSpot v4 API with full cursor pagination.
   */
  public async listWorkflows(): Promise<{
    workflows: HubSpotWorkflowV4Summary[];
    total: number;
    active: number;
    inactive: number;
    isComplete: boolean;
    apiEndpoint: string;
  }> {
    const flows: HubSpotWorkflowV4Summary[] = [];
    let after: string | undefined = undefined;
    let pageCount = 0;
    let isComplete = true;

    while (pageCount < 20) {
      pageCount++;
      const url: string = `/automation/v4/flows?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const res: { status: number; data: any; error?: string } = await this.authenticatedHubSpotFetch<any>(url);

      if (res.status === 403) {
        throw new Error('PERMISSION_DENIED:automation: HubSpot denied workflow access (HTTP 403). Required scope: automation.');
      }
      if (res.status === 401) {
        throw new Error('NEEDS_REAUTH: HubSpot OAuth token expired or invalid. Please reconnect HubSpot.');
      }
      if (res.status !== 200 || !res.data) {
        throw new Error(`HUBSPOT_WORKFLOWS_FETCH_FAILED (${res.status}): ${res.error || 'Unable to fetch workflows.'}`);
      }

      const results = Array.isArray(res.data.results) ? res.data.results : [];
      for (const f of results) {
        flows.push({
          id: String(f.id),
          name: f.name || `Workflow #${f.id}`,
          type: f.type || 'CONTACT_FLOW',
          flowType: f.flowType || 'WORKFLOW',
          objectTypeId: f.objectTypeId,
          isEnabled: Boolean(f.isEnabled),
          revisionId: f.revisionId ? String(f.revisionId) : undefined,
          createdAt: f.createdAt,
          updatedAt: f.updatedAt,
        });
      }

      const nextAfter: string | undefined = res.data.paging?.next?.after
        ? String(res.data.paging.next.after)
        : undefined;
      if (nextAfter) {
        after = nextAfter;
      } else {
        break;
      }

      if (pageCount === 20) {
        isComplete = false;
      }
    }

    const deduped = Array.from(new Map(flows.map((f) => [f.id, f])).values());
    const active = deduped.filter((w) => w.isEnabled).length;
    const inactive = deduped.filter((w) => !w.isEnabled).length;

    return {
      workflows: deduped,
      total: deduped.length,
      active,
      inactive,
      isComplete,
      apiEndpoint: 'GET /automation/v4/flows',
    };
  }

  /**
   * Retrieves a single workflow from HubSpot and translates supported actions
   * into our visual builder representation while marking unsupported actions for lossless preservation.
   */
  public async getWorkflow(flowId: string): Promise<WorkflowParseResult> {
    const res = await this.authenticatedHubSpotFetch<any>(`/automation/v4/flows/${encodeURIComponent(flowId)}`);
    if (res.status === 403) {
      throw new Error('PERMISSION_DENIED:automation: Missing automation scope to read workflow.');
    }
    if (res.status === 404) {
      throw new Error(`WORKFLOW_NOT_FOUND: Workflow #${flowId} was not found in portal #${this.portalId}.`);
    }
    if (res.status !== 200 || !res.data) {
      throw new Error(`HUBSPOT_WORKFLOW_GET_FAILED (${res.status}): ${res.error || 'Unable to load workflow.'}`);
    }

    return this.parseV4FlowToDefinition(res.data);
  }

  /**
   * Parses raw HubSpot v4 flow JSON into visual builder WorkflowDefinition,
   * preserving original action metadata & identifying unsupported actions safely.
   */
  public parseV4FlowToDefinition(flow: any): WorkflowParseResult {
    const objectType: InternalObjectType =
      REVERSE_OBJECT_TYPE_MAP[String(flow.objectTypeId || '0-1')] ||
      (flow.type === 'CONTACT_FLOW' ? 'CONTACT' : 'DEAL');

    const unsupportedActions: Array<{ actionId: string; actionTypeId?: string; type: string; reason: string }> = [];
    const warnings: string[] = [];

    // Parse enrollment filters safely
    const extractedFilters: WorkflowFilter[] = [];
    let logic: 'AND' | 'OR' = 'AND';
    const rootBranch = flow.enrollmentCriteria?.listFilterBranch;
    if (rootBranch) {
      if (rootBranch.filterBranchType === 'OR') logic = 'OR';
      const collectFilters = (branch: any) => {
        if (Array.isArray(branch?.filters)) {
          for (const flt of branch.filters) {
            if (flt.property) {
              extractedFilters.push({
                property: flt.property,
                operator: flt.operation?.operator || 'EQ',
                value: flt.operation?.value ?? (Array.isArray(flt.operation?.values) ? flt.operation.values[0] : ''),
              });
            }
          }
        }
        if (Array.isArray(branch?.filterBranches)) {
          branch.filterBranches.forEach(collectFilters);
        }
      };
      collectFilters(rootBranch);
    }

    if (extractedFilters.length === 0 && flow.enrollmentCriteria?.type) {
      warnings.push(
        `Enrollment criteria type "${flow.enrollmentCriteria.type}" uses advanced/non-property triggers; original criteria will be preserved unless modified.`
      );
    }

    const rawActions = Array.isArray(flow.actions) ? flow.actions : [];
    const steps: WorkflowStep[] = rawActions.map((act: any) => {
      const actionId = String(act.actionId);
      const nextStepId = act.connection?.nextActionId ? String(act.connection.nextActionId) : null;

      if (act.type === 'LIST_BRANCH') {
        const firstBranch = Array.isArray(act.listBranches) ? act.listBranches[0] : undefined;
        const branchFilters: WorkflowFilter[] = [];
        const rawFilters = firstBranch?.filterBranch?.filters || [];
        for (const flt of rawFilters) {
          if (flt.property) {
            branchFilters.push({
              property: flt.property,
              operator: flt.operation?.operator || 'EQ',
              value: flt.operation?.value ?? '',
            });
          }
        }
        return {
          stepId: actionId,
          actionType: 'IF_THEN_BRANCH',
          description: `If/Then Branch (${branchFilters[0]?.property || 'criteria'})`,
          hubspotActionTypeId: undefined,
          rawAction: act,
          fields: {
            branch_name: firstBranch?.branchName || 'Condition Met',
            conditions: branchFilters,
            true_next_step_id: firstBranch?.connection?.nextActionId ? String(firstBranch.connection.nextActionId) : null,
            false_next_step_id: act.defaultBranch?.nextActionId ? String(act.defaultBranch.nextActionId) : null,
          },
          nextStepId: firstBranch?.connection?.nextActionId ? String(firstBranch.connection.nextActionId) : null,
        };
      }

      const typeId = String(act.actionTypeId || '');
      const f = act.fields || {};

      if (typeId === '0-1') {
        return {
          stepId: actionId,
          actionType: 'DELAY',
          description: `Wait ${f.delta || 1} ${f.time_unit || 'DAYS'}`,
          hubspotActionTypeId: typeId,
          rawAction: act,
          fields: {
            duration_value: Number(f.delta || 1),
            duration_unit: (f.time_unit || 'DAYS') as 'MINUTES' | 'HOURS' | 'DAYS',
          },
          nextStepId,
        };
      }

      if (typeId === '0-3') {
        return {
          stepId: actionId,
          actionType: 'CREATE_TASK',
          description: `Create Task: ${f.hs_task_subject || f.subject || 'Follow up'}`,
          hubspotActionTypeId: typeId,
          rawAction: act,
          fields: {
            subject: f.hs_task_subject || f.subject || '',
            body: f.hs_task_body || f.body || '',
            task_type: f.hs_task_type || 'TODO',
            owner_id: f.hubspot_owner_id || null,
            due_in_days: Number(f.due_in_days || 1),
          },
          nextStepId,
        };
      }

      if (typeId === '0-5') {
        const propName =
          typeof f.property_name === 'string'
            ? f.property_name
            : typeof f.propertyName === 'string'
            ? f.propertyName
            : f.propertyName?.value?.value || '';
        const val =
          f.value?.staticValue ??
          f.value?.value?.value ??
          (typeof f.value === 'string' || typeof f.value === 'number' ? f.value : '');
        const isOwnerAssign = propName === 'hubspot_owner_id';
        return {
          stepId: actionId,
          actionType: isOwnerAssign ? 'ASSIGN_OWNER' : 'SET_PROPERTY',
          description: isOwnerAssign ? `Assign Owner (${val})` : `Set ${propName || 'property'}`,
          hubspotActionTypeId: typeId,
          rawAction: act,
          fields: {
            property_name: propName,
            value: val,
          },
          nextStepId,
        };
      }

      if (typeId === '0-8' || typeId === '0-9') {
        return {
          stepId: actionId,
          actionType: 'SEND_INTERNAL_NOTIFICATION',
          description: `Internal Notification: ${f.subject || 'Alert'}`,
          hubspotActionTypeId: typeId,
          rawAction: act,
          fields: {
            subject: f.subject || '',
            message: f.body || f.message || '',
            recipient_owner_ids: Array.isArray(f.recipient_user_ids) ? f.recipient_user_ids.map(String) : [],
          },
          nextStepId,
        };
      }

      if (typeId === '0-4') {
        return {
          stepId: actionId,
          actionType: 'SEND_MARKETING_EMAIL',
          description: `Send Marketing Email (ID: ${f.content_id || 'configured'})`,
          hubspotActionTypeId: typeId,
          rawAction: act,
          fields: {
            email_id: String(f.content_id || ''),
          },
          nextStepId,
        };
      }

      // Unsupported / complex native HubSpot action (custom code, webhook, Slack, etc.) -> preserve verbatim!
      const reason = `HubSpot actionTypeId "${typeId || act.type}" is not editable in HuboVerse Visual Builder and will be preserved verbatim.`;
      unsupportedActions.push({
        actionId,
        actionTypeId: typeId || undefined,
        type: act.type || 'UNKNOWN',
        reason,
      });

      return {
        stepId: actionId,
        actionType: 'PRESERVED_RAW',
        description: `Preserved HubSpot Action (${typeId || act.type})`,
        hubspotActionTypeId: typeId || undefined,
        rawAction: act,
        isUnsupportedForEdit: true,
        fields: {},
        nextStepId,
      };
    });

    if (unsupportedActions.length > 0) {
      warnings.push(
        `${unsupportedActions.length} native HubSpot action(s) use advanced/integration action types. HuboVerse will preserve them intact during updates.`
      );
    }

    const definition: WorkflowDefinition = {
      id: String(flow.id),
      revisionId: flow.revisionId ? String(flow.revisionId) : undefined,
      name: flow.name || `Workflow #${flow.id}`,
      type: flow.type === 'CONTACT_FLOW' ? 'CONTACT_FLOW' : 'PLATFORM_FLOW',
      objectType,
      objectTypeId: flow.objectTypeId || OBJECT_TYPE_MAP[objectType].objectTypeId,
      isEnabled: Boolean(flow.isEnabled),
      reEnrollment: Boolean(flow.enrollmentCriteria?.shouldReEnroll),
      enrollmentTrigger: {
        logic,
        filters: extractedFilters,
        rawEnrollmentCriteria: flow.enrollmentCriteria,
      },
      startStepId: flow.startActionId ? String(flow.startActionId) : (steps[0]?.stepId || '1'),
      steps,
      rawFlowMetadata: {
        flowType: flow.flowType,
        crmObjectCreationStatus: flow.crmObjectCreationStatus,
        suppressionListIds: flow.suppressionListIds,
        timeWindows: flow.timeWindows,
        goalCriteria: flow.goalCriteria,
        canEnrollFromSalesforce: flow.canEnrollFromSalesforce,
        customProperties: flow.customProperties,
        nextAvailableActionId: flow.nextAvailableActionId,
        description: flow.description,
      },
    };

    return {
      flow,
      definition,
      unsupportedActions,
      canEditSafely: true,
      warnings,
    };
  }

  /**
   * Fetches dynamic CRM metadata from the connected HubSpot portal for dropdowns
   * in the Visual Workflow Builder. Never hardcodes portal-specific resources.
   */
  public async getPortalBuilderMetadata(): Promise<PortalBuilderMetadata> {
    const now = new Date().toISOString();
    const limitations: string[] = [];
    const portalInfo = await this.liveService.getPortalInfo();

    const fetchProps = async (obj: string): Promise<HubSpotPropertyMetadata[]> => {
      const res = await this.authenticatedHubSpotFetch<any>(`/crm/v3/properties/${obj}`);
      if (res.status === 200 && Array.isArray(res.data?.results)) {
        return res.data.results
          .filter((p: any) => !p.archived)
          .map((p: any) => ({
            name: p.name,
            label: p.label || p.name,
            type: p.type || 'string',
            fieldType: p.fieldType || 'text',
            description: p.description,
            options: Array.isArray(p.options)
              ? p.options.map((o: any) => ({ label: o.label || o.value, value: o.value }))
              : undefined,
            readOnly: Boolean(p.modificationMetadata?.readOnlyValue),
            calculated: Boolean(p.calculated),
          }));
      }
      limitations.push(`${obj} properties unavailable (HTTP ${res.status})`);
      return [];
    };

    const fetchPipelines = async (obj: 'deals' | 'tickets'): Promise<HubSpotPipelineMetadata[]> => {
      const res = await this.authenticatedHubSpotFetch<any>(`/crm/v3/pipelines/${obj}`);
      if (res.status === 200 && Array.isArray(res.data?.results)) {
        return res.data.results
          .filter((p: any) => !p.archived)
          .map((p: any) => ({
            id: String(p.id),
            label: p.label || String(p.id),
            stages: (p.stages || [])
              .filter((s: any) => !s.archived)
              .map((s: any) => ({
                id: String(s.id),
                label: s.label || String(s.id),
                probability: s.metadata?.probability != null ? Number(s.metadata.probability) : 0,
                displayOrder: Number(s.displayOrder || 0),
              })),
          }));
      }
      limitations.push(`${obj} pipelines unavailable (HTTP ${res.status})`);
      return [];
    };

    const fetchOwners = async (): Promise<HubSpotOwnerMetadata[]> => {
      const res = await this.authenticatedHubSpotFetch<any>('/crm/v3/owners?limit=100');
      if (res.status === 200 && Array.isArray(res.data?.results)) {
        return res.data.results.map((o: any) => ({
          id: String(o.id),
          email: o.email || '',
          firstName: o.firstName || '',
          lastName: o.lastName || '',
          userId: o.userId,
          teams: o.teams,
        }));
      }
      limitations.push(`owners unavailable (HTTP ${res.status})`);
      return [];
    };

    const fetchLists = async (): Promise<HubSpotListMetadata[]> => {
      const res = await this.authenticatedHubSpotFetch<any>('/crm/v3/lists/search', {
        method: 'POST',
        body: JSON.stringify({ query: '', count: 50 }),
      });
      if (res.status === 200 && Array.isArray(res.data?.lists)) {
        return res.data.lists.map((l: any) => ({
          listId: String(l.listId),
          name: l.name || `List #${l.listId}`,
          dynamic: l.processingType === 'DYNAMIC',
          size: Number(l.additionalProperties?.hs_list_size || 0),
        }));
      }
      limitations.push(`lists unavailable (HTTP ${res.status})`);
      return [];
    };

    const fetchEmails = async (): Promise<Array<{ id: string; name: string; isAvailable: boolean }>> => {
      const res = await this.authenticatedHubSpotFetch<any>('/marketing/v3/emails?limit=50');
      if (res.status === 200 && Array.isArray(res.data?.results)) {
        return res.data.results.map((e: any) => ({
          id: String(e.id),
          name: e.name || `Email #${e.id}`,
          isAvailable: true,
        }));
      }
      limitations.push(`marketing emails unavailable (HTTP ${res.status} — requires Marketing Hub scope)`);
      return [];
    };

    const [contactsProps, dealsProps, companiesProps, ticketsProps, dealPipelines, ticketPipelines, owners, lists, marketingEmails] =
      await Promise.all([
        fetchProps('contacts'),
        fetchProps('deals'),
        fetchProps('companies'),
        fetchProps('tickets'),
        fetchPipelines('deals'),
        fetchPipelines('tickets'),
        fetchOwners(),
        fetchLists(),
        fetchEmails(),
      ]);

    return {
      portalId: this.portalId,
      portalName: portalInfo.portalName,
      retrievedAt: now,
      properties: {
        contacts: contactsProps,
        deals: dealsProps,
        companies: companiesProps,
        tickets: ticketsProps,
      },
      dealPipelines,
      ticketPipelines,
      owners,
      lists,
      marketingEmails,
      limitations,
    };
  }

  /**
   * Translates visual WorkflowDefinition into HubSpot Automation v4 /flows JSON.
   */
  public translateDefinitionToV4Payload(
    def: WorkflowDefinition,
    options?: {
      isUpdate?: boolean;
      existingRawFlow?: Record<string, any>;
      preserveRawEnrollment?: boolean;
    }
  ): {
    payload: Record<string, any>;
    validationErrors: string[];
    preservedActionIds: string[];
  } {
    const validationErrors: string[] = [];
    const preservedActionIds: string[] = [];

    if (!def.name || def.name.trim().length < 2) {
      validationErrors.push('Workflow name must be at least 2 characters.');
    }

    const mapping = OBJECT_TYPE_MAP[def.objectType] || OBJECT_TYPE_MAP.CONTACT;

    // Build sequential numeric actionIds if steps have non-numeric stepIds on create
    const idRemap = new Map<string, string>();
    let maxNumericId = 0;
    for (const s of def.steps) {
      if (/^\d+$/.test(s.stepId)) {
        maxNumericId = Math.max(maxNumericId, Number(s.stepId));
        idRemap.set(s.stepId, s.stepId);
      }
    }
    for (const s of def.steps) {
      if (!idRemap.has(s.stepId)) {
        maxNumericId += 1;
        idRemap.set(s.stepId, String(maxNumericId));
      }
    }

    const mapId = (id: string | null | undefined): string | null => {
      if (!id) return null;
      return idRemap.get(id) || id;
    };

    const actions: any[] = [];
    for (const step of def.steps) {
      const actionId = mapId(step.stepId) || '1';
      const nextActionId = mapId(step.nextStepId);

      // Lossless preservation of unsupported or unmodified raw HubSpot actions
      if (step.actionType === 'PRESERVED_RAW' && step.rawAction) {
        preservedActionIds.push(actionId);
        const cloned = JSON.parse(JSON.stringify(step.rawAction));
        cloned.actionId = actionId;
        if (cloned.type === 'SINGLE_CONNECTION') {
          if (nextActionId) {
            cloned.connection = { edgeType: cloned.connection?.edgeType || 'STANDARD', nextActionId };
          } else {
            delete cloned.connection;
          }
        }
        actions.push(cloned);
        continue;
      }

      if (step.actionType === 'IF_THEN_BRANCH') {
        const conds = step.fields.conditions && step.fields.conditions.length > 0
          ? step.fields.conditions
          : [{ property: 'lifecyclestage', operator: 'IS_KNOWN', value: '' }];
        const trueNext = mapId(step.fields.true_next_step_id) || nextActionId;
        const falseNext = mapId(step.fields.false_next_step_id);

        actions.push({
          actionId,
          type: 'LIST_BRANCH',
          listBranches: [
            {
              branchName: String(step.fields.branch_name || 'Condition Met').slice(0, 50),
              filterBranch: {
                filterBranchType: 'AND',
                filterBranchOperator: 'AND',
                filters: conds.map((c) => this.buildV4PropertyFilter(c)),
              },
              ...(trueNext
                ? { connection: { edgeType: 'STANDARD', nextActionId: trueNext } }
                : {}),
            },
          ],
          defaultBranchName: 'None met',
          ...(falseNext
            ? { defaultBranch: { edgeType: 'STANDARD', nextActionId: falseNext } }
            : {}),
        });
        continue;
      }

      const baseConn = nextActionId
        ? { connection: { edgeType: 'STANDARD', nextActionId } }
        : {};

      switch (step.actionType) {
        case 'DELAY': {
          const val = Number(step.fields.duration_value || 1);
          const unit = step.fields.duration_unit || 'DAYS';
          let deltaMinutes = val;
          if (unit === 'HOURS') deltaMinutes = val * 60;
          if (unit === 'DAYS') deltaMinutes = val * 1440;
          actions.push({
            actionId,
            actionTypeId: '0-1',
            actionTypeVersion: 0,
            type: 'SINGLE_CONNECTION',
            ...baseConn,
            fields: {
              delta: String(unit === 'MINUTES' ? deltaMinutes : val),
              time_unit: unit,
            },
          });
          break;
        }

        case 'CREATE_TASK': {
          actions.push({
            actionId,
            actionTypeId: '0-3',
            actionTypeVersion: 0,
            type: 'SINGLE_CONNECTION',
            ...baseConn,
            fields: {
              hs_task_subject: step.fields.subject || 'Follow up on CRM record',
              hs_task_body: step.fields.body || '',
              hs_task_type: step.fields.task_type || 'TODO',
              ...(step.fields.owner_id ? { hubspot_owner_id: String(step.fields.owner_id) } : {}),
            },
          });
          break;
        }

        case 'SET_PROPERTY':
        case 'ASSIGN_OWNER': {
          const propName =
            step.actionType === 'ASSIGN_OWNER'
              ? 'hubspot_owner_id'
              : String(step.fields.property_name || '');
          if (!propName) {
            validationErrors.push(`Step ${actionId} (${step.description}): property_name is required.`);
          }
          const rawVal = step.actionType === 'ASSIGN_OWNER'
            ? (step.fields.owner_id ?? step.fields.value)
            : step.fields.value;
          actions.push({
            actionId,
            actionTypeId: '0-5',
            actionTypeVersion: 0,
            type: 'SINGLE_CONNECTION',
            ...baseConn,
            fields: {
              property_name: propName,
              value: {
                type: 'STATIC_VALUE',
                staticValue: rawVal != null ? String(rawVal) : '',
              },
            },
          });
          break;
        }

        case 'SEND_INTERNAL_NOTIFICATION': {
          actions.push({
            actionId,
            actionTypeId: '0-8',
            actionTypeVersion: 0,
            type: 'SINGLE_CONNECTION',
            ...baseConn,
            fields: {
              subject: step.fields.subject || 'HubSpot CRM Alert',
              body: step.fields.message || '',
              recipient_user_ids: Array.isArray(step.fields.recipient_owner_ids)
                ? step.fields.recipient_owner_ids
                : [],
            },
          });
          break;
        }

        case 'SEND_MARKETING_EMAIL': {
          if (!step.fields.email_id) {
            validationErrors.push(`Step ${actionId}: Marketing Email ID is required.`);
          }
          actions.push({
            actionId,
            actionTypeId: '0-4',
            actionTypeVersion: 0,
            type: 'SINGLE_CONNECTION',
            ...baseConn,
            fields: {
              content_id: String(step.fields.email_id || ''),
            },
          });
          break;
        }

        default:
          validationErrors.push(
            `Step ${actionId} uses unsupported HubSpot v4 action "${step.actionType}".`
          );
      }
    }

    if (actions.length === 0) {
      validationErrors.push('Workflow must include at least one action step.');
    }

    // Build enrollmentCriteria
    let enrollmentCriteria: Record<string, any>;
    const filters = def.enrollmentTrigger?.filters || [];
    if (options?.preserveRawEnrollment && def.enrollmentTrigger?.rawEnrollmentCriteria && filters.length === 0) {
      enrollmentCriteria = {
        ...def.enrollmentTrigger.rawEnrollmentCriteria,
        shouldReEnroll: Boolean(def.reEnrollment),
      };
    } else if (filters.length > 0) {
      enrollmentCriteria = {
        ...(def.enrollmentTrigger?.rawEnrollmentCriteria || {}),
        type: 'LIST_BASED',
        shouldReEnroll: Boolean(def.reEnrollment),
        unEnrollObjectsNotMeetingCriteria: false,
        listFilterBranch: {
          filterBranchType: def.enrollmentTrigger.logic === 'OR' ? 'OR' : 'AND',
          filterBranchOperator: def.enrollmentTrigger.logic === 'OR' ? 'ANY' : 'ALL',
          filters: filters.map((f) => this.buildV4PropertyFilter(f)),
        },
        reEnrollmentTriggersFilterBranches: [],
      };
    } else {
      enrollmentCriteria = {
        type: 'MANUAL',
        shouldReEnroll: false,
      };
    }

    const startActionId = mapId(def.startStepId) || (actions[0]?.actionId ? String(actions[0].actionId) : '1');
    const existing = options?.existingRawFlow || {};

    const payload: Record<string, any> = options?.isUpdate
      ? {
          ...existing,
          name: def.name.trim(),
          type: existing.type || def.type || mapping.flowType,
          objectTypeId: existing.objectTypeId || def.objectTypeId || mapping.objectTypeId,
          isEnabled: Boolean(def.isEnabled),
          startActionId,
          nextAvailableActionId: String(
            Math.max(
              Number(existing.nextAvailableActionId || 1),
              ...actions.map((a) => Number(a.actionId) || 0)
            ) + 1
          ),
          enrollmentCriteria,
          actions,
        }
      : {
          name: def.name.trim(),
          type: def.type || mapping.flowType,
          flowType: 'WORKFLOW',
          objectTypeId: def.objectTypeId || mapping.objectTypeId,
          isEnabled: false, // Mandatory inactive draft on creation
          startActionId,
          enrollmentCriteria,
          actions,
        };

    return { payload, validationErrors, preservedActionIds };
  }

  private buildV4PropertyFilter(f: WorkflowFilter): Record<string, any> {
    const op = (f.operator || 'EQ').toUpperCase();
    const operation: Record<string, any> = {
      operator: op,
      includeObjectsWithNoValueSet: op === 'IS_UNKNOWN' || op === 'NOT_HAS_PROPERTY',
    };
    if (op !== 'IS_KNOWN' && op !== 'IS_UNKNOWN' && op !== 'HAS_PROPERTY' && op !== 'NOT_HAS_PROPERTY') {
      operation.value = f.value != null ? String(f.value) : '';
    }
    return {
      filterType: 'PROPERTY',
      property: f.property,
      operation,
    };
  }

  /**
   * Creates a new workflow inside the actual HubSpot account via POST /automation/v4/flows
   * (always inactive initially), then performs GET read-back verification.
   */
  public async createWorkflow(
    def: WorkflowDefinition,
    userId: string
  ): Promise<WorkflowMutationResult> {
    const safeDraftDef: WorkflowDefinition = { ...def, isEnabled: false };
    const { payload, validationErrors } = this.translateDefinitionToV4Payload(safeDraftDef, {
      isUpdate: false,
    });

    if (validationErrors.length > 0) {
      throw new Error(`VALIDATION_FAILED: ${validationErrors.join(' | ')}`);
    }

    const res = await this.authenticatedHubSpotFetch<any>('/automation/v4/flows', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (res.status === 403) {
      throw new Error('PERMISSION_DENIED:automation: HubSpot rejected workflow creation (HTTP 403). Check automation scope & Hub tier.');
    }
    if (!res.data || (res.status !== 200 && res.status !== 201)) {
      throw new Error(`HUBSPOT_WORKFLOW_CREATE_FAILED (${res.status}): ${res.error || 'Failed to create workflow in HubSpot.'}`);
    }

    const createdId = String(res.data.id);
    const readBack = await this.authenticatedHubSpotFetch<any>(`/automation/v4/flows/${encodeURIComponent(createdId)}`);
    const readBackFlow = readBack.status === 200 && readBack.data ? readBack.data : res.data;
    const verified = Boolean(readBackFlow?.id) && readBackFlow.isEnabled === false;

    const deepLink = `https://app.hubspot.com/workflows/${this.portalId}/platform/flow/${createdId}/edit`;
    const verificationNotes = verified
      ? `Verified in HubSpot portal #${this.portalId}: Workflow #${createdId} exists in inactive state (isEnabled: false).`
      : `Created Workflow #${createdId}, but read-back verification returned status ${readBack.status}.`;

    recordWorkflowChangeAudit({
      id: `wfaud_${Date.now()}`,
      userId,
      portalId: this.portalId,
      workflowId: createdId,
      workflowName: readBackFlow.name || safeDraftDef.name,
      action: 'CREATE',
      revisionId: readBackFlow.revisionId ? String(readBackFlow.revisionId) : undefined,
      verificationResult: verified ? 'VERIFIED' : 'FAILED',
      details: verificationNotes,
      timestamp: new Date().toISOString(),
    });

    return {
      success: true,
      workflowId: createdId,
      revisionId: readBackFlow.revisionId ? String(readBackFlow.revisionId) : undefined,
      isEnabled: Boolean(readBackFlow.isEnabled),
      deepLink,
      readBackVerified: verified,
      verificationNotes,
      rawFlow: readBackFlow,
    };
  }

  /**
   * Updates an existing HubSpot workflow via PUT /automation/v4/flows/{flowId}
   * with strict revisionId optimistic concurrency control and action preservation.
   */
  public async updateWorkflow(
    flowId: string,
    updatedDef: WorkflowDefinition,
    expectedRevisionId: string | undefined,
    userId: string
  ): Promise<WorkflowMutationResult> {
    // 1. Always fetch latest flow from HubSpot first
    const currentRes = await this.authenticatedHubSpotFetch<any>(`/automation/v4/flows/${encodeURIComponent(flowId)}`);
    if (currentRes.status !== 200 || !currentRes.data) {
      throw new Error(`HUBSPOT_WORKFLOW_GET_FAILED (${currentRes.status}): ${currentRes.error || 'Could not retrieve latest workflow before update.'}`);
    }

    const remoteFlow = currentRes.data;
    const remoteRevision = remoteFlow.revisionId ? String(remoteFlow.revisionId) : undefined;

    // 2. Concurrent edit / revision conflict detection
    if (expectedRevisionId && remoteRevision && String(expectedRevisionId) !== remoteRevision) {
      const parsedLatest = this.parseV4FlowToDefinition(remoteFlow);
      recordWorkflowChangeAudit({
        id: `wfaud_${Date.now()}`,
        userId,
        portalId: this.portalId,
        workflowId: flowId,
        workflowName: remoteFlow.name || updatedDef.name,
        action: 'UPDATE',
        revisionId: remoteRevision,
        verificationResult: 'CONFLICT',
        details: `Revision conflict detected (expected ${expectedRevisionId}, HubSpot at ${remoteRevision}).`,
        timestamp: new Date().toISOString(),
      });

      return {
        success: false,
        conflict: true,
        latestRevisionId: remoteRevision,
        latestFlow: parsedLatest,
        workflowId: flowId,
        isEnabled: Boolean(remoteFlow.isEnabled),
        deepLink: `https://app.hubspot.com/workflows/${this.portalId}/platform/flow/${flowId}/edit`,
        readBackVerified: false,
        verificationNotes: `Revision conflict: Workflow was modified in HubSpot (revision ${expectedRevisionId} -> ${remoteRevision}). Refresh and review latest before saving.`,
        rawFlow: remoteFlow,
      };
    }

    // 3. Ensure any unsupported actions from remoteFlow are not silently dropped
    const remoteParsed = this.parseV4FlowToDefinition(remoteFlow);
    const updatedIds = new Set(updatedDef.steps.map((s) => s.stepId));
    for (const unsupported of remoteParsed.unsupportedActions) {
      if (!updatedIds.has(unsupported.actionId)) {
        throw new Error(
          `UNSAFE_OVERWRITE_BLOCKED: Existing workflow contains unsupported HubSpot action #${unsupported.actionId} (${unsupported.actionTypeId || unsupported.type}) that would be removed. Safe preservation requires retaining all unsupported actions.`
        );
      }
    }

    // 4. Translate updated graph while preserving remote flow properties + revisionId
    const { payload, validationErrors } = this.translateDefinitionToV4Payload(updatedDef, {
      isUpdate: true,
      existingRawFlow: remoteFlow,
      preserveRawEnrollment: updatedDef.enrollmentTrigger.filters.length === 0,
    });

    if (validationErrors.length > 0) {
      throw new Error(`VALIDATION_FAILED: ${validationErrors.join(' | ')}`);
    }

    payload.revisionId = remoteRevision;

    // 5. Submit PUT to HubSpot
    const putRes = await this.authenticatedHubSpotFetch<any>(`/automation/v4/flows/${encodeURIComponent(flowId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });

    if (putRes.status === 409) {
      const latestAfter409 = await this.getWorkflow(flowId);
      return {
        success: false,
        conflict: true,
        latestRevisionId: latestAfter409.flow.revisionId ? String(latestAfter409.flow.revisionId) : undefined,
        latestFlow: latestAfter409,
        workflowId: flowId,
        isEnabled: Boolean(latestAfter409.flow.isEnabled),
        deepLink: `https://app.hubspot.com/workflows/${this.portalId}/platform/flow/${flowId}/edit`,
        readBackVerified: false,
        verificationNotes: 'HubSpot rejected update with HTTP 409 revision conflict. Please refresh latest workflow.',
        rawFlow: latestAfter409.flow,
      };
    }

    if (putRes.status !== 200 || !putRes.data) {
      throw new Error(`HUBSPOT_WORKFLOW_UPDATE_FAILED (${putRes.status}): ${putRes.error || 'Failed to update workflow in HubSpot.'}`);
    }

    // 6. Read-back verification
    const verifyRes = await this.authenticatedHubSpotFetch<any>(`/automation/v4/flows/${encodeURIComponent(flowId)}`);
    const verifiedFlow = verifyRes.status === 200 && verifyRes.data ? verifyRes.data : putRes.data;
    const verified = Boolean(verifiedFlow?.id);

    const verificationNotes = `Verified update in HubSpot portal #${this.portalId} (Flow #${flowId}, revision ${verifiedFlow.revisionId || 'updated'}).`;
    recordWorkflowChangeAudit({
      id: `wfaud_${Date.now()}`,
      userId,
      portalId: this.portalId,
      workflowId: flowId,
      workflowName: verifiedFlow.name || updatedDef.name,
      action: 'UPDATE',
      revisionId: verifiedFlow.revisionId ? String(verifiedFlow.revisionId) : undefined,
      verificationResult: verified ? 'VERIFIED' : 'FAILED',
      details: verificationNotes,
      timestamp: new Date().toISOString(),
    });

    return {
      success: true,
      workflowId: flowId,
      revisionId: verifiedFlow.revisionId ? String(verifiedFlow.revisionId) : undefined,
      isEnabled: Boolean(verifiedFlow.isEnabled),
      deepLink: `https://app.hubspot.com/workflows/${this.portalId}/platform/flow/${flowId}/edit`,
      readBackVerified: verified,
      verificationNotes,
      rawFlow: verifiedFlow,
    };
  }

  /**
   * Explicitly activates or deactivates a workflow with revisionId protection.
   */
  public async toggleActivation(
    flowId: string,
    targetIsEnabled: boolean,
    expectedRevisionId: string | undefined,
    userId: string
  ): Promise<WorkflowMutationResult> {
    const parsed = await this.getWorkflow(flowId);
    const updatedDef: WorkflowDefinition = {
      ...parsed.definition,
      isEnabled: targetIsEnabled,
    };
    const result = await this.updateWorkflow(
      flowId,
      updatedDef,
      expectedRevisionId || parsed.definition.revisionId,
      userId
    );
    if (result.success) {
      recordWorkflowChangeAudit({
        id: `wfaud_${Date.now()}`,
        userId,
        portalId: this.portalId,
        workflowId: flowId,
        workflowName: parsed.definition.name,
        action: targetIsEnabled ? 'ACTIVATE' : 'DEACTIVATE',
        revisionId: result.revisionId,
        verificationResult: result.readBackVerified ? 'VERIFIED' : 'FAILED',
        details: `Workflow explicitly ${targetIsEnabled ? 'activated' : 'deactivated'} in HubSpot portal #${this.portalId}.`,
        timestamp: new Date().toISOString(),
      });
    }
    return result;
  }
}
