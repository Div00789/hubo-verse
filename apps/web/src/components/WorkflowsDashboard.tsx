'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Workflow,
  Plus,
  RefreshCw,
  Search,
  CheckCircle2,
  PauseCircle,
  Edit3,
  AlertCircle,
  ExternalLink,
  ShieldAlert,
  History,
  Power,
} from 'lucide-react';
import type { HubSpotWorkflowV4Summary, WorkflowChangeAuditEntry } from '@huboverse/types';
import { VisualWorkflowBuilder } from './VisualWorkflowBuilder';

interface WorkflowsDashboardProps {
  portalId: string;
  portalName: string;
  isPortalConnected: boolean;
}

type FetchState = 'idle' | 'loading' | 'verified' | 'permission_denied' | 'needs_reauth' | 'error';

export const WorkflowsDashboard: React.FC<WorkflowsDashboardProps> = ({
  portalId,
  portalName,
  isPortalConnected,
}) => {
  const [workflows, setWorkflows] = useState<HubSpotWorkflowV4Summary[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [activeCount, setActiveCount] = useState<number>(0);
  const [inactiveCount, setInactiveCount] = useState<number>(0);
  const [fetchState, setFetchState] = useState<FetchState>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [searchTerm, setSearchTerm] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'INACTIVE'>('ALL');

  const [builderMode, setBuilderMode] = useState<'list' | 'create' | 'edit'>('list');
  const [editingFlowId, setEditingFlowId] = useState<string | undefined>(undefined);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [showAuditLogs, setShowAuditLogs] = useState(false);
  const [auditLogs, setAuditLogs] = useState<WorkflowChangeAuditEntry[]>([]);
  const [activationTarget, setActivationTarget] = useState<HubSpotWorkflowV4Summary | null>(null);
  const [isToggling, setIsToggling] = useState(false);

  const activePortalRef = useRef(portalId);

  const fetchWorkflows = useCallback(
    async (targetPortalId: string, signal?: AbortSignal) => {
      if (!targetPortalId || !isPortalConnected) {
        setWorkflows([]);
        setFetchState(targetPortalId ? 'needs_reauth' : 'idle');
        return;
      }

      activePortalRef.current = targetPortalId;
      setFetchState('loading');
      setErrorMessage(null);

      try {
        const res = await fetch(
          `/api/hubspot/workflows?portalId=${encodeURIComponent(targetPortalId)}`,
          { signal }
        );
        if (activePortalRef.current !== targetPortalId) return;

        const data = await res.json();
        if (res.ok && data.success) {
          setWorkflows(data.workflows || []);
          setTotalCount(data.total ?? 0);
          setActiveCount(data.active ?? 0);
          setInactiveCount(data.inactive ?? 0);
          setFetchState('verified');
        } else if (data.error === 'PERMISSION_DENIED') {
          setWorkflows([]);
          setErrorMessage(data.message);
          setFetchState('permission_denied');
        } else if (res.status === 401 || data.error === 'NEEDS_REAUTH') {
          setWorkflows([]);
          setErrorMessage(data.message);
          setFetchState('needs_reauth');
        } else {
          setWorkflows([]);
          setErrorMessage(data.message || 'Unable to fetch workflows.');
          setFetchState('error');
        }
      } catch (err: any) {
        if (err.name !== 'AbortError' && activePortalRef.current === targetPortalId) {
          setWorkflows([]);
          setErrorMessage(err.message || 'Unable to Fetch Data');
          setFetchState('error');
        }
      }
    },
    [isPortalConnected]
  );

  const fetchAuditLogs = useCallback(async () => {
    if (!portalId) return;
    try {
      const res = await fetch(`/api/hubspot/workflows/audit-logs?portalId=${encodeURIComponent(portalId)}`);
      if (res.ok) {
        const data = await res.json();
        setAuditLogs(data.logs || []);
      }
    } catch {
      // Ignore log error
    }
  }, [portalId]);

  // Clear previous portal state immediately on portal switch
  useEffect(() => {
    setWorkflows([]);
    setTotalCount(0);
    setActiveCount(0);
    setInactiveCount(0);
    setBuilderMode('list');
    setEditingFlowId(undefined);
    setErrorMessage(null);

    const controller = new AbortController();
    fetchWorkflows(portalId, controller.signal);
    return () => controller.abort();
  }, [portalId, fetchWorkflows]);

  const handleToggleActivation = async (wf: HubSpotWorkflowV4Summary) => {
    setIsToggling(true);
    try {
      const res = await fetch(`/api/hubspot/workflows/${encodeURIComponent(wf.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          portalId,
          action: wf.isEnabled ? 'deactivate' : 'activate',
          isEnabled: !wf.isEnabled,
          expectedRevisionId: wf.revisionId,
          approved: true,
        }),
      });
      const data = await res.json();
      setActivationTarget(null);
      if (res.ok && data.success) {
        setToastMsg(data.verificationNotes || `Workflow "${wf.name}" updated in HubSpot.`);
        setTimeout(() => setToastMsg(null), 4000);
        fetchWorkflows(portalId);
      } else {
        setToastMsg(data.message || 'Unable to change workflow status.');
        setTimeout(() => setToastMsg(null), 5000);
      }
    } catch (err: any) {
      setActivationTarget(null);
      setToastMsg(err.message || 'Error updating workflow status.');
    } finally {
      setIsToggling(false);
    }
  };

  if (builderMode === 'create' || builderMode === 'edit') {
    return (
      <VisualWorkflowBuilder
        portalId={portalId}
        portalName={portalName}
        mode={builderMode}
        flowId={editingFlowId}
        onBack={() => {
          setBuilderMode('list');
          setEditingFlowId(undefined);
        }}
        onSaved={(msg) => {
          setToastMsg(msg);
          setTimeout(() => setToastMsg(null), 5000);
          setBuilderMode('list');
          setEditingFlowId(undefined);
          fetchWorkflows(portalId);
        }}
      />
    );
  }

  const filteredWorkflows = workflows.filter((wf) => {
    const matchesSearch =
      !searchTerm.trim() ||
      wf.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      wf.id.includes(searchTerm.trim());
    const matchesType = typeFilter === 'ALL' || wf.type === typeFilter;
    const matchesStatus =
      statusFilter === 'ALL' ||
      (statusFilter === 'ACTIVE' && wf.isEnabled) ||
      (statusFilter === 'INACTIVE' && !wf.isEnabled);
    return matchesSearch && matchesType && matchesStatus;
  });

  const formatDate = (iso?: string) => {
    if (!iso) return 'Not Available';
    try {
      return new Date(iso).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {toastMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toastMsg}</span>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">HubSpot Workflows Manager</h1>
          <p className="text-xs text-slate-400 mt-1">
            Live workflow inventory &amp; visual editor via HubSpot Automation v4 API •{' '}
            <span className="font-mono text-slate-300">
              {portalId ? `Portal #${portalId} (${portalName})` : 'No Portal Selected'}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => {
              setShowAuditLogs(!showAuditLogs);
              if (!showAuditLogs) fetchAuditLogs();
            }}
            className="px-3.5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium border border-white/10 flex items-center gap-1.5 transition"
          >
            <History className="w-4 h-4 text-cyan-400" />
            <span>Change Audit Logs</span>
          </button>

          <button
            onClick={() => fetchWorkflows(portalId)}
            disabled={fetchState === 'loading' || !portalId}
            className="px-3.5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium border border-white/10 flex items-center gap-1.5 transition disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${fetchState === 'loading' ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            onClick={() => {
              setEditingFlowId(undefined);
              setBuilderMode('create');
            }}
            disabled={!portalId || fetchState === 'needs_reauth'}
            className="px-4 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold shadow-lg shadow-orange-600/20 flex items-center gap-1.5 transition disabled:opacity-50"
          >
            <Plus className="w-4 h-4" />
            <span>Create Workflow</span>
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Total Workflows</span>
            <Workflow className="w-4 h-4 text-orange-400" />
          </div>
          <div className="text-2xl font-bold text-white mt-2">
            {fetchState === 'loading' ? (
              <div className="h-7 w-16 bg-white/5 animate-pulse rounded" />
            ) : fetchState === 'verified' ? (
              totalCount.toLocaleString()
            ) : (
              <span className="text-sm text-amber-400 font-medium">
                {fetchState === 'permission_denied'
                  ? 'Permission Required'
                  : fetchState === 'needs_reauth'
                  ? 'Reconnect HubSpot'
                  : 'Unable to Fetch Data'}
              </span>
            )}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">GET /automation/v4/flows</div>
        </div>

        <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Active Workflows</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-2xl font-bold text-emerald-400 mt-2">
            {fetchState === 'loading' ? (
              <div className="h-7 w-16 bg-white/5 animate-pulse rounded" />
            ) : fetchState === 'verified' ? (
              activeCount.toLocaleString()
            ) : (
              <span className="text-sm text-slate-400 font-normal">—</span>
            )}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">isEnabled: true</div>
        </div>

        <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Inactive Workflows</span>
            <PauseCircle className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-2xl font-bold text-slate-200 mt-2">
            {fetchState === 'loading' ? (
              <div className="h-7 w-16 bg-white/5 animate-pulse rounded" />
            ) : fetchState === 'verified' ? (
              inactiveCount.toLocaleString()
            ) : (
              <span className="text-sm text-slate-400 font-normal">—</span>
            )}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">Drafts &amp; paused flows</div>
        </div>
      </div>

      {/* Missing Permission / Reauth States */}
      {(fetchState === 'permission_denied' || fetchState === 'needs_reauth' || fetchState === 'error') && (
        <div className="p-5 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div className="text-xs text-amber-200 space-y-1">
              <div className="font-bold text-amber-300 text-sm">
                {fetchState === 'permission_denied'
                  ? 'Permission Required (automation OAuth scope)'
                  : fetchState === 'needs_reauth'
                  ? 'Reconnect HubSpot Account'
                  : 'Unable to Fetch Workflows'}
              </div>
              <div>{errorMessage}</div>
            </div>
          </div>
          <button
            onClick={() => (window.location.href = '/api/auth/hubspot/authorize')}
            className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shrink-0"
          >
            Reconnect HubSpot OAuth
          </button>
        </div>
      )}

      {/* Optional Audit Logs Drawer */}
      {showAuditLogs && (
        <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white">Workflow Change Audit Logs (Portal #{portalId})</h3>
            <span className="text-xs text-slate-400">{auditLogs.length} recorded changes</span>
          </div>
          {auditLogs.length === 0 ? (
            <div className="text-xs text-slate-400 py-4">No workflow modifications logged yet for this portal.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#090D16] text-slate-400 uppercase text-[10px]">
                  <tr>
                    <th className="py-2 px-3">Timestamp</th>
                    <th className="py-2 px-3">User</th>
                    <th className="py-2 px-3">Action</th>
                    <th className="py-2 px-3">Workflow</th>
                    <th className="py-2 px-3">Verification</th>
                    <th className="py-2 px-3">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 text-slate-300">
                  {auditLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="py-2 px-3 font-mono text-[11px]">{formatDate(log.timestamp)}</td>
                      <td className="py-2 px-3">{log.userId}</td>
                      <td className="py-2 px-3 font-mono">{log.action}</td>
                      <td className="py-2 px-3 font-medium text-white">{log.workflowName} (#{log.workflowId})</td>
                      <td className="py-2 px-3">
                        <span className="px-2 py-0.5 rounded text-[10px] bg-emerald-500/10 text-emerald-400">
                          {log.verificationResult}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-slate-400">{log.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Search & Filters + Workflows Table */}
      <div className="bg-[#0F1626] border border-white/10 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row gap-3 justify-between">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search workflows by name or flow ID..."
              className="w-full pl-9 pr-3 py-2 bg-[#090D16] border border-white/10 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-orange-500"
            />
          </div>

          <div className="flex flex-wrap gap-2">
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="px-3 py-2 bg-[#090D16] border border-white/10 rounded-xl text-xs text-white"
            >
              <option value="ALL">All Types</option>
              <option value="CONTACT_FLOW">Contact Flow</option>
              <option value="PLATFORM_FLOW">Platform Flow (Deal/Company/Ticket)</option>
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className="px-3 py-2 bg-[#090D16] border border-white/10 rounded-xl text-xs text-white"
            >
              <option value="ALL">All Statuses</option>
              <option value="ACTIVE">Active Only</option>
              <option value="INACTIVE">Inactive Only</option>
            </select>
          </div>
        </div>

        {fetchState === 'loading' ? (
          <div className="py-12 flex flex-col items-center justify-center text-slate-400 text-xs gap-3">
            <RefreshCw className="w-5 h-5 animate-spin text-orange-400" />
            <span>Retrieving live workflows from HubSpot portal #{portalId}...</span>
          </div>
        ) : filteredWorkflows.length === 0 ? (
          <div className="py-12 text-center text-xs text-slate-400">
            {fetchState === 'verified'
              ? 'No workflows found matching the current filters in this HubSpot portal.'
              : 'Connect a HubSpot account with the automation scope to manage workflows.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#090D16] text-slate-400 uppercase tracking-wider font-semibold border-b border-white/5">
                <tr>
                  <th className="py-3 px-4">Workflow Name</th>
                  <th className="py-3 px-4">Workflow Type</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Last Modified</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-slate-300">
                {filteredWorkflows.map((wf) => (
                  <tr key={wf.id} className="hover:bg-white/[0.02] transition">
                    <td className="py-3 px-4">
                      <div className="font-semibold text-white">{wf.name}</div>
                      <div className="text-[10px] font-mono text-slate-500">ID: {wf.id}</div>
                    </td>
                    <td className="py-3 px-4">
                      <span className="px-2 py-0.5 rounded bg-white/5 border border-white/10 font-mono text-[11px]">
                        {wf.type}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                          wf.isEnabled
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-slate-500/10 text-slate-400 border border-white/10'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            wf.isEnabled ? 'bg-emerald-400' : 'bg-slate-500'
                          }`}
                        />
                        {wf.isEnabled ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-400">{formatDate(wf.updatedAt || wf.createdAt)}</td>
                    <td className="py-3 px-4">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => {
                            setEditingFlowId(wf.id);
                            setBuilderMode('edit');
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-orange-500/20 text-white border border-white/10 hover:border-orange-500/40 flex items-center gap-1 transition"
                        >
                          <Edit3 className="w-3.5 h-3.5 text-orange-400" />
                          <span>View / Edit</span>
                        </button>
                        <button
                          onClick={() => setActivationTarget(wf)}
                          className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 border border-white/10 flex items-center gap-1 transition"
                          title={wf.isEnabled ? 'Deactivate Workflow' : 'Activate Workflow'}
                        >
                          <Power className={`w-3.5 h-3.5 ${wf.isEnabled ? 'text-amber-400' : 'text-emerald-400'}`} />
                          <span>{wf.isEnabled ? 'Pause' : 'Activate'}</span>
                        </button>
                        <a
                          href={`https://app.hubspot.com/workflows/${portalId}/platform/flow/${wf.id}/edit`}
                          target="_blank"
                          rel="noreferrer"
                          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/5"
                          title="View in HubSpot"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Explicit Activation / Deactivation Confirmation Modal */}
      {activationTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="bg-[#0F1626] border border-white/10 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center gap-2 text-amber-400 font-bold text-sm">
              <AlertCircle className="w-5 h-5" />
              <span>
                Confirm Workflow {activationTarget.isEnabled ? 'Deactivation' : 'Activation'}
              </span>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              You are about to {activationTarget.isEnabled ? 'deactivate' : 'ACTIVATE'} live workflow{' '}
              <strong>{activationTarget.name}</strong> (ID #{activationTarget.id}) inside HubSpot Portal #{portalId}.
              {!activationTarget.isEnabled && ' Once activated, matching CRM records will immediately begin enrolling.'}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setActivationTarget(null)}
                className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                disabled={isToggling}
                onClick={() => handleToggleActivation(activationTarget)}
                className="px-4 py-2 rounded-xl bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold disabled:opacity-50"
              >
                {isToggling
                  ? 'Updating HubSpot...'
                  : activationTarget.isEnabled
                  ? 'Confirm Deactivate'
                  : 'Confirm Activate'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
