'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  Plus,
  Trash2,
  Play,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  Clock,
  CheckSquare,
  UserCheck,
  Bell,
  Mail,
  GitBranch,
  FileCode,
  RefreshCw,
  Eye,
  Save,
  ExternalLink,
  Lock,
  Sparkles,
} from 'lucide-react';
import type {
  WorkflowDefinition,
  WorkflowStep,
  WorkflowFilter,
  PortalBuilderMetadata,
  InternalObjectType,
  InternalWorkflowActionType,
} from '@huboverse/types';

interface VisualWorkflowBuilderProps {
  portalId: string;
  portalName: string;
  mode: 'create' | 'edit';
  flowId?: string;
  onBack: () => void;
  onSaved: (message: string) => void;
}

const ACTION_CATALOG: Array<{
  type: InternalWorkflowActionType;
  label: string;
  description: string;
}> = [
  { type: 'DELAY', label: 'Delay / Wait', description: 'Pause workflow for minutes, hours, or days' },
  { type: 'SET_PROPERTY', label: 'Set Property Value', description: 'Update a CRM property on the enrolled record' },
  { type: 'ASSIGN_OWNER', label: 'Assign Record Owner', description: 'Assign record to a live HubSpot owner' },
  { type: 'CREATE_TASK', label: 'Create CRM Task', description: 'Create a follow-up task for an owner' },
  { type: 'SEND_INTERNAL_NOTIFICATION', label: 'Internal Email Alert', description: 'Notify HubSpot users via internal email' },
  { type: 'SEND_MARKETING_EMAIL', label: 'Send Marketing Email', description: 'Send automated email (requires Marketing Hub)' },
  { type: 'IF_THEN_BRANCH', label: 'If / Then Branch', description: 'Split workflow path using property criteria' },
];

export const VisualWorkflowBuilder: React.FC<VisualWorkflowBuilderProps> = ({
  portalId,
  portalName,
  mode,
  flowId,
  onBack,
  onSaved,
}) => {
  const [metadata, setMetadata] = useState<PortalBuilderMetadata | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [loadingFlow, setLoadingFlow] = useState(mode === 'edit');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [workflowName, setWorkflowName] = useState('New HuboVerse Workflow');
  const [objectType, setObjectType] = useState<InternalObjectType>('CONTACT');
  const [reEnrollment, setReEnrollment] = useState(false);
  const [triggerLogic, setTriggerLogic] = useState<'AND' | 'OR'>('AND');
  const [filters, setFilters] = useState<WorkflowFilter[]>([
    { property: 'lifecyclestage', operator: 'EQ', value: 'lead' },
  ]);
  const [steps, setSteps] = useState<WorkflowStep[]>([
    {
      stepId: '1',
      actionType: 'DELAY',
      description: 'Wait 1 DAYS',
      fields: { duration_value: 1, duration_unit: 'DAYS' },
      nextStepId: null,
    },
  ]);

  const [revisionId, setRevisionId] = useState<string | undefined>(undefined);
  const [isEnabled, setIsEnabled] = useState(false);
  const [rawEnrollmentBackup, setRawEnrollmentBackup] = useState<Record<string, any> | undefined>();
  const [unsupportedWarnings, setUnsupportedWarnings] = useState<string[]>([]);
  const [selectedStepId, setSelectedStepId] = useState<string | null>('1');

  // Preview, validation, conflict & approval states
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [previewPayload, setPreviewPayload] = useState<Record<string, any> | null>(null);
  const [beforeFlow, setBeforeFlow] = useState<Record<string, any> | null>(null);
  const [validationResult, setValidationResult] = useState<{ ok: boolean; errors: string[] } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [conflictData, setConflictData] = useState<{ latestRevisionId?: string; message: string } | null>(null);
  const [explicitApproved, setExplicitApproved] = useState(false);
  const [savedNotice, setSavedNotice] = useState<{ workflowId: string; deepLink: string; notes: string } | null>(null);

  const loadMetadata = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingMeta(true);
      try {
        const res = await fetch(`/api/hubspot/workflows/metadata?portalId=${encodeURIComponent(portalId)}`, { signal });
        const data = await res.json();
        if (res.ok && data.success) {
          setMetadata(data.metadata);
        } else {
          setErrorMsg(data.message || 'Unable to load portal CRM metadata.');
        }
      } catch (err: any) {
        if (err.name !== 'AbortError') {
          setErrorMsg(err.message || 'Failed to fetch portal metadata.');
        }
      } finally {
        setLoadingMeta(false);
      }
    },
    [portalId]
  );

  const loadExistingWorkflow = useCallback(
    async (signal?: AbortSignal) => {
      if (mode !== 'edit' || !flowId) return;
      setLoadingFlow(true);
      setConflictData(null);
      try {
        const res = await fetch(
          `/api/hubspot/workflows/${encodeURIComponent(flowId)}?portalId=${encodeURIComponent(portalId)}`,
          { signal }
        );
        const data = await res.json();
        if (res.ok && data.success && data.definition) {
          const def: WorkflowDefinition = data.definition;
          setWorkflowName(def.name);
          setObjectType(def.objectType);
          setReEnrollment(def.reEnrollment);
          setTriggerLogic(def.enrollmentTrigger.logic || 'AND');
          setFilters(def.enrollmentTrigger.filters || []);
          setRawEnrollmentBackup(def.enrollmentTrigger.rawEnrollmentCriteria);
          setSteps(def.steps || []);
          setRevisionId(def.revisionId);
          setIsEnabled(Boolean(def.isEnabled));
          setUnsupportedWarnings(data.warnings || []);
          setBeforeFlow(data.flow || null);
          if (def.steps?.length > 0) {
            setSelectedStepId(def.steps[0].stepId);
          }
        } else {
          setErrorMsg(data.message || 'Unable to retrieve workflow from HubSpot.');
        }
      } catch (err: any) {
        if (err.name !== 'AbortError') {
          setErrorMsg(err.message || 'Failed to load workflow definition.');
        }
      } finally {
        setLoadingFlow(false);
      }
    },
    [mode, flowId, portalId]
  );

  useEffect(() => {
    const controller = new AbortController();
    loadMetadata(controller.signal);
    if (mode === 'edit' && flowId) {
      loadExistingWorkflow(controller.signal);
    }
    return () => controller.abort();
  }, [loadMetadata, loadExistingWorkflow, mode, flowId]);

  const getObjectProperties = () => {
    if (!metadata) return [];
    const key = `${objectType.toLowerCase()}s`;
    return metadata.properties[key] || [];
  };

  const buildWorkflowDefinition = (targetEnabled = isEnabled): WorkflowDefinition => {
    // Re-link sequential nextStepId where steps aren't branch nodes
    const linkedSteps = steps.map((s, idx) => {
      const next = idx < steps.length - 1 ? steps[idx + 1].stepId : null;
      if (s.actionType === 'IF_THEN_BRANCH') {
        return {
          ...s,
          nextStepId: s.fields.true_next_step_id ?? next,
        };
      }
      return {
        ...s,
        nextStepId: next,
      };
    });

    return {
      id: flowId,
      revisionId,
      name: workflowName,
      type: objectType === 'CONTACT' ? 'CONTACT_FLOW' : 'PLATFORM_FLOW',
      objectType,
      isEnabled: mode === 'create' ? false : targetEnabled,
      reEnrollment,
      enrollmentTrigger: {
        logic: triggerLogic,
        filters,
        rawEnrollmentCriteria: rawEnrollmentBackup,
      },
      startStepId: linkedSteps[0]?.stepId || '1',
      steps: linkedSteps,
    };
  };

  const handleAddTriggerFilter = () => {
    const props = getObjectProperties();
    const firstProp = props[0]?.name || 'lifecyclestage';
    setFilters((prev) => [...prev, { property: firstProp, operator: 'EQ', value: '' }]);
  };

  const handleRemoveTriggerFilter = (index: number) => {
    setFilters((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleAddAction = (actionType: InternalWorkflowActionType) => {
    const numericIds = steps.map((s) => Number(s.stepId)).filter((n) => !isNaN(n));
    const nextId = String((numericIds.length > 0 ? Math.max(...numericIds) : steps.length) + 1);
    const props = getObjectProperties();
    const firstProp = props.find((p) => !p.readOnly)?.name || 'hs_lead_status';
    const firstOwner = metadata?.owners?.[0]?.id || '';

    const newStep: WorkflowStep = {
      stepId: nextId,
      actionType,
      description: ACTION_CATALOG.find((a) => a.type === actionType)?.label || actionType,
      fields:
        actionType === 'DELAY'
          ? { duration_value: 2, duration_unit: 'DAYS' }
          : actionType === 'SET_PROPERTY'
          ? { property_name: firstProp, value: '' }
          : actionType === 'ASSIGN_OWNER'
          ? { property_name: 'hubspot_owner_id', owner_id: firstOwner, value: firstOwner }
          : actionType === 'CREATE_TASK'
          ? { subject: 'Follow up with record', body: '', task_type: 'TODO', owner_id: firstOwner }
          : actionType === 'SEND_INTERNAL_NOTIFICATION'
          ? { subject: 'HubSpot Alert', message: '', recipient_owner_ids: firstOwner ? [firstOwner] : [] }
          : actionType === 'SEND_MARKETING_EMAIL'
          ? { email_id: metadata?.marketingEmails?.[0]?.id || '' }
          : {
              branch_name: 'Criteria Met',
              conditions: [{ property: firstProp, operator: 'IS_KNOWN', value: '' }],
              true_next_step_id: null,
              false_next_step_id: null,
            },
      nextStepId: null,
    };

    setSteps((prev) => [...prev, newStep]);
    setSelectedStepId(nextId);
  };

  const handleRemoveAction = (stepId: string) => {
    const target = steps.find((s) => s.stepId === stepId);
    if (target?.isUnsupportedForEdit) {
      alert(
        'This action uses a native HubSpot action type outside the visual editor. Preserving it prevents silent configuration loss.'
      );
      return;
    }
    setSteps((prev) => prev.filter((s) => s.stepId !== stepId));
    if (selectedStepId === stepId) {
      setSelectedStepId(null);
    }
  };

  const handleUpdateStepField = (stepId: string, fieldKey: string, val: any) => {
    setSteps((prev) =>
      prev.map((s) =>
        s.stepId === stepId
          ? {
              ...s,
              fields: { ...s.fields, [fieldKey]: val },
            }
          : s
      )
    );
  };

  const handleValidateAndPreview = async (openModal = true) => {
    setErrorMsg(null);
    const def = buildWorkflowDefinition();
    const endpoint =
      mode === 'edit' && flowId
        ? `/api/hubspot/workflows/${encodeURIComponent(flowId)}`
        : '/api/hubspot/workflows';
    const method = mode === 'edit' ? 'PUT' : 'POST';

    try {
      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          portalId,
          action: 'preview',
          workflow: def,
        }),
      });
      const data = await res.json();
      setPreviewPayload(data.nativeV4Payload || null);
      if (data.beforeFlow) setBeforeFlow(data.beforeFlow);
      setValidationResult({
        ok: Boolean(data.success),
        errors: data.validationErrors || (data.message ? [data.message] : []),
      });
      if (openModal) {
        setExplicitApproved(false);
        setShowPreviewModal(true);
      }
    } catch (err: any) {
      setValidationResult({ ok: false, errors: [err.message || 'Validation failed'] });
    }
  };

  const handleSaveToHubSpot = async (targetActivate = false) => {
    if (!explicitApproved) return;
    setIsSubmitting(true);
    setErrorMsg(null);
    setConflictData(null);

    const def = buildWorkflowDefinition(targetActivate);
    const endpoint =
      mode === 'edit' && flowId
        ? `/api/hubspot/workflows/${encodeURIComponent(flowId)}`
        : '/api/hubspot/workflows';
    const method = mode === 'edit' ? 'PUT' : 'POST';

    try {
      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          portalId,
          action: mode === 'edit' ? 'update' : 'create',
          workflow: def,
          expectedRevisionId: revisionId,
          approved: true,
        }),
      });
      const data = await res.json();

      if (res.status === 409 || data.conflict) {
        setShowPreviewModal(false);
        setConflictData({
          latestRevisionId: data.latestRevisionId,
          message:
            data.verificationNotes ||
            'Another user modified this workflow in HubSpot. Please refresh and review the latest version before saving.',
        });
        return;
      }

      if (res.ok && data.success) {
        setShowPreviewModal(false);
        setRevisionId(data.revisionId);
        setSavedNotice({
          workflowId: data.workflowId,
          deepLink: data.deepLink,
          notes: data.verificationNotes,
        });
        onSaved(data.verificationNotes || 'Workflow saved and verified in HubSpot.');
      } else {
        setErrorMsg(data.message || 'Failed to save workflow to HubSpot.');
        setShowPreviewModal(false);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Network error saving workflow.');
      setShowPreviewModal(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectedStep = steps.find((s) => s.stepId === selectedStepId) || null;
  const objectProperties = getObjectProperties();
  const isDealStageTrigger = (propName: string) =>
    objectType === 'DEAL' && propName === 'dealstage';

  const getStepIcon = (type: InternalWorkflowActionType) => {
    switch (type) {
      case 'DELAY':
        return <Clock className="w-4 h-4 text-purple-400" />;
      case 'CREATE_TASK':
        return <CheckSquare className="w-4 h-4 text-cyan-400" />;
      case 'ASSIGN_OWNER':
      case 'SET_PROPERTY':
        return <UserCheck className="w-4 h-4 text-emerald-400" />;
      case 'SEND_INTERNAL_NOTIFICATION':
        return <Bell className="w-4 h-4 text-amber-400" />;
      case 'SEND_MARKETING_EMAIL':
        return <Mail className="w-4 h-4 text-blue-400" />;
      case 'IF_THEN_BRANCH':
        return <GitBranch className="w-4 h-4 text-pink-400" />;
      default:
        return <Lock className="w-4 h-4 text-slate-400" />;
    }
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
        <div className="flex items-center gap-3">
          <button
            onClick={onBack}
            className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white border border-white/10 transition"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold text-white">
                {mode === 'edit' ? `Edit Workflow: ${workflowName}` : 'Visual HubSpot Workflow Builder'}
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-orange-500/15 text-orange-400 border border-orange-500/30">
                Portal #{portalId} ({portalName})
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Official HubSpot Automation v4 API (/automation/v4/flows) •{' '}
              {mode === 'create'
                ? 'New workflows always deploy in an inactive draft state (isEnabled: false)'
                : `Revision ID: ${revisionId || 'Latest'}`}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => handleValidateAndPreview(false)}
            className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-200 text-xs font-semibold border border-white/10 flex items-center gap-1.5 transition"
          >
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span>Validate Workflow</span>
          </button>
          <button
            onClick={() => handleValidateAndPreview(true)}
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-[#FF5C00] to-orange-600 hover:opacity-95 text-white text-xs font-bold shadow-lg shadow-orange-600/20 flex items-center gap-1.5 transition"
          >
            <Eye className="w-4 h-4" />
            <span>{mode === 'edit' ? 'Preview & Save Changes' : 'Preview & Save Draft'}</span>
          </button>
        </div>
      </div>

      {/* Notices & Warnings */}
      {errorMsg && (
        <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {conflictData && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold text-amber-300">Concurrent Modification Detected (Revision Conflict)</div>
              <div className="mt-1">{conflictData.message}</div>
            </div>
          </div>
          <button
            onClick={() => loadExistingWorkflow()}
            className="px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shrink-0 flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh &amp; Review Latest</span>
          </button>
        </div>
      )}

      {unsupportedWarnings.length > 0 && (
        <div className="p-3.5 rounded-xl bg-blue-500/10 border border-blue-500/30 text-blue-200 text-xs space-y-1">
          {unsupportedWarnings.map((w, i) => (
            <div key={i} className="flex items-center gap-2">
              <Lock className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {validationResult && !showPreviewModal && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center gap-2 ${
            validationResult.ok
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-red-500/10 border-red-500/30 text-red-300'
          }`}
        >
          {validationResult.ok ? (
            <>
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>Workflow v4 schema validated cleanly against HubSpot portal #{portalId}.</span>
            </>
          ) : (
            <>
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
              <span>Validation errors: {validationResult.errors.join(' | ')}</span>
            </>
          )}
        </div>
      )}

      {savedNotice && (
        <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{savedNotice.notes}</span>
          </div>
          <a
            href={savedNotice.deepLink}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 font-semibold flex items-center gap-1 shrink-0"
          >
            <span>Open in HubSpot</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      )}

      {/* Main Split: Visual Node Graph (Left) + Node Inspector & Dynamic Portal Pickers (Right) */}
      {loadingMeta || loadingFlow ? (
        <div className="py-20 flex flex-col items-center justify-center text-slate-400 text-sm gap-3 bg-[#0F1626] border border-white/10 rounded-2xl">
          <RefreshCw className="w-6 h-6 animate-spin text-orange-400" />
          <span>Loading live HubSpot properties, pipelines, and owners for portal #{portalId}...</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* LEFT: Node-Based Canvas */}
          <div className="lg:col-span-7 space-y-4">
            {/* Workflow Metadata Card */}
            <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                    Workflow Name
                  </label>
                  <input
                    type="text"
                    value={workflowName}
                    onChange={(e) => setWorkflowName(e.target.value)}
                    className="w-full px-3 py-2 bg-[#090D16] border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:border-orange-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                    Target CRM Object
                  </label>
                  <select
                    value={objectType}
                    disabled={mode === 'edit'}
                    onChange={(e) => setObjectType(e.target.value as InternalObjectType)}
                    className="w-full px-3 py-2 bg-[#090D16] border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:border-orange-500 disabled:opacity-60"
                  >
                    <option value="CONTACT">Contact (CONTACT_FLOW • 0-1)</option>
                    <option value="DEAL">Deal (PLATFORM_FLOW • 0-3)</option>
                    <option value="COMPANY">Company (PLATFORM_FLOW • 0-2)</option>
                    <option value="TICKET">Ticket (PLATFORM_FLOW • 0-5)</option>
                  </select>
                </div>
              </div>
              <div className="flex items-center justify-between text-xs text-slate-300 pt-1">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reEnrollment}
                    onChange={(e) => setReEnrollment(e.target.checked)}
                    className="rounded border-white/20 bg-[#090D16] text-orange-500"
                  />
                  <span>Allow record re-enrollment when trigger conditions re-match</span>
                </label>
                <span className="font-mono text-[11px] text-slate-400">
                  Status: {isEnabled ? 'ACTIVE' : 'INACTIVE DRAFT'}
                </span>
              </div>
            </div>

            {/* Trigger Node */}
            <div className="bg-[#0F1626] border border-cyan-500/30 rounded-2xl p-5 shadow-lg space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 font-mono text-[10px] font-bold">
                    ENROLLMENT TRIGGER
                  </span>
                  <select
                    value={triggerLogic}
                    onChange={(e) => setTriggerLogic(e.target.value as 'AND' | 'OR')}
                    className="px-2 py-1 rounded bg-[#090D16] border border-white/10 text-xs text-white"
                  >
                    <option value="AND">Match ALL filters (AND)</option>
                    <option value="OR">Match ANY filter (OR)</option>
                  </select>
                </div>
                <button
                  onClick={handleAddTriggerFilter}
                  className="px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 text-xs font-semibold flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Trigger</span>
                </button>
              </div>

              {filters.length === 0 ? (
                <div className="text-xs text-slate-400 py-2">
                  No property filters configured (Manual enrollment or preserved HubSpot trigger criteria).
                </div>
              ) : (
                <div className="space-y-2">
                  {filters.map((flt, idx) => {
                    const selectedPropMeta = objectProperties.find((p) => p.name === flt.property);
                    const dealStagesOptions =
                      isDealStageTrigger(flt.property) && metadata?.dealPipelines
                        ? metadata.dealPipelines.flatMap((p) =>
                            p.stages.map((s) => ({ label: `${p.label} → ${s.label}`, value: s.id }))
                          )
                        : selectedPropMeta?.options;

                    return (
                      <div
                        key={idx}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center bg-[#090D16] p-2.5 rounded-xl border border-white/5"
                      >
                        <select
                          value={flt.property}
                          onChange={(e) =>
                            setFilters((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, property: e.target.value } : item))
                            )
                          }
                          className="sm:col-span-5 px-2.5 py-1.5 rounded-lg bg-[#131B2E] border border-white/10 text-xs text-white"
                        >
                          {objectProperties.length === 0 && (
                            <option value={flt.property}>{flt.property}</option>
                          )}
                          {objectProperties.map((p) => (
                            <option key={p.name} value={p.name}>
                              {p.label} ({p.name})
                            </option>
                          ))}
                        </select>

                        <select
                          value={flt.operator}
                          onChange={(e) =>
                            setFilters((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, operator: e.target.value } : item))
                            )
                          }
                          className="sm:col-span-3 px-2 py-1.5 rounded-lg bg-[#131B2E] border border-white/10 text-xs text-white"
                        >
                          <option value="EQ">Equals</option>
                          <option value="NEQ">Not Equal</option>
                          <option value="CONTAINS">Contains</option>
                          <option value="IS_KNOWN">Is Known</option>
                          <option value="IS_UNKNOWN">Is Unknown</option>
                          <option value="GT">Greater Than</option>
                          <option value="LT">Less Than</option>
                        </select>

                        {flt.operator !== 'IS_KNOWN' && flt.operator !== 'IS_UNKNOWN' ? (
                          dealStagesOptions && dealStagesOptions.length > 0 ? (
                            <select
                              value={flt.value || ''}
                              onChange={(e) =>
                                setFilters((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item))
                                )
                              }
                              className="sm:col-span-3 px-2 py-1.5 rounded-lg bg-[#131B2E] border border-white/10 text-xs text-white"
                            >
                              <option value="">Select value...</option>
                              {dealStagesOptions.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              value={flt.value ?? ''}
                              onChange={(e) =>
                                setFilters((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, value: e.target.value } : item))
                                )
                              }
                              placeholder="Value..."
                              className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-[#131B2E] border border-white/10 text-xs text-white"
                            />
                          )
                        ) : (
                          <div className="sm:col-span-3 text-[11px] text-slate-500 px-2">No value needed</div>
                        )}

                        <button
                          onClick={() => handleRemoveTriggerFilter(idx)}
                          className="sm:col-span-1 p-1.5 rounded-lg text-slate-400 hover:text-red-400 hover:bg-red-500/10 flex justify-center"
                          title="Remove trigger condition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Connector Line + Action Nodes */}
            <div className="flex flex-col items-center space-y-2">
              {steps.map((step, idx) => {
                const isSelected = selectedStepId === step.stepId;
                return (
                  <React.Fragment key={step.stepId}>
                    <div className="w-0.5 h-5 bg-white/15" />
                    <div
                      onClick={() => setSelectedStepId(step.stepId)}
                      className={`w-full rounded-2xl p-4 border cursor-pointer transition-all ${
                        isSelected
                          ? 'bg-[#131B2E] border-orange-500 shadow-lg shadow-orange-500/10'
                          : 'bg-[#0F1626] border-white/10 hover:border-white/25'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-8 h-8 rounded-xl bg-[#090D16] border border-white/10 flex items-center justify-center shrink-0">
                            {getStepIcon(step.actionType)}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-mono text-slate-400">STEP #{idx + 1} (ID {step.stepId})</span>
                              <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-mono text-slate-300">
                                {step.actionType}
                              </span>
                            </div>
                            <div className="text-sm font-semibold text-white truncate mt-0.5">
                              {step.description}
                            </div>
                          </div>
                        </div>

                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRemoveAction(step.stepId);
                          }}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition"
                          title="Remove Action"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>

                      {step.actionType === 'IF_THEN_BRANCH' && (
                        <div className="mt-3 pt-3 border-t border-white/5 grid grid-cols-2 gap-2 text-[11px]">
                          <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-300">
                            YES Branch: {step.fields.branch_name || 'Met'} → Next: {step.fields.true_next_step_id || 'End'}
                          </div>
                          <div className="p-2 rounded-lg bg-slate-500/10 border border-white/10 text-slate-300">
                            NO Branch: None met → Next: {step.fields.false_next_step_id || 'End'}
                          </div>
                        </div>
                      )}
                    </div>
                  </React.Fragment>
                );
              })}

              {/* Add Node Toolbar */}
              <div className="w-0.5 h-5 bg-white/15" />
              <div className="w-full p-4 rounded-2xl border border-dashed border-white/15 bg-[#090D16]/60 space-y-2.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 text-center">
                  Add Action or Branch Node (Official HubSpot v4 Actions)
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {ACTION_CATALOG.map((item) => (
                    <button
                      key={item.type}
                      onClick={() => handleAddAction(item.type)}
                      className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-orange-500/20 hover:border-orange-500/40 text-xs text-slate-200 border border-white/10 flex items-center gap-1.5 transition"
                      title={item.description}
                    >
                      {item.type === 'IF_THEN_BRANCH' ? (
                        <GitBranch className="w-3.5 h-3.5 text-pink-400" />
                      ) : (
                        <Plus className="w-3.5 h-3.5 text-orange-400" />
                      )}
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* RIGHT: Node Configuration Inspector */}
          <div className="lg:col-span-5">
            <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5 sticky top-4 space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-white/5">
                <h3 className="text-sm font-bold text-white">Action Node Inspector</h3>
                {selectedStep && (
                  <span className="text-[11px] font-mono text-orange-400">Step ID: {selectedStep.stepId}</span>
                )}
              </div>

              {!selectedStep ? (
                <div className="py-12 text-center text-xs text-slate-400">
                  Select any workflow action node on the left to edit its live HubSpot properties and parameters.
                </div>
              ) : selectedStep.isUnsupportedForEdit ? (
                <div className="space-y-3 text-xs">
                  <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-200">
                    Preserved Native HubSpot Action ({selectedStep.hubspotActionTypeId || selectedStep.actionType}).
                    HuboVerse retains this action verbatim so complex HubSpot configurations are never lost.
                  </div>
                  <pre className="p-3 rounded-xl bg-[#090D16] border border-white/5 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-64">
                    {JSON.stringify(selectedStep.rawAction, null, 2)}
                  </pre>
                </div>
              ) : (
                <div className="space-y-4 text-xs">
                  <div>
                    <label className="block text-slate-400 font-semibold mb-1">Step Description</label>
                    <input
                      type="text"
                      value={selectedStep.description}
                      onChange={(e) =>
                        setSteps((prev) =>
                          prev.map((s) =>
                            s.stepId === selectedStep.stepId ? { ...s, description: e.target.value } : s
                          )
                        )
                      }
                      className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                    />
                  </div>

                  {selectedStep.actionType === 'DELAY' && (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Duration</label>
                        <input
                          type="number"
                          min={1}
                          value={selectedStep.fields.duration_value ?? 1}
                          onChange={(e) =>
                            handleUpdateStepField(selectedStep.stepId, 'duration_value', Number(e.target.value))
                          }
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Unit</label>
                        <select
                          value={selectedStep.fields.duration_unit || 'DAYS'}
                          onChange={(e) =>
                            handleUpdateStepField(selectedStep.stepId, 'duration_unit', e.target.value)
                          }
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        >
                          <option value="MINUTES">Minutes</option>
                          <option value="HOURS">Hours</option>
                          <option value="DAYS">Days</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {selectedStep.actionType === 'SET_PROPERTY' && (
                    <div className="space-y-3">
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">
                          Target CRM Property ({objectType})
                        </label>
                        <select
                          value={selectedStep.fields.property_name || ''}
                          onChange={(e) =>
                            handleUpdateStepField(selectedStep.stepId, 'property_name', e.target.value)
                          }
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        >
                          {objectProperties
                            .filter((p) => !p.readOnly)
                            .map((p) => (
                              <option key={p.name} value={p.name}>
                                {p.label} ({p.name})
                              </option>
                            ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">New Value</label>
                        <input
                          type="text"
                          value={selectedStep.fields.value ?? ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'value', e.target.value)}
                          placeholder="Enter property value..."
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                    </div>
                  )}

                  {selectedStep.actionType === 'ASSIGN_OWNER' && (
                    <div>
                      <label className="block text-slate-400 font-semibold mb-1">
                        Assign to Live HubSpot Owner
                      </label>
                      <select
                        value={selectedStep.fields.owner_id || ''}
                        onChange={(e) => {
                          handleUpdateStepField(selectedStep.stepId, 'owner_id', e.target.value);
                          handleUpdateStepField(selectedStep.stepId, 'value', e.target.value);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                      >
                        <option value="">Select Owner...</option>
                        {(metadata?.owners || []).map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.firstName} {o.lastName} ({o.email}) — ID #{o.id}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {selectedStep.actionType === 'CREATE_TASK' && (
                    <div className="space-y-3">
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Task Subject</label>
                        <input
                          type="text"
                          value={selectedStep.fields.subject || ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'subject', e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Task Notes</label>
                        <textarea
                          rows={3}
                          value={selectedStep.fields.body || ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'body', e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-slate-400 font-semibold mb-1">Task Type</label>
                          <select
                            value={selectedStep.fields.task_type || 'TODO'}
                            onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'task_type', e.target.value)}
                            className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                          >
                            <option value="TODO">To-do</option>
                            <option value="CALL">Call</option>
                            <option value="EMAIL">Email</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-slate-400 font-semibold mb-1">Assignee (Owner)</label>
                          <select
                            value={selectedStep.fields.owner_id || ''}
                            onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'owner_id', e.target.value)}
                            className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                          >
                            <option value="">Record Owner / Unassigned</option>
                            {(metadata?.owners || []).map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.firstName} {o.lastName}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>
                  )}

                  {selectedStep.actionType === 'SEND_INTERNAL_NOTIFICATION' && (
                    <div className="space-y-3">
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Notification Subject</label>
                        <input
                          type="text"
                          value={selectedStep.fields.subject || ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'subject', e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Alert Message</label>
                        <textarea
                          rows={3}
                          value={selectedStep.fields.message || ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'message', e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                    </div>
                  )}

                  {selectedStep.actionType === 'SEND_MARKETING_EMAIL' && (
                    <div>
                      <label className="block text-slate-400 font-semibold mb-1">Automated Marketing Email</label>
                      {metadata?.marketingEmails && metadata.marketingEmails.length > 0 ? (
                        <select
                          value={selectedStep.fields.email_id || ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'email_id', e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        >
                          {metadata.marketingEmails.map((em) => (
                            <option key={em.id} value={em.id}>
                              {em.name} (ID: {em.id})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300">
                          No marketing emails available via API (check Marketing Hub tier / `content` scope) or enter Email Content ID:
                          <input
                            type="text"
                            value={selectedStep.fields.email_id || ''}
                            onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'email_id', e.target.value)}
                            placeholder="HubSpot Email ID"
                            className="mt-2 w-full px-3 py-1.5 rounded-lg bg-[#090D16] border border-white/10 text-white"
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {selectedStep.actionType === 'IF_THEN_BRANCH' && (
                    <div className="space-y-3">
                      <div>
                        <label className="block text-slate-400 font-semibold mb-1">Branch Label (max 50 chars)</label>
                        <input
                          type="text"
                          maxLength={50}
                          value={selectedStep.fields.branch_name || ''}
                          onChange={(e) => handleUpdateStepField(selectedStep.stepId, 'branch_name', e.target.value)}
                          className="w-full px-3 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-slate-400 font-semibold mb-1">Condition Property</label>
                          <select
                            value={selectedStep.fields.conditions?.[0]?.property || ''}
                            onChange={(e) =>
                              handleUpdateStepField(selectedStep.stepId, 'conditions', [
                                {
                                  ...(selectedStep.fields.conditions?.[0] || { operator: 'EQ', value: '' }),
                                  property: e.target.value,
                                },
                              ])
                            }
                            className="w-full px-2.5 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                          >
                            {objectProperties.map((p) => (
                              <option key={p.name} value={p.name}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-slate-400 font-semibold mb-1">Value</label>
                          <input
                            type="text"
                            value={selectedStep.fields.conditions?.[0]?.value || ''}
                            onChange={(e) =>
                              handleUpdateStepField(selectedStep.stepId, 'conditions', [
                                {
                                  ...(selectedStep.fields.conditions?.[0] || { property: 'lifecyclestage', operator: 'EQ' }),
                                  value: e.target.value,
                                },
                              ])
                            }
                            className="w-full px-2.5 py-2 rounded-xl bg-[#090D16] border border-white/10 text-white"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {metadata?.limitations && metadata.limitations.length > 0 && (
                <div className="pt-3 border-t border-white/5 text-[11px] text-amber-400/90 space-y-1">
                  <div className="font-semibold">Portal Metadata Scope Notes:</div>
                  {metadata.limitations.map((lim, idx) => (
                    <div key={idx}>• {lim}</div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Preview & Explicit Approval Modal */}
      {showPreviewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-[#0F1626] border border-white/10 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="p-5 border-b border-white/10 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-white">
                  {mode === 'edit' ? 'Review Changes Before Updating HubSpot' : 'Preview & Approve New HubSpot Workflow'}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Target Portal: #{portalId} ({portalName}) • Official HubSpot /automation/v4/flows
                </p>
              </div>
              <button
                onClick={() => setShowPreviewModal(false)}
                className="text-slate-400 hover:text-white text-xs px-2 py-1"
              >
                Close
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {validationResult && !validationResult.ok && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300">
                  Cannot deploy due to validation errors: {validationResult.errors.join(' | ')}
                </div>
              )}

              {mode === 'edit' && beforeFlow && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <div className="text-[11px] font-semibold uppercase text-slate-400 mb-1">Before (HubSpot Remote)</div>
                    <pre className="p-3 rounded-xl bg-[#090D16] border border-white/10 font-mono text-[11px] text-slate-300 max-h-60 overflow-auto">
                      {JSON.stringify(
                        {
                          name: beforeFlow.name,
                          revisionId: beforeFlow.revisionId,
                          isEnabled: beforeFlow.isEnabled,
                          actionsCount: beforeFlow.actions?.length || 0,
                          actions: beforeFlow.actions,
                        },
                        null,
                        2
                      )}
                    </pre>
                  </div>
                  <div>
                    <div className="text-[11px] font-semibold uppercase text-emerald-400 mb-1">After (Proposed Update)</div>
                    <pre className="p-3 rounded-xl bg-[#090D16] border border-emerald-500/20 font-mono text-[11px] text-emerald-200 max-h-60 overflow-auto">
                      {JSON.stringify(
                        {
                          name: previewPayload?.name,
                          revisionId: previewPayload?.revisionId || revisionId,
                          isEnabled: previewPayload?.isEnabled,
                          actionsCount: previewPayload?.actions?.length || 0,
                          actions: previewPayload?.actions,
                        },
                        null,
                        2
                      )}
                    </pre>
                  </div>
                </div>
              )}

              {mode === 'create' && previewPayload && (
                <div>
                  <div className="text-[11px] font-semibold uppercase text-slate-400 mb-1">
                    Verified HubSpot v4 Payload (isEnabled: false Draft)
                  </div>
                  <pre className="p-3 rounded-xl bg-[#090D16] border border-white/10 font-mono text-[11px] text-cyan-200 max-h-64 overflow-auto">
                    {JSON.stringify(previewPayload, null, 2)}
                  </pre>
                </div>
              )}

              <label className="flex items-start gap-2.5 p-3.5 rounded-xl bg-orange-500/10 border border-orange-500/30 text-orange-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={explicitApproved}
                  onChange={(e) => setExplicitApproved(e.target.checked)}
                  className="mt-0.5 rounded border-orange-500/40 bg-[#090D16]"
                />
                <span>
                  I explicitly approve submitting this workflow configuration to HubSpot Portal #{portalId}.
                  {mode === 'create' && ' It will be created in an INACTIVE draft state for safety.'}
                </span>
              </label>
            </div>

            <div className="p-4 border-t border-white/10 flex items-center justify-end gap-2 bg-[#090D16]">
              <button
                onClick={() => setShowPreviewModal(false)}
                className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                disabled={!explicitApproved || isSubmitting || Boolean(validationResult && !validationResult.ok)}
                onClick={() => handleSaveToHubSpot(isEnabled)}
                className="px-5 py-2 rounded-xl bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                <span>
                  {isSubmitting
                    ? 'Submitting to HubSpot...'
                    : mode === 'edit'
                    ? 'Approve & Save to HubSpot'
                    : 'Approve & Save Draft in HubSpot'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
