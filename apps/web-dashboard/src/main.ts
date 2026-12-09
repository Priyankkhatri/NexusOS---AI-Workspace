/**
 * NexusOS Web Dashboard — Main Application Module
 *
 * Implements all dashboard views: Overview, Tasks, Approvals, Activity.
 * Uses the DashboardAPIClient for all data fetching through authenticated Backend REST API.
 *
 * 053-SEC-01: All mutations route through Backend REST API with authentication.
 * 053-SEC-04: All dynamic content is XSS-sanitized before DOM insertion.
 * 053-SEC-05: No secrets stored in localStorage or URL params.
 */

import {
  DashboardAPIClient,
  sanitizeHTML,
  formatRelativeTime,
  DashboardAPIError,
  parseApprovalItemResponse,
  type DashboardSummaryResponse,
  type TaskItemResponse,
  type ActivityItemResponse,
  type PaginatedResponse,
  type ApprovalDecisionRequest,
  type ApprovalDecisionResult,
  type AgentRecord,
  type DelegationSummary,
  type MemorySearchResultItem,
  type MemoryRecord,
  type MemoryClass,
  type MemorySensitivity,
  type MemoryStatus,
  type MemoryGraphNode,
  type MemoryGraphEdge,
  type MemoryGraphNodeType,
  type MemoryGraphEdgeType,
} from './api/client.js';
import {
  ApprovalExpiryManager,
  isValidExpiryTimestamp,
  isApprovalExpired,
  isApprovalActionable as checkApprovalActionable,
  formatRemainingExpirySeconds,
  getApprovalNow,
  setApprovalClock,
  resetApprovalClock,
} from './approval-expiry.js';
import { TelemetryStreamClient, type ConnectionState } from './telemetry-stream-client.js';
import {
  type TelemetryStreamEvent,
  type AgentStatusChangedPayload,
  type DelegationCreatedPayload,
  type DelegationProgressPayload,
  type DelegationCompletedPayload,
  type DelegationFailedPayload,
  type DelegationCancelledPayload,
  type TaskStatusChangedPayload,
  type ApprovalRequestedPayload,
  type ApprovalDecidedPayload,
  type GraphEvolvedPayload,
  type TelemetrySamplePayload,
  type StreamResetPayload,
} from '@nexusos/contracts';

// ============================================================
// App State
// ============================================================

export interface ApprovalViewModel {
  promptId: string;
  taskId?: string;
  title: string;
  description?: string;
  riskTier: string;
  actionIdentifier: string;
  capabilityId?: string;
  runtimeCategory?: string;
  targetAgentId?: string;
  submittedBy?: string;
  nonce?: string;
  leaseHeader?: Record<string, unknown>;
  createdAt: number | string;
  expiresAt: number;
  state: string; // 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED' | 'RECONCILING'
  receiptHash?: string;
  policyDecision?: {
    allowed: boolean;
    reason?: string;
    policyVersion: string;
    policyHash: string;
  };
}

interface AppState {
  currentView:
    | 'overview'
    | 'tasks'
    | 'approvals'
    | 'activity'
    | 'agents'
    | 'delegations'
    | 'memory'
    | 'graph';
  summary: DashboardSummaryResponse | null;
  tasks: TaskItemResponse[];
  tasksCursor: string | undefined;
  tasksTotal: number;
  taskFilter: string;
  approvals: ApprovalViewModel[];
  activity: ActivityItemResponse[];
  activityCursor: string | undefined;
  activityTotal: number;
  agents: AgentRecord[];
  agentRoleFilter: string;
  agentStatusFilter: string;
  agentsRequestId: number;
  delegations: DelegationSummary[];
  delegationStatusFilter: string;
  delegationsRequestId: number;
  selectedSessionId?: string;
  // Memory Explorer State (Task 063 Phase 3)
  memoryItems: MemorySearchResultItem[];
  memoryTotal: number;
  memorySearchQuery: string;
  memoryClassFilter: string;
  memorySensitivityFilter: string;
  memoryStatusFilter: string;
  selectedMemoryRecord: MemoryRecord | null;
  memoryRequestId: number;
  // Knowledge Graph State (Task 063 Phase 3)
  graphNodes: MemoryGraphNode[];
  graphEdges: MemoryGraphEdge[];
  graphNodeTypeFilter: string;
  graphEdgeTypeFilter: string;
  graphDepth: number;
  selectedGraphNode: MemoryGraphNode | null;
  selectedGraphEdge: MemoryGraphEdge | null;
  graphViewMode: 'visual' | 'table';
  graphRequestId: number;
  isLoading: boolean;
  pollingInterval: ReturnType<typeof setInterval> | null;
  // Freshness Tracking (Task 067 Phase 3C)
  lastRestSnapshotAt: string | null;
  lastLiveEventAt: string | null;
  openTaskId?: string;
}

const state: AppState = {
  currentView: 'overview',
  summary: null,
  tasks: [],
  tasksCursor: undefined,
  tasksTotal: 0,
  taskFilter: '',
  approvals: [],
  activity: [],
  activityCursor: undefined,
  activityTotal: 0,
  agents: [],
  agentRoleFilter: '',
  agentStatusFilter: '',
  agentsRequestId: 0,
  delegations: [],
  delegationStatusFilter: '',
  delegationsRequestId: 0,
  selectedSessionId: undefined,
  memoryItems: [],
  memoryTotal: 0,
  memorySearchQuery: '',
  memoryClassFilter: '',
  memorySensitivityFilter: '',
  memoryStatusFilter: 'ACTIVE',
  selectedMemoryRecord: null,
  memoryRequestId: 0,
  graphNodes: [],
  graphEdges: [],
  graphNodeTypeFilter: '',
  graphEdgeTypeFilter: '',
  graphDepth: 2,
  selectedGraphNode: null,
  selectedGraphEdge: null,
  graphViewMode: 'visual',
  graphRequestId: 0,
  isLoading: false,
  pollingInterval: null,
  lastRestSnapshotAt: null,
  lastLiveEventAt: null,
  openTaskId: undefined,
};

// ============================================================
// API Client Configuration
// ============================================================

/**
 * Auth token getter — 053-SEC-05: Token is only held in memory (closure), never persisted.
 * In production, this would come from an OAuth2 PKCE flow or session cookie.
 */
let _authToken: string | null = null;

function getAuthToken(): string | null {
  return _authToken;
}

/**
 * Set the auth token from a secure authentication flow (e.g., callback).
 * Exposed for integration but never called from localStorage.
 */
export function setAuthToken(token: string): void {
  _authToken = token;
}

const apiClient = new DashboardAPIClient({
  baseUrl: (typeof window !== 'undefined' && window.location.origin) || 'http://localhost:3000',
  tenantId: 'default-tenant',
  getAuthToken,
});

// ============================================================
// Real-Time Telemetry Stream Client (Task 067 Phase 3A)
// ============================================================

function updateConnectionIndicator(connState: ConnectionState): void {
  const indicator = document.getElementById('connection-indicator');
  if (!indicator) return;

  // WCAG: polite announcement prevents screen reader disruption
  indicator.setAttribute('aria-live', 'polite');

  indicator.classList.remove(
    'connection-indicator--online',
    'connection-indicator--offline',
    'connection-indicator--connecting',
    'connection-indicator--warning',
    'connection-indicator--degraded',
  );

  switch (connState) {
    case 'CONNECTED_STREAMING':
      indicator.textContent = 'Live';
      indicator.classList.add('connection-indicator--online');
      break;
    case 'CONNECTING':
      indicator.textContent = 'Connecting...';
      indicator.classList.add('connection-indicator--connecting');
      break;
    case 'RECONNECTING':
      indicator.textContent = 'Reconnecting...';
      indicator.classList.add('connection-indicator--warning');
      break;
    case 'DEGRADED_POLLING':
      indicator.textContent = 'Polling (Degraded)';
      indicator.classList.add('connection-indicator--degraded');
      break;
    case 'OFFLINE':
    default:
      indicator.textContent = 'Offline';
      indicator.classList.add('connection-indicator--offline');
      break;
  }
}

function handleConnectionStateChange(connState: ConnectionState, _detail?: string): void {
  if (typeof document !== 'undefined') {
    updateConnectionIndicator(connState);
  }

  // Polling Coordination (Phase 3A: P3A-SEC-10)
  if (connState === 'CONNECTED_STREAMING') {
    // Healthy streaming active; suspend REST polling
    stopPolling();
  } else if (connState === 'DEGRADED_POLLING') {
    // Stream failed/exhausted; resume 15s REST polling fallback
    startPolling();
  } else if (connState === 'OFFLINE') {
    // Client offline or 401 unauthenticated; stop polling
    stopPolling();
  }
}

// ============================================================
// Operator Freshness Tracking (Task 067 Phase 3C)
// ============================================================

function formatFreshnessTime(isoString: string | null): string {
  if (!isoString) return '—';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '—';
  }
}

function updateFreshnessIndicators(): void {
  if (typeof document === 'undefined') return;

  const snapshotEl = document.getElementById('snapshot-freshness');
  if (snapshotEl) {
    snapshotEl.textContent = `Snapshot: ${formatFreshnessTime(state.lastRestSnapshotAt)}`;
  }

  const eventEl = document.getElementById('live-event-freshness');
  if (eventEl) {
    eventEl.textContent = `Event: ${formatFreshnessTime(state.lastLiveEventAt)}`;
  }
}

function recordRestSnapshotSuccess(timestamp?: string): void {
  state.lastRestSnapshotAt = timestamp || new Date().toISOString();
  updateFreshnessIndicators();
}

function recordLiveEventSuccess(occurredAt?: string): void {
  state.lastLiveEventAt = occurredAt || new Date().toISOString();
  updateFreshnessIndicators();
}

// ============================================================
// Real-Time Event Projection Types & Pipeline (Task 067 Phase 3B)
// ============================================================

export type TypedAgentStatusChangedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.agent.status_changed' | 'agent.status_changed';
  payload: AgentStatusChangedPayload;
};

export type TypedDelegationCreatedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.delegation.created' | 'delegation.created';
  payload: DelegationCreatedPayload;
};

export type TypedDelegationProgressEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.delegation.progress' | 'delegation.progress';
  payload: DelegationProgressPayload;
};

export type TypedDelegationCompletedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.delegation.completed' | 'delegation.completed';
  payload: DelegationCompletedPayload;
};

export type TypedDelegationFailedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.delegation.failed' | 'delegation.failed';
  payload: DelegationFailedPayload;
};

export type TypedDelegationCancelledEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.delegation.cancelled' | 'delegation.cancelled';
  payload: DelegationCancelledPayload;
};

export type TypedTaskStatusChangedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.task.status_changed' | 'task.status_changed';
  payload: TaskStatusChangedPayload;
};

export type TypedApprovalRequestedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.approval.requested' | 'approval.requested';
  payload: ApprovalRequestedPayload;
};

export type TypedApprovalDecidedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.approval.decided' | 'approval.decided';
  payload: ApprovalDecidedPayload;
};

export type TypedGraphEvolvedEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.graph.evolved' | 'graph.evolved';
  payload: GraphEvolvedPayload;
};

export type TypedTelemetrySampleEvent = Omit<TelemetryStreamEvent, 'payload' | 'schema_id'> & {
  schema_id: 'nexusos.events.telemetry.sample' | 'telemetry.sample';
  payload: TelemetrySamplePayload;
};

export type TypedTelemetryEvent =
  | TypedAgentStatusChangedEvent
  | TypedDelegationCreatedEvent
  | TypedDelegationProgressEvent
  | TypedDelegationCompletedEvent
  | TypedDelegationFailedEvent
  | TypedDelegationCancelledEvent
  | TypedTaskStatusChangedEvent
  | TypedApprovalRequestedEvent
  | TypedApprovalDecidedEvent
  | TypedGraphEvolvedEvent
  | TypedTelemetrySampleEvent;

const MAX_SEEN_EVENT_IDS = 1000;
const _seenEventIds = new Set<string>();
const _seenEventIdsQueue: string[] = [];

const MAX_TERMINAL_APPROVAL_DECISIONS = 1000;

export interface TerminalApprovalDecisionRecord {
  promptId: string;
  taskId?: string;
  decision: 'ALLOW' | 'DENY';
  state: 'APPROVED' | 'DENIED';
  receiptHash?: string;
  decidedBy?: string;
  userNotes?: string;
  recordedAt: number;
}

const _terminalApprovalDecisions = new Map<string, TerminalApprovalDecisionRecord>();

function recordTerminalApprovalDecision(record: TerminalApprovalDecisionRecord): void {
  if (!record.promptId) return;
  if (_terminalApprovalDecisions.has(record.promptId)) {
    // Idempotent: preserve first authoritative terminal decision
    return;
  }
  _terminalApprovalDecisions.set(record.promptId, record);
  if (_terminalApprovalDecisions.size > MAX_TERMINAL_APPROVAL_DECISIONS) {
    const oldestKey = _terminalApprovalDecisions.keys().next().value;
    if (oldestKey !== undefined) {
      _terminalApprovalDecisions.delete(oldestKey);
    }
  }
}

function getTerminalApprovalDecision(promptId: string): TerminalApprovalDecisionRecord | undefined {
  return _terminalApprovalDecisions.get(promptId);
}

function markAndCheckSeenEvent(eventId: string): boolean {
  if (!eventId) return false;
  if (_seenEventIds.has(eventId)) {
    return true;
  }
  _seenEventIds.add(eventId);
  _seenEventIdsQueue.push(eventId);
  if (_seenEventIdsQueue.length > MAX_SEEN_EVENT_IDS) {
    const oldest = _seenEventIdsQueue.shift();
    if (oldest) _seenEventIds.delete(oldest);
  }
  return false;
}

const _pendingStateEvents = new Map<string, TypedTelemetryEvent>();
let _pendingHistoryEvents: TypedTelemetryEvent[] = [];
let _flushScheduled = false;

let _reconcileGeneration = 0;
let _isReconciling = false;
let _reconcileBuffer: TypedTelemetryEvent[] = [];

function getStateEventKey(event: TypedTelemetryEvent): string | null {
  switch (event.schema_id) {
    case 'nexusos.events.agent.status_changed':
    case 'agent.status_changed':
      return `agent:${event.payload.agentId}`;
    case 'nexusos.events.delegation.progress':
    case 'delegation.progress':
      return `delegation:${event.payload.delegationId}`;
    case 'nexusos.events.task.status_changed':
    case 'task.status_changed':
      return `task:${event.payload.taskId}`;
    case 'nexusos.events.approval.decided':
    case 'approval.decided':
      return `approval:${event.payload.promptId}`;
    case 'nexusos.events.telemetry.sample':
    case 'telemetry.sample':
      return 'telemetry:global';
    default:
      return null;
  }
}

function isHistoryEvent(event: TypedTelemetryEvent): boolean {
  switch (event.schema_id) {
    case 'nexusos.events.delegation.created':
    case 'delegation.created':
    case 'nexusos.events.delegation.completed':
    case 'delegation.completed':
    case 'nexusos.events.delegation.failed':
    case 'delegation.failed':
    case 'nexusos.events.delegation.cancelled':
    case 'delegation.cancelled':
    case 'nexusos.events.approval.requested':
    case 'approval.requested':
    case 'nexusos.events.graph.evolved':
    case 'graph.evolved':
      return true;
    default:
      return false;
  }
}

function eventToActivityItem(event: TypedTelemetryEvent): ActivityItemResponse {
  return {
    event_id: event.event_id,
    schema_id: event.schema_id,
    version: event.version,
    correlation_id: event.correlation_id,
    occurred_at: event.occurred_at,
    producer_id: event.producer_id,
    payload: event.payload as unknown as Record<string, unknown>,
  };
}

function enqueueTelemetryEvent(event: TypedTelemetryEvent): void {
  // Replay / Duplicate safety
  if (event.event_id && markAndCheckSeenEvent(event.event_id)) {
    return;
  }

  // Advance live event freshness for accepted application events
  recordLiveEventSuccess(event.occurred_at);

  // Buffer events arriving while REST reconciliation is in flight
  if (_isReconciling) {
    _reconcileBuffer.push(event);
    if (_reconcileBuffer.length > 100) {
      _reconcileBuffer = _reconcileBuffer.slice(-100);
    }
    return;
  }

  const stateKey = getStateEventKey(event);
  if (stateKey !== null) {
    _pendingStateEvents.set(stateKey, event);
  } else if (isHistoryEvent(event)) {
    _pendingHistoryEvents.push(event);
    if (_pendingHistoryEvents.length > 50) {
      _pendingHistoryEvents = _pendingHistoryEvents.slice(-50);
    }
  }

  scheduleFlush();
}

function scheduleFlush(): void {
  if (_flushScheduled) return;
  _flushScheduled = true;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      _flushScheduled = false;
      flushPendingEvents();
    });
  } else {
    queueMicrotask(() => {
      _flushScheduled = false;
      flushPendingEvents();
    });
  }
}

function flushPendingEvents(): void {
  const historyToProcess = _pendingHistoryEvents;
  _pendingHistoryEvents = [];

  const stateToProcess = Array.from(_pendingStateEvents.values());
  _pendingStateEvents.clear();

  for (const event of historyToProcess) {
    projectHistoryEvent(event);
  }

  for (const event of stateToProcess) {
    projectStateEvent(event);
  }
}

async function handleStreamResetReconciliation(resetPayload: StreamResetPayload): Promise<void> {
  console.warn('[Dashboard SSE] Stream reset received:', resetPayload.reason);

  _pendingStateEvents.clear();
  _pendingHistoryEvents = [];

  const generation = ++_reconcileGeneration;
  _isReconciling = true;
  _reconcileBuffer = [];

  try {
    await loadSummary();
    if (generation !== _reconcileGeneration) return;

    await loadViewData(state.currentView);
    if (generation !== _reconcileGeneration) return;
  } catch (err) {
    console.error('[Dashboard] Error during reset reconciliation:', err);
  } finally {
    if (generation === _reconcileGeneration) {
      _isReconciling = false;
      const buffered = _reconcileBuffer;
      _reconcileBuffer = [];
      for (const event of buffered) {
        // Remove from seen set so the dedup guard does not swallow events
        // that arrived during reconciliation — they were never projected.
        if (event.event_id) {
          _seenEventIds.delete(event.event_id);
          const qIdx = _seenEventIdsQueue.indexOf(event.event_id);
          if (qIdx !== -1) _seenEventIdsQueue.splice(qIdx, 1);
        }
        enqueueTelemetryEvent(event);
      }
    }
  }
}

function projectHistoryEvent(event: TypedTelemetryEvent): void {
  applyActivityItem(eventToActivityItem(event));

  switch (event.schema_id) {
    case 'nexusos.events.delegation.created':
    case 'delegation.created':
      projectDelegationCreated(event.payload, event.occurred_at);
      break;
    case 'nexusos.events.delegation.completed':
    case 'delegation.completed':
      projectDelegationCompleted(event.payload);
      break;
    case 'nexusos.events.delegation.failed':
    case 'delegation.failed':
      projectDelegationFailed(event.payload);
      break;
    case 'nexusos.events.delegation.cancelled':
    case 'delegation.cancelled':
      projectDelegationCancelled(event.payload);
      break;
    case 'nexusos.events.approval.requested':
    case 'approval.requested':
      projectApprovalRequested(event.payload, event.occurred_at);
      break;
    case 'nexusos.events.graph.evolved':
    case 'graph.evolved':
      // Section 11: graph.evolved MUST ONLY project to activity.
      // Do NOT mutate: SVG, D3 layout, graph nodes, graph edges, zoom/pan state.
      break;
  }
}

function projectStateEvent(event: TypedTelemetryEvent): void {
  switch (event.schema_id) {
    case 'nexusos.events.agent.status_changed':
    case 'agent.status_changed':
      projectAgentStatusChanged(event.payload, event.occurred_at);
      break;
    case 'nexusos.events.delegation.progress':
    case 'delegation.progress':
      projectDelegationProgress(event.payload);
      break;
    case 'nexusos.events.task.status_changed':
    case 'task.status_changed':
      projectTaskStatusChanged(event.payload, event.occurred_at);
      break;
    case 'nexusos.events.approval.decided':
    case 'approval.decided':
      projectApprovalDecided(event.payload);
      break;
    case 'nexusos.events.telemetry.sample':
    case 'telemetry.sample':
      projectTelemetrySample(event.payload);
      break;
  }
}

function projectAgentStatusChanged(payload: AgentStatusChangedPayload, occurredAt: string): void {
  const existingAgent = state.agents.find((a) => a.agentId === payload.agentId);
  if (existingAgent) {
    existingAgent.status = payload.status;
    existingAgent.role = payload.role;
    existingAgent.currentLoad = payload.currentLoad;
    existingAgent.activeTaskIds = new Array(payload.activeTaskCount).fill('task');
    existingAgent.lastHeartbeat = payload.lastHeartbeat || occurredAt;
  } else if (state.agents.length < 100) {
    const newAgent: AgentRecord = {
      agentId: payload.agentId,
      tenantId: payload.tenantId,
      workspaceScope:
        payload.workspaceScope && payload.workspaceScope.length > 0
          ? payload.workspaceScope
          : ['default'],
      role: payload.role,
      status: payload.status,
      currentLoad: payload.currentLoad,
      activeTaskIds: new Array(payload.activeTaskCount).fill('task'),
      lastHeartbeat: payload.lastHeartbeat || occurredAt,
      registeredAt: occurredAt,
      version: '1.0.0',
      metadata: {},
      capabilities: [],
    };
    state.agents.push(newAgent);
  }

  if (typeof document === 'undefined') return;

  const card = document.querySelector<HTMLElement>(
    `.agent-card[data-agent-id="${payload.agentId}"]`,
  );
  if (card) {
    const badges = card.querySelector<HTMLElement>('.agent-card__badges');
    if (badges) {
      setSafeHTML(badges, `${getRoleBadge(payload.role)} ${getAgentStatusPill(payload.status)}`);
    }

    const metaItems = card.querySelectorAll<HTMLElement>('.agent-card__meta-item');
    metaItems.forEach((item) => {
      const label = item.querySelector('.agent-card__meta-label');
      const value = item.querySelector('.agent-card__meta-value');
      if (label && value && label.textContent?.trim() === 'Task Load') {
        const loadPct = Math.round(payload.currentLoad * 100);
        value.textContent = `${loadPct}% (${payload.activeTaskCount} active)`;
      } else if (label && value && label.textContent?.trim() === 'Heartbeat') {
        value.textContent = formatRelativeTime(payload.lastHeartbeat || occurredAt);
      }
    });
  } else {
    const container = $('agent-roster-container');
    if (container) {
      const cards = container.querySelectorAll('.agent-card');
      if (cards.length < 100) {
        const empty = $('agent-roster-empty');
        if (empty) empty.hidden = true;

        const agentRecord: AgentRecord = existingAgent ?? {
          agentId: payload.agentId,
          tenantId: payload.tenantId,
          workspaceScope:
            payload.workspaceScope && payload.workspaceScope.length > 0
              ? payload.workspaceScope
              : ['default'],
          role: payload.role,
          status: payload.status,
          currentLoad: payload.currentLoad,
          activeTaskIds: new Array(payload.activeTaskCount).fill('task'),
          lastHeartbeat: payload.lastHeartbeat || occurredAt,
          registeredAt: occurredAt,
          version: '1.0.0',
          metadata: {},
          capabilities: [],
        };
        const cardHtml = generateAgentCardHTML(agentRecord);
        container.insertAdjacentHTML('beforeend', cardHtml);
      }
    }
  }
}

function projectDelegationCreated(payload: DelegationCreatedPayload, _occurredAt: string): void {
  const newDelegation: DelegationSummary = {
    delegationId: payload.delegationId,
    parentTaskId: payload.parentTaskId,
    parentLeaseId: 'lease-' + payload.parentTaskId,
    childTaskId: payload.childTaskId,
    childLeaseId: 'lease-' + payload.childTaskId,
    delegatorAgentId: payload.delegatorAgentId,
    assignedAgentId: payload.assignedAgentId,
    tenantId: apiClient.tenantId,
    workspaceId: payload.workspaceId || '00000000-0000-4000-8000-000000000000',
    depth: payload.depth || 1,
    status: 'ACCEPTED',
    requestedScopes: payload.requestedScopes || ['agent:delegate'],
    expiresAt: Date.now() + 300_000,
    correlationId: 'corr-' + payload.delegationId,
    hasChildReceipt: false,
    hasCompensation: false,
  };

  if (!state.delegations.some((d) => d.delegationId === payload.delegationId)) {
    state.delegations = [newDelegation, ...state.delegations].slice(0, 100);
  }

  if (typeof document === 'undefined') return;

  const container = $('delegation-tree-container');
  if (container) {
    const empty = $('delegation-tree-empty');
    if (empty) empty.hidden = true;

    const existingNode = container.querySelector(
      `.delegation-tree-node[data-delegation-id="${payload.delegationId}"]`,
    );
    if (!existingNode) {
      const nodeHtml = generateDelegationNodeHTML(newDelegation);
      container.insertAdjacentHTML('afterbegin', nodeHtml);

      const nodes = container.querySelectorAll('.delegation-tree-node');
      if (nodes.length > 100) {
        for (let i = 100; i < nodes.length; i++) {
          nodes[i]?.remove();
        }
      }
    }
  }
}

function projectDelegationProgress(payload: DelegationProgressPayload): void {
  const del = state.delegations.find((d) => d.delegationId === payload.delegationId);
  if (del) {
    del.status = payload.status;
  }

  if (typeof document === 'undefined') return;

  const node = document.querySelector<HTMLElement>(
    `.delegation-tree-node[data-delegation-id="${payload.delegationId}"]`,
  );
  if (node) {
    const badge = node.querySelector<HTMLElement>('.status-badge');
    if (badge) {
      badge.outerHTML = getDelegationStatusBadge(payload.status);
    }
  }
}

function projectDelegationCompleted(payload: DelegationCompletedPayload): void {
  const del = state.delegations.find((d) => d.delegationId === payload.delegationId);
  if (del) {
    del.status = 'COMPLETED';
    del.hasChildReceipt = true;
  }

  if (typeof document === 'undefined') return;

  const node = document.querySelector<HTMLElement>(
    `.delegation-tree-node[data-delegation-id="${payload.delegationId}"]`,
  );
  if (node) {
    const badge = node.querySelector<HTMLElement>('.status-badge');
    if (badge) {
      badge.outerHTML = getDelegationStatusBadge('COMPLETED');
    }
    const meta = node.querySelector<HTMLElement>('.delegation-tree-node__meta');
    if (meta && !meta.querySelector('.badge--receipt')) {
      meta.insertAdjacentHTML(
        'beforeend',
        '<span class="badge--receipt" title="Cryptographically verified child receipt">✓ Receipt Settled</span>',
      );
    }
  }
}

function projectDelegationFailed(payload: DelegationFailedPayload): void {
  const del = state.delegations.find((d) => d.delegationId === payload.delegationId);
  if (del) {
    del.status = 'FAILED';
  }

  if (typeof document === 'undefined') return;

  const node = document.querySelector<HTMLElement>(
    `.delegation-tree-node[data-delegation-id="${payload.delegationId}"]`,
  );
  if (node) {
    const badge = node.querySelector<HTMLElement>('.status-badge');
    if (badge) {
      badge.outerHTML = getDelegationStatusBadge('FAILED');
    }
  }
}

function projectDelegationCancelled(payload: DelegationCancelledPayload): void {
  const del = state.delegations.find((d) => d.delegationId === payload.delegationId);
  if (del) {
    del.status = 'CANCELLED';
  }

  if (typeof document === 'undefined') return;

  const node = document.querySelector<HTMLElement>(
    `.delegation-tree-node[data-delegation-id="${payload.delegationId}"]`,
  );
  if (node) {
    const badge = node.querySelector<HTMLElement>('.status-badge');
    if (badge) {
      badge.outerHTML = getDelegationStatusBadge('CANCELLED');
    }
    node.classList.add('delegation-tree-node--cancelled');
  }
}

function projectTaskStatusChanged(payload: TaskStatusChangedPayload, occurredAt: string): void {
  const existingTask = state.tasks.find((t) => t.taskId === payload.taskId);
  if (existingTask) {
    existingTask.state = payload.state;
    if (payload.error) {
      existingTask.error = payload.error;
    }
    existingTask.updatedAt = occurredAt;
  }

  if (typeof document === 'undefined') return;

  const row = document.querySelector<HTMLElement>(`.task-row[data-task-id="${payload.taskId}"]`);
  if (row) {
    const badge = row.querySelector<HTMLElement>('.status-badge');
    if (badge) {
      const stateClass = payload.state.toLowerCase().replace(/_/g, '_');
      badge.className = `status-badge status-badge--${stateClass}`;
      badge.textContent = formatState(payload.state);
    }
  }
  // Section 6: task.status_changed MUST NOT modify aggregate summary counters.

  // Update open task modal if applicable
  if (state.openTaskId === payload.taskId) {
    const stateClass = payload.state.toLowerCase().replace(/_/g, '_');
    const badge = document.querySelector('#task-detail-content .status-badge');
    if (badge) {
      badge.className = `status-badge status-badge--${stateClass}`;
      badge.textContent = formatState(payload.state);
    }

    // Phase 4C: If task transitioned away from AWAITING_APPROVAL, remove approval buttons & box
    if (payload.state !== 'AWAITING_APPROVAL') {
      const modalApproveBtn = document.getElementById('task-approve-btn');
      if (modalApproveBtn) modalApproveBtn.remove();
      const modalRejectBtn = document.getElementById('task-reject-btn');
      if (modalRejectBtn) modalRejectBtn.remove();
      const modalApprovalBox = document.getElementById('modal-approval-confirmation-box');
      if (modalApprovalBox) modalApprovalBox.remove();
    }

    // Phase 4B: If the task transitioned to an ineligible state, remove cancellation controls
    if (!isTaskCancellable(payload.state)) {
      const actionsContainer = document.getElementById('task-detail-actions');
      if (actionsContainer) {
        actionsContainer.remove();
      }
      const confirmBox = document.getElementById('cancel-confirmation-box');
      if (confirmBox) {
        confirmBox.remove();
      }
    }
  }
}

function projectApprovalRequested(payload: ApprovalRequestedPayload, occurredAt: string): void {
  if (!isValidExpiryTimestamp(payload.expiresAt)) {
    return;
  }

  // Never insert a pending approval if a terminal decision is already recorded for this promptId
  if (getTerminalApprovalDecision(payload.promptId)) {
    return;
  }

  const now = getApprovalNow();
  const existing = state.approvals.find((a) => a.promptId === payload.promptId);
  if (existing) {
    // Delayed SSE approval.requested must never overwrite an existing resolved or expired approval
    return;
  }

  const isExpiredOnArrival = now > payload.expiresAt;
  const newApproval: ApprovalViewModel = {
    promptId: payload.promptId,
    taskId: payload.taskId,
    title: payload.title,
    description: payload.description,
    riskTier: payload.riskTier,
    actionIdentifier: payload.actionIdentifier,
    capabilityId: payload.actionIdentifier,
    runtimeCategory: 'security',
    submittedBy: 'agent',
    createdAt: occurredAt,
    expiresAt: payload.expiresAt,
    state: isExpiredOnArrival ? 'EXPIRED' : 'PENDING',
  };

  state.approvals = [newApproval, ...state.approvals].slice(0, 50);

  if (typeof document === 'undefined') {
    approvalExpiryManager.sync();
    return;
  }

  const container = $('approval-list-container');
  if (container) {
    const empty = $('approval-list-empty');
    if (empty) empty.hidden = true;

    const existingCard = container.querySelector(
      `.approval-card[data-prompt-id="${payload.promptId}"]`,
    );
    if (!existingCard) {
      const cardHtml = generateApprovalCardHTML(newApproval);
      container.insertAdjacentHTML('afterbegin', cardHtml);
      const inserted = container.querySelector<HTMLElement>(
        `.approval-card[data-prompt-id="${payload.promptId}"]`,
      );
      if (inserted) {
        bindApprovalActionButtons(inserted);
        bindTaskDetailTriggers(inserted);
      }

      const cards = container.querySelectorAll('.approval-card');
      if (cards.length > 50) {
        for (let i = 50; i < cards.length; i++) {
          cards[i]?.remove();
        }
      }
    }
  }

  if (isExpiredOnArrival) {
    approvalExpiryManager.sync();
    return;
  }

  // Increment approval badge
  const badge = $('approval-badge');
  let currentCount = 0;
  if (badge && !badge.hidden && badge.textContent) {
    const parsed = parseInt(badge.textContent, 10);
    if (!isNaN(parsed)) currentCount = parsed;
  } else {
    currentCount = state.approvals.filter((a) => isApprovalActionable(a)).length - 1;
    if (currentCount < 0) currentCount = 0;
  }
  const nextCount = currentCount + 1;
  updateApprovalBadge(nextCount);

  if (state.summary) {
    state.summary.pendingApprovalCount = Math.max(state.summary.pendingApprovalCount, nextCount);
  }
  setTextContent('pending-approval-count', String(nextCount));
  approvalExpiryManager.sync();
}

function projectApprovalDecided(payload: ApprovalDecidedPayload): void {
  const alreadyRecorded = getTerminalApprovalDecision(payload.promptId);
  const app = state.approvals.find((a) => a.promptId === payload.promptId);
  const appAlreadyTerminal =
    app !== undefined && (app.state === 'APPROVED' || app.state === 'DENIED');

  const wasAlreadyTerminal = Boolean(alreadyRecorded) || appAlreadyTerminal;

  let canonical: TerminalApprovalDecisionRecord;

  if (alreadyRecorded) {
    // First recorded terminal decision in ledger is canonical; do not overwrite with conflicting replay
    canonical = alreadyRecorded;
    if (app) {
      app.state = canonical.state;
      if (canonical.receiptHash) {
        app.receiptHash = canonical.receiptHash;
      }
    }
  } else if (app && appAlreadyTerminal) {
    // Existing terminal REST/state record without ledger entry: preserve it and initialize ledger
    const existingState = app.state as 'APPROVED' | 'DENIED';
    const existingDecision: 'ALLOW' | 'DENY' = existingState === 'APPROVED' ? 'ALLOW' : 'DENY';
    canonical = {
      promptId: app.promptId,
      taskId: app.taskId ?? payload.taskId,
      decision: existingDecision,
      state: existingState,
      receiptHash: app.receiptHash,
      recordedAt: getApprovalNow(),
    };
    recordTerminalApprovalDecision(canonical);
  } else {
    // First decision for a PENDING or unknown prompt
    const isApprovedDecision = payload.decision === 'ALLOW' || payload.state === 'APPROVED';
    const decisionState: 'APPROVED' | 'DENIED' = isApprovedDecision ? 'APPROVED' : 'DENIED';
    canonical = {
      promptId: payload.promptId,
      taskId: payload.taskId ?? app?.taskId,
      decision: payload.decision,
      state: decisionState,
      receiptHash: payload.receiptHash,
      decidedBy: payload.decidedBy,
      userNotes: payload.userNotes,
      recordedAt: getApprovalNow(),
    };
    recordTerminalApprovalDecision(canonical);
    if (app) {
      app.state = canonical.state;
      if (canonical.receiptHash) {
        app.receiptHash = canonical.receiptHash;
      }
    }
  }
  approvalExpiryManager.sync();

  if (typeof document === 'undefined') return;

  const isApproved = canonical.state === 'APPROVED';

  const card = document.querySelector<HTMLElement>(
    `.approval-card[data-prompt-id="${payload.promptId}"]`,
  );
  if (card) {
    card.querySelectorAll<HTMLButtonElement>('.approval-action-btn').forEach((btn) => {
      btn.disabled = true;
    });

    const badgeHtml = isApproved
      ? '<span class="status-badge status-badge--completed">✓ Approved</span>'
      : '<span class="status-badge status-badge--failed">✗ Denied</span>';
    // Prefer replacing an existing status-badge anywhere in the card header;
    // fall back to appending into the header's last div container.
    const existingHeaderBadge = card.querySelector<HTMLElement>(
      '.approval-card__header .status-badge',
    );
    if (existingHeaderBadge) {
      existingHeaderBadge.outerHTML = badgeHtml;
    } else {
      // No pre-existing badge — find or create a header badges container
      const header = card.querySelector<HTMLElement>('.approval-card__header');
      if (header) {
        header.insertAdjacentHTML('beforeend', badgeHtml);
      }
    }

    const detail = card.querySelector<HTMLElement>('.approval-card__detail');
    if (detail) {
      if (canonical.decidedBy && !detail.querySelector('.approval-decided-by')) {
        detail.insertAdjacentHTML(
          'beforeend',
          `<p class="approval-decided-by"><strong>Decided by:</strong><span class="decided-by-value"> ${sanitizeHTML(canonical.decidedBy)}</span></p>`,
        );
      }
      if (canonical.receiptHash && !detail.querySelector('.evidence-hash')) {
        detail.insertAdjacentHTML(
          'beforeend',
          `<p><strong>Receipt Hash:</strong> <code class="evidence-hash">${sanitizeHTML(canonical.receiptHash.substring(0, 16))}…</code></p>`,
        );
      }
    }

    const confirmBox = card.querySelector<HTMLElement>(`#approval-confirm-${payload.promptId}`);
    if (confirmBox) {
      confirmBox.remove();
    }
    const actions = card.querySelector<HTMLElement>('.approval-card__actions');
    if (actions && actions.style) {
      actions.style.display = '';
    }
  }

  // Phase 4C: Update open task modal if applicable using canonical terminal decision
  if (
    state.openTaskId &&
    (state.openTaskId === canonical.taskId ||
      state.openTaskId === payload.taskId ||
      (app && state.openTaskId === app.taskId))
  ) {
    const badge = document.querySelector('#task-detail-content .status-badge');
    if (badge) {
      badge.className = isApproved
        ? 'status-badge status-badge--executing'
        : 'status-badge status-badge--failed';
      badge.textContent = isApproved ? 'Executing' : 'Failed';
    }
    const modalApproveBtn = document.getElementById('task-approve-btn');
    if (modalApproveBtn) modalApproveBtn.remove();
    const modalRejectBtn = document.getElementById('task-reject-btn');
    if (modalRejectBtn) modalRejectBtn.remove();
    const modalApprovalBox = document.getElementById('modal-approval-confirmation-box');
    if (modalApprovalBox) modalApprovalBox.remove();
    if (!isApproved) {
      const actions = document.getElementById('task-detail-actions');
      if (actions) actions.remove();
      const cancelBox = document.getElementById('cancel-confirmation-box');
      if (cancelBox) cancelBox.remove();
    }
    const announcement = document.getElementById('task-detail-announcement');
    if (announcement) {
      announcement.textContent = `Task ${state.openTaskId} ${isApproved ? 'approved' : 'rejected'} successfully.`;
    }
  }

  // Decrement approval badge without allowing it to become negative (idempotent on duplicate decisions)
  if (!wasAlreadyTerminal) {
    const badge = $('approval-badge');
    let currentBadgeCount = 0;
    if (badge && !badge.hidden && badge.textContent) {
      const parsed = parseInt(badge.textContent, 10);
      if (!isNaN(parsed)) currentBadgeCount = parsed;
    }
    const newBadgeCount = Math.max(0, currentBadgeCount - 1);
    updateApprovalBadge(newBadgeCount);

    if (state.summary) {
      state.summary.pendingApprovalCount = Math.max(0, state.summary.pendingApprovalCount - 1);
    }
    setTextContent('pending-approval-count', String(newBadgeCount));
  }
}

function projectTelemetrySample(payload: TelemetrySamplePayload): void {
  const {
    activeTaskCount,
    pendingApprovalCount,
    completedTaskCount,
    failedTaskCount,
    healthStatus,
    vramAlert,
  } = payload;

  if (state.summary) {
    state.summary.activeTaskCount = activeTaskCount;
    state.summary.pendingApprovalCount = pendingApprovalCount;
    state.summary.completedTaskCount = completedTaskCount;
    state.summary.failedTaskCount = failedTaskCount;
    state.summary.healthStatus = healthStatus;
    if (vramAlert !== undefined) {
      state.summary.vramAlert = vramAlert;
    }
  }

  if (typeof document === 'undefined') return;

  setTextContent('active-task-count', String(activeTaskCount));
  setTextContent('pending-approval-count', String(pendingApprovalCount));
  setTextContent('completed-task-count', String(completedTaskCount));
  setTextContent('failed-task-count', String(failedTaskCount));

  updateHealthBadge(healthStatus);
  updateApprovalBadge(pendingApprovalCount);

  const vramAlertEl = $('vram-alert') || $('vram-alert-banner');
  if (vramAlertEl) {
    vramAlertEl.hidden = !vramAlert;
  }
}

function generateActivityItemHTML(event: ActivityItemResponse): string {
  const eventId = sanitizeHTML(event.event_id.substring(0, 8));
  const correlationId = event.correlation_id
    ? sanitizeHTML(event.correlation_id.substring(0, 8))
    : '';
  const relativeTime = formatRelativeTime(event.occurred_at);
  const producer = sanitizeHTML(event.producer_id);
  const iconClass = getActivityIconClass(event.schema_id);
  const label = sanitizeHTML(formatSchemaLabel(event.schema_id));
  const payloadSummary = summarizePayload(event.payload);

  return `
    <div class="activity-item" data-event-id="${sanitizeHTML(event.event_id)}">
      <div class="activity-item__icon ${iconClass}" aria-hidden="true">
        ${getActivityIcon(event.schema_id)}
      </div>
      <div class="activity-item__body">
        <span class="activity-item__label">${label}</span>
        ${payloadSummary ? `<span class="activity-item__time">${sanitizeHTML(payloadSummary)}</span>` : ''}
        <span class="activity-item__time">${sanitizeHTML(relativeTime)} · ${producer}</span>
        ${correlationId ? `<span class="activity-item__correlation">↳ ${eventId} ← ${correlationId}</span>` : `<span class="activity-item__correlation">↳ ${eventId}</span>`}
      </div>
    </div>
  `;
}

function prependActivityToContainer(
  containerId: string,
  emptyId: string,
  item: ActivityItemResponse,
  maxItems: number,
): void {
  const container = $(containerId);
  if (!container) return;

  const empty = $(emptyId);
  if (empty) empty.hidden = true;

  // Clear initial empty state placeholder if present
  const emptyChild = container.querySelector('.empty-state');
  if (emptyChild) {
    emptyChild.remove();
  }

  const itemHTML = generateActivityItemHTML(item);
  container.insertAdjacentHTML('afterbegin', itemHTML);

  // Enforce bounding limit by removing oldest overflow rows from end
  const rows = container.querySelectorAll('.activity-item');
  if (rows.length > maxItems) {
    for (let i = maxItems; i < rows.length; i++) {
      rows[i]?.remove();
    }
  }
}

function applyActivityItem(activityItem: ActivityItemResponse): void {
  const existingIdx = state.activity.findIndex((a) => a.event_id === activityItem.event_id);
  if (existingIdx !== -1) {
    return;
  }

  state.activity = [activityItem, ...state.activity].slice(0, 50);

  if (typeof document === 'undefined') return;

  prependActivityToContainer('overview-activity-list', 'overview-activity-empty', activityItem, 10);
  prependActivityToContainer(
    'activity-stream-container',
    'activity-stream-empty',
    activityItem,
    50,
  );
}

function _resetProjectionState(): void {
  approvalExpiryManager.stop();
  resetApprovalClock();
  _terminalApprovalDecisions.clear();
  _pendingStateEvents.clear();
  _pendingHistoryEvents = [];
  _seenEventIds.clear();
  _seenEventIdsQueue.length = 0;
  _flushScheduled = false;
  _reconcileGeneration = 0;
  _isReconciling = false;
  _reconcileBuffer = [];
  state.lastRestSnapshotAt = null;
  state.lastLiveEventAt = null;
  updateFreshnessIndicators();
}

const streamClient = new TelemetryStreamClient({
  baseUrl: (typeof window !== 'undefined' && window.location.origin) || 'http://localhost:3000',
  getAuthToken,
  onStateChange: (connState, detail) => {
    handleConnectionStateChange(connState, detail);
  },
  onReset: (resetPayload) => {
    void handleStreamResetReconciliation(resetPayload);
  },
  onEvent: (event) => {
    enqueueTelemetryEvent(event as TypedTelemetryEvent);
  },
});

// ============================================================
// DOM Helpers (053-SEC-04: Sanitized Rendering)
// ============================================================

function $(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function setTextContent(id: string, text: string): void {
  const el = $(id);
  if (el) el.textContent = text;
}

/**
 * Safely set innerHTML with sanitized content.
 * All user-facing strings MUST pass through sanitizeHTML() before insertion.
 */
function setSafeHTML(el: HTMLElement, html: string): void {
  el.innerHTML = html;
}

// ============================================================
// Navigation
// ============================================================

function initNavigation(): void {
  const navItems = document.querySelectorAll<HTMLButtonElement>('.nav-item');
  navItems.forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset['view'] as AppState['currentView'] | undefined;
      if (view) switchView(view);
    });
  });
}

function switchView(view: AppState['currentView']): void {
  state.currentView = view;

  // Update nav active state
  document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((btn) => {
    const isActive = btn.dataset['view'] === view;
    btn.classList.toggle('nav-item--active', isActive);
    if (isActive) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  // Toggle view visibility
  const views = [
    'overview',
    'tasks',
    'approvals',
    'activity',
    'agents',
    'delegations',
    'memory',
    'graph',
  ] as const;
  views.forEach((v) => {
    const section = $(`view-${v}`);
    if (section) {
      if (v === view) {
        section.hidden = false;
        section.classList.add('view--active');
      } else {
        section.hidden = true;
        section.classList.remove('view--active');
      }
    }
  });

  // Load data for the switched view
  void loadViewData(view);
}

async function loadViewData(view: AppState['currentView']): Promise<void> {
  switch (view) {
    case 'overview':
      await Promise.all([loadSummary(), loadRecentActivity()]);
      break;
    case 'tasks':
      await loadTasks(true);
      break;
    case 'approvals':
      await loadApprovals();
      break;
    case 'activity':
      await loadActivityStream(true);
      break;
    case 'agents':
      await loadAgents(true);
      break;
    case 'delegations':
      await loadDelegations(true);
      break;
    case 'memory':
      await loadMemory(true);
      break;
    case 'graph':
      await loadGraph(true);
      break;
  }
}

// ============================================================
// Theme Toggle
// ============================================================

function initThemeToggle(): void {
  const btn = $('theme-toggle');
  if (!btn) return;

  btn.addEventListener('click', () => {
    const html = document.documentElement;
    const current = html.getAttribute('data-theme');
    const next = current === 'dark' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
  });
}

// ============================================================
// Overview: Summary Cards
// ============================================================

async function loadSummary(): Promise<void> {
  try {
    const summary = await apiClient.getDashboardSummary();
    state.summary = summary;
    renderSummaryCards(summary);
    updateHealthBadge(summary.healthStatus);
    updateApprovalBadge(summary.pendingApprovalCount);
    recordRestSnapshotSuccess(summary.updatedAt || new Date().toISOString());
  } catch (err) {
    if (err instanceof DashboardAPIError && err.statusCode === 401) {
      renderAuthRequired();
    }
    console.error('[Dashboard] Failed to load summary:', err);
  }
}

function renderSummaryCards(summary: DashboardSummaryResponse): void {
  setTextContent('active-task-count', String(summary.activeTaskCount));
  setTextContent('pending-approval-count', String(summary.pendingApprovalCount));
  setTextContent('completed-task-count', String(summary.completedTaskCount));
  setTextContent('failed-task-count', String(summary.failedTaskCount));

  // Animate card values on update
  document.querySelectorAll('.card-value').forEach((el) => {
    el.classList.remove('card-value--updated');
    void (el as HTMLElement).offsetWidth; // Force reflow for animation restart
    el.classList.add('card-value--updated');
  });
}

function updateHealthBadge(status: string): void {
  const badge = $('health-badge');
  if (!badge) return;

  badge.className = 'health-badge';
  const label = badge.querySelector('.health-label');

  switch (status) {
    case 'HEALTHY':
    case 'READY':
      badge.classList.add('health-badge--healthy');
      if (label) label.textContent = 'Healthy';
      break;
    case 'DEGRADED':
      badge.classList.add('health-badge--degraded');
      if (label) label.textContent = 'Degraded';
      break;
    case 'UNREADY':
      badge.classList.add('health-badge--unready');
      if (label) label.textContent = 'Unhealthy';
      break;
  }
}

function updateApprovalBadge(count: number): void {
  const badge = $('approval-badge');
  if (!badge) return;

  if (count > 0) {
    badge.textContent = String(count);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function renderAuthRequired(): void {
  const cards = $('overview-cards');
  if (cards) {
    setTextContent('active-task-count', '—');
    setTextContent('pending-approval-count', '—');
    setTextContent('completed-task-count', '—');
    setTextContent('failed-task-count', '—');
  }
}

// ============================================================
// Overview: Recent Activity
// ============================================================

async function loadRecentActivity(): Promise<void> {
  try {
    const response = await apiClient.getActivity({ limit: 10 });
    renderActivityList('overview-activity-list', 'overview-activity-empty', response.items);
  } catch {
    // Silent fail for overview activity — non-critical
  }
}

// ============================================================
// Tasks View
// ============================================================

function initTasksView(): void {
  const filterSelect = $('task-status-filter') as HTMLSelectElement | null;
  if (filterSelect) {
    filterSelect.addEventListener('change', () => {
      state.taskFilter = filterSelect.value;
      void loadTasks(true);
    });
  }

  const refreshBtn = $('task-refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => void loadTasks(true));
  }

  const loadMoreBtn = $('task-load-more');
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => void loadTasks(false));
  }
}

async function loadTasks(reset: boolean): Promise<void> {
  if (state.isLoading) return;
  state.isLoading = true;

  try {
    if (reset) {
      state.tasks = [];
      state.tasksCursor = undefined;
    }

    const response: PaginatedResponse<TaskItemResponse> = await apiClient.getTasks({
      status: state.taskFilter || undefined,
      cursor: state.tasksCursor,
      limit: 20,
    });

    if (reset) {
      state.tasks = response.items;
    } else {
      state.tasks = [...state.tasks, ...response.items];
    }
    state.tasksCursor = response.nextCursor;
    state.tasksTotal = response.total;

    renderTaskList();
  } catch (err) {
    console.error('[Dashboard] Failed to load tasks:', err);
  } finally {
    state.isLoading = false;
  }
}

function renderTaskList(): void {
  const container = $('task-list-container');
  const empty = $('task-list-empty');
  const pagination = $('task-pagination');

  if (!container) return;

  if (state.tasks.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML || '<div class="empty-state"><p>No tasks to display.</p></div>',
    );
    if (pagination) pagination.hidden = true;
    return;
  }

  if (empty) empty.hidden = true;

  const rows = state.tasks
    .map((task) => {
      const title = sanitizeHTML(task.title);
      const taskId = sanitizeHTML(task.taskId);
      const capability = sanitizeHTML(task.capabilityId);
      const agent = sanitizeHTML(task.targetAgentId);
      const stateClass = task.state.toLowerCase().replace(/_/g, '_');
      const relativeTime = formatRelativeTime(task.createdAt);

      return `
        <div class="task-row" role="listitem" data-task-id="${taskId}" tabindex="0">
          <div class="task-row__info">
            <span class="task-row__title">${title}</span>
            <span class="task-row__meta">
              <span>${capability}</span>
              <span>→ ${agent}</span>
              <span>${sanitizeHTML(relativeTime)}</span>
            </span>
          </div>
          <span class="status-badge status-badge--${stateClass}">
            ${sanitizeHTML(formatState(task.state))}
          </span>
          <button class="btn btn--ghost btn--sm task-detail-trigger" data-task-id="${taskId}" type="button" aria-label="View details for ${title}">
            Details
          </button>
        </div>
      `;
    })
    .join('');

  setSafeHTML(container, rows);

  // Bind click handlers for task detail
  container.querySelectorAll<HTMLElement>('.task-row').forEach((row) => {
    row.addEventListener('click', () => {
      const taskId = row.dataset['taskId'];
      if (taskId) void openTaskDetail(taskId);
    });
    row.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const taskId = row.dataset['taskId'];
        if (taskId) void openTaskDetail(taskId);
      }
    });
  });

  // Show/hide pagination
  if (pagination) {
    pagination.hidden = !state.tasksCursor;
  }
}

// ============================================================
// Task Detail Modal (Phase 4A & 4B)
// ============================================================

function isTaskCancellable(state: string): boolean {
  return [
    'SUBMITTED',
    'POLICY_EVALUATED',
    'LEASED',
    'DISPATCHED',
    'EXECUTING',
    'AWAITING_APPROVAL',
  ].includes(state);
}

function decrementPendingApprovalBadge(): void {
  if (typeof document === 'undefined') return;
  const badge = $('approval-badge');
  let currentCount = 0;
  if (badge && !badge.hidden && badge.textContent) {
    const parsed = parseInt(badge.textContent, 10);
    if (!isNaN(parsed)) currentCount = parsed;
  }
  const newCount = Math.max(0, currentCount - 1);
  updateApprovalBadge(newCount);
  if (state.summary) {
    state.summary.pendingApprovalCount = Math.max(0, state.summary.pendingApprovalCount - 1);
  }
  setTextContent('pending-approval-count', String(newCount));
}

function markApprovalCardExpiredInDOM(promptId: string): void {
  if (typeof document === 'undefined') return;
  const card = document.querySelector<HTMLElement>(`.approval-card[data-prompt-id="${promptId}"]`);
  if (!card) return;

  card.querySelectorAll<HTMLButtonElement>('.approval-action-btn').forEach((btn) => {
    btn.disabled = true;
    btn.setAttribute('aria-disabled', 'true');
  });

  const badge = card.querySelector<HTMLElement>('.approval-card__header .status-badge');
  if (badge) {
    badge.className = 'status-badge status-badge--cancelled';
    badge.textContent = '⏱ Expired / Stale';
  }

  const confirmBox = card.querySelector<HTMLElement>(`#approval-confirm-${promptId}`);
  const confirmBtn = card.querySelector<HTMLButtonElement>(`#confirm-decision-${promptId}`);
  const errorEl = card.querySelector<HTMLElement>(`#approval-error-${promptId}`);
  if (confirmBox && confirmBox.style.display !== 'none') {
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.setAttribute('aria-disabled', 'true');
    }
    if (errorEl) {
      errorEl.style.display = 'block';
      errorEl.textContent = 'This approval prompt has expired.';
    }
  }
}

function markTaskModalApprovalExpiredInDOM(promptId: string): void {
  if (typeof document === 'undefined') return;
  const content = $('task-detail-content');
  if (!content) return;

  const approveBtn = content.querySelector<HTMLButtonElement>('#task-approve-btn');
  const rejectBtn = content.querySelector<HTMLButtonElement>('#task-reject-btn');
  if (approveBtn && approveBtn.dataset['promptId'] === promptId) {
    approveBtn.disabled = true;
    approveBtn.setAttribute('aria-disabled', 'true');
  }
  if (rejectBtn && rejectBtn.dataset['promptId'] === promptId) {
    rejectBtn.disabled = true;
    rejectBtn.setAttribute('aria-disabled', 'true');
  }

  const countdownEl = content.querySelector<HTMLElement>('#task-approval-countdown');
  if (countdownEl) {
    countdownEl.className = 'detail-row__value approval-countdown-text approval-countdown--expired';
    countdownEl.textContent = '⏱ Expired / Stale';
  }

  const modalApprovalBox = content.querySelector<HTMLElement>('#modal-approval-confirmation-box');
  const modalConfirmBtn = content.querySelector<HTMLButtonElement>('#modal-confirm-approval-btn');
  const modalErrorEl = content.querySelector<HTMLElement>('#modal-approval-error-message');
  if (modalApprovalBox && modalApprovalBox.style.display !== 'none') {
    if (modalConfirmBtn) {
      modalConfirmBtn.disabled = true;
      modalConfirmBtn.setAttribute('aria-disabled', 'true');
    }
    if (modalErrorEl) {
      modalErrorEl.style.display = 'block';
      modalErrorEl.textContent = 'This approval prompt has expired.';
    }
  }
}

const approvalExpiryManager = new ApprovalExpiryManager<ApprovalViewModel>({
  getItems: () => state.approvals,
  onTick: (item, remainingSec) => {
    if (typeof document === 'undefined') return;
    const card = document.querySelector<HTMLElement>(
      `.approval-card[data-prompt-id="${item.promptId}"]`,
    );
    if (card) {
      const badge = card.querySelector<HTMLElement>(
        '.approval-card__header .status-badge--awaiting_approval',
      );
      if (badge) {
        badge.textContent = `Awaiting Decision (${remainingSec}s)`;
      }
    }
    if (state.openTaskId && item.taskId === state.openTaskId) {
      const countdownEl = document.getElementById('task-approval-countdown');
      if (countdownEl) {
        countdownEl.textContent = `Expires in ${remainingSec}s`;
      }
    }
  },
  onExpire: (item) => {
    markApprovalCardExpiredInDOM(item.promptId);
    if (state.openTaskId && item.taskId === state.openTaskId) {
      markTaskModalApprovalExpiredInDOM(item.promptId);
    }
    decrementPendingApprovalBadge();
  },
});

function findPendingApprovalForTask(taskId: string): ApprovalViewModel | undefined {
  const now = getApprovalNow();
  return state.approvals.find((a) => a.taskId === taskId && checkApprovalActionable(a, now));
}

function isApprovalActionable(item: ApprovalViewModel, nowMs: number = getApprovalNow()): boolean {
  return checkApprovalActionable(item, nowMs);
}

async function executeApprovalDecision(
  promptId: string,
  decision: 'ALLOW' | 'DENY',
  userNotes?: string,
): Promise<ApprovalDecisionResult> {
  const item = state.approvals.find((a) => a.promptId === promptId);
  if (!item) {
    throw new DashboardAPIError(
      404,
      { code: 'PROMPT_NOT_FOUND', message: `Approval prompt '${promptId}' not found.` },
      `/v1/approvals/${promptId}/decision`,
    );
  }
  if (!isApprovalActionable(item, getApprovalNow())) {
    if (item.state === 'PENDING') {
      item.state = 'EXPIRED';
      markApprovalCardExpiredInDOM(promptId);
      if (state.openTaskId && item.taskId === state.openTaskId) {
        markTaskModalApprovalExpiredInDOM(promptId);
      }
      approvalExpiryManager.sync();
    }
    throw new DashboardAPIError(
      410,
      { code: 'PROMPT_EXPIRED', message: `Approval prompt '${promptId}' has expired.` },
      `/v1/approvals/${promptId}/decision`,
    );
  }

  const nonce = item.nonce || 'web-nonce-default';
  const leaseHeader = (item.leaseHeader as Record<string, unknown> | undefined) || {
    lease_id: item.promptId,
    task_id: item.taskId || item.promptId,
    tenant_id: apiClient.tenantId,
    agent_id: item.targetAgentId || '00000000-0000-4000-8000-000000000003',
    issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
    scopes: ['task:execute'],
    signature: 'web-authoritative-sig',
    nonce,
  };

  const trimmedNotes = userNotes?.trim() ? userNotes.trim().slice(0, 1024) : undefined;
  const payload: ApprovalDecisionRequest = {
    promptId,
    decision,
    nonce,
    leaseHeader,
    tenantId: apiClient.tenantId,
    ...(trimmedNotes ? { userNotes: trimmedNotes } : {}),
  };

  const result = await apiClient.submitApprovalDecision(promptId, payload);

  // Authoritative state update
  const terminalState: 'APPROVED' | 'DENIED' =
    result.decision === 'ALLOW' || result.state === 'APPROVED' ? 'APPROVED' : 'DENIED';
  item.state = result.state;
  item.receiptHash = result.receiptHash;
  recordTerminalApprovalDecision({
    promptId,
    taskId: item.taskId || result.taskId,
    decision: result.decision,
    state: terminalState,
    receiptHash: result.receiptHash,
    decidedBy: result.decidedBy,
    userNotes: result.userNotes,
    recordedAt: getApprovalNow(),
  });
  approvalExpiryManager.sync();

  const targetTaskId = item.taskId || result.taskId;
  if (targetTaskId) {
    const task = state.tasks.find((t) => t.taskId === targetTaskId);
    if (task) {
      if (decision === 'ALLOW') {
        task.state = 'EXECUTING';
      } else if (decision === 'DENY') {
        task.state = 'FAILED';
        task.error = {
          code: 'APPROVAL_DENIED',
          message: 'Human operator denied approval for task execution.',
        };
      }
      task.updatedAt = new Date().toISOString();
    }

    if (typeof document !== 'undefined') {
      const row = document.querySelector<HTMLElement>(`.task-row[data-task-id="${targetTaskId}"]`);
      if (row) {
        const badge = row.querySelector<HTMLElement>('.status-badge');
        if (badge) {
          if (decision === 'ALLOW') {
            badge.className = 'status-badge status-badge--executing';
            badge.textContent = 'Executing';
          } else {
            badge.className = 'status-badge status-badge--failed';
            badge.textContent = 'Failed';
          }
        }
      }
    }
  }

  // Decrement approval badge
  if (typeof document !== 'undefined') {
    const badge = $('approval-badge');
    let currentCount = 0;
    if (badge && !badge.hidden && badge.textContent) {
      const parsed = parseInt(badge.textContent, 10);
      if (!isNaN(parsed)) currentCount = parsed;
    }
    const newCount = Math.max(0, currentCount - 1);
    updateApprovalBadge(newCount);
    if (state.summary) {
      state.summary.pendingApprovalCount = Math.max(0, state.summary.pendingApprovalCount - 1);
    }
    setTextContent('pending-approval-count', String(newCount));
  }

  return result;
}

async function openTaskDetail(taskId: string): Promise<void> {
  const modal = $('task-detail-modal') as HTMLDialogElement | null;
  const content = $('task-detail-content');
  const title = $('task-detail-title');

  if (!modal || !content) return;

  state.openTaskId = taskId;

  if (title) title.textContent = `Task Detail`;
  setSafeHTML(
    content,
    `<div class="loading-state" style="padding: 2rem; text-align: center;">
      <div class="spinner" role="status" aria-label="Loading task details"></div>
      <p style="margin-top: 1rem; color: var(--color-text-secondary);">Loading task details...</p>
    </div>`,
  );

  if (!modal.open) {
    modal.showModal();
  }

  try {
    const task = await apiClient.getTask(taskId);

    if (state.openTaskId !== taskId) return; // Prevent race conditions

    if (title) title.textContent = `Task: ${task.title}`;

    const policySection = task.policyDecision
      ? `
        <div class="detail-section">
          <h3 class="detail-section__title">Policy Decision</h3>
          <div class="detail-row">
            <span class="detail-row__label">Allowed</span>
            <span class="detail-row__value">${task.policyDecision.allowed ? '✅ Yes' : '❌ No'}</span>
          </div>
          ${task.policyDecision.reason ? `<div class="detail-row"><span class="detail-row__label">Reason</span><span class="detail-row__value">${sanitizeHTML(task.policyDecision.reason)}</span></div>` : ''}
          <div class="detail-row">
            <span class="detail-row__label">Policy Version</span>
            <span class="detail-row__value">${sanitizeHTML(task.policyDecision.policyVersion)}</span>
          </div>
          <div class="detail-row">
            <span class="detail-row__label">Policy Hash</span>
            <span class="detail-row__value evidence-hash" title="Click to copy">${sanitizeHTML(task.policyDecision.policyHash)}</span>
          </div>
        </div>
      `
      : '';

    const errorSection = task.error
      ? `
        <div class="detail-section">
          <h3 class="detail-section__title">Error</h3>
          <div class="detail-row">
            <span class="detail-row__label">Code</span>
            <span class="detail-row__value" style="color: var(--color-error)">${sanitizeHTML(task.error.code)}</span>
          </div>
          <div class="detail-row">
            <span class="detail-row__label">Message</span>
            <span class="detail-row__value">${sanitizeHTML(task.error.message)}</span>
          </div>
        </div>
      `
      : '';

    const evidenceSection = task.evidenceChecksum
      ? `
        <div class="detail-section">
          <h3 class="detail-section__title">Evidence</h3>
          <div class="evidence-hash" title="Click to copy checksum" data-copy="${sanitizeHTML(task.evidenceChecksum)}">
            ${sanitizeHTML(task.evidenceChecksum)}
          </div>
        </div>
      `
      : '';

    const stateClass = task.state.toLowerCase().replace(/_/g, '_');

    // Phase 4C: Correlate pending approval with task if awaiting approval
    let pendingApproval = findPendingApprovalForTask(task.taskId);
    if (!pendingApproval && task.state === 'AWAITING_APPROVAL') {
      try {
        const appRes = await apiClient.getApprovals();
        if (appRes.items && appRes.items.length > 0) {
          const now = getApprovalNow();
          for (const item of appRes.items) {
            if (!isValidExpiryTimestamp(item.expiresAt)) continue;
            const terminalDecision = getTerminalApprovalDecision(item.promptId);
            const existing = state.approvals.find((a) => a.promptId === item.promptId);
            if (!existing) {
              state.approvals.push({
                promptId: item.promptId,
                taskId: item.taskId,
                title: item.title,
                description: item.description,
                riskTier: item.riskTier,
                actionIdentifier: item.actionIdentifier,
                capabilityId: item.capabilityId,
                runtimeCategory: 'security',
                submittedBy: item.deviceId || 'agent',
                nonce: item.nonce,
                createdAt: item.createdAt,
                expiresAt: item.expiresAt,
                state: terminalDecision
                  ? terminalDecision.state
                  : now > item.expiresAt
                    ? 'EXPIRED'
                    : item.state,
                receiptHash: terminalDecision?.receiptHash,
              });
            }
          }
          pendingApproval = findPendingApprovalForTask(task.taskId);
        }
      } catch {
        // Query failure non-fatal
      }
    }

    let actionsSection = '';
    const isAwaiting = task.state === 'AWAITING_APPROVAL' && !!pendingApproval;
    const isCancellable = isTaskCancellable(task.state);

    if (isAwaiting || isCancellable) {
      const approvalButtons = isAwaiting
        ? `
          <button type="button" class="btn btn--primary btn--sm" id="task-approve-btn" data-prompt-id="${pendingApproval!.promptId}">Approve</button>
          <button type="button" class="btn btn--danger btn--sm" id="task-reject-btn" data-prompt-id="${pendingApproval!.promptId}">Reject</button>
        `
        : '';
      const cancelTrigger = isCancellable
        ? `<button type="button" class="btn btn--${isAwaiting ? 'ghost' : 'danger'} btn--sm" id="task-cancel-btn">Cancel Task</button>`
        : '';

      const approvalConfirmBox = isAwaiting
        ? `
          <div class="approval-confirmation-box" id="modal-approval-confirmation-box" role="alertdialog" aria-labelledby="modal-approval-confirm-title" aria-describedby="modal-approval-confirm-desc" style="display: none;">
            <h4 id="modal-approval-confirm-title" class="approval-confirmation-title"></h4>
            <p id="modal-approval-confirm-desc" class="approval-confirmation-desc"></p>
            <div class="approval-notes-group">
              <label for="modal-approval-notes-input" class="approval-notes-label">Notes / Reason (optional, max 1024 chars):</label>
              <input type="text" id="modal-approval-notes-input" class="form-input approval-notes-input" placeholder="Operator notes..." maxlength="1024" />
            </div>
            <div class="approval-confirmation-buttons">
              <button type="button" class="btn btn--sm" id="modal-confirm-approval-btn"></button>
              <button type="button" class="btn btn--ghost btn--sm" id="modal-abort-approval-btn">Cancel</button>
            </div>
            <div id="modal-approval-error-message" class="approval-error-message" role="alert" style="display: none; color: var(--color-error); margin-top: 0.5rem; font-size: 0.875rem;"></div>
          </div>
        `
        : '';

      const cancelConfirmBox = isCancellable
        ? `
          <div class="cancel-confirmation-box" id="cancel-confirmation-box" role="alertdialog" aria-labelledby="cancel-confirm-title" aria-describedby="cancel-confirm-desc" style="display: none;">
            <h4 id="cancel-confirm-title" class="cancel-confirmation-title">Cancel Task Execution?</h4>
            <p id="cancel-confirm-desc" class="cancel-confirmation-desc">
              This will mark task <strong>${sanitizeHTML(task.taskId)}</strong> as cancelled in the control plane and reject subsequent execution receipts. Active in-flight worker steps may continue until exit, and external side effects may not be reversible.
            </p>
            <div class="cancel-reason-group">
              <label for="cancel-reason-input" class="cancel-reason-label">Reason (optional):</label>
              <input type="text" id="cancel-reason-input" class="form-input cancel-reason-input" placeholder="User cancellation requested." maxlength="256" />
            </div>
            <div class="cancel-confirmation-buttons">
              <button type="button" class="btn btn--danger btn--sm" id="confirm-cancel-btn">Confirm Cancellation</button>
              <button type="button" class="btn btn--ghost btn--sm" id="abort-cancel-btn">Keep Task Running</button>
            </div>
            <div id="cancel-error-message" class="cancel-error-message" role="alert" style="display: none; color: var(--color-error); margin-top: 0.5rem; font-size: 0.875rem;"></div>
          </div>
        `
        : '';

      actionsSection = `
        <div class="task-detail-actions" id="task-detail-actions" style="display: flex; gap: var(--space-2); justify-content: flex-end;">
          ${approvalButtons}
          ${cancelTrigger}
        </div>
        ${approvalConfirmBox}
        ${cancelConfirmBox}
      `;
    }

    setSafeHTML(
      content,
      `
      <div class="detail-section">
        <h3 class="detail-section__title">Identification</h3>
        <div class="detail-row">
          <span class="detail-row__label">Task ID</span>
          <span class="detail-row__value">${sanitizeHTML(task.taskId)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">State</span>
          <span class="status-badge status-badge--${stateClass}">${sanitizeHTML(formatState(task.state))}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">Submitted By</span>
          <span class="detail-row__value">${sanitizeHTML(task.submittedBy)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">Tenant</span>
          <span class="detail-row__value">${sanitizeHTML(task.tenantId)}</span>
        </div>
      </div>

      <div class="detail-section">
        <h3 class="detail-section__title">Execution</h3>
        <div class="detail-row">
          <span class="detail-row__label">Target Agent</span>
          <span class="detail-row__value">${sanitizeHTML(task.targetAgentId)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">Capability</span>
          <span class="detail-row__value">${sanitizeHTML(task.capabilityId)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">Runtime</span>
          <span class="detail-row__value">${sanitizeHTML(task.runtimeCategory)}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">Is Workflow</span>
          <span class="detail-row__value">${task.isWorkflow ? 'Yes (DAG)' : 'No'}</span>
        </div>
      </div>

      ${policySection}
      ${errorSection}
      ${evidenceSection}

      <div class="detail-section">
        <h3 class="detail-section__title">Timestamps</h3>
        <div class="detail-row">
          <span class="detail-row__label">Created</span>
          <span class="detail-row__value">${sanitizeHTML(new Date(task.createdAt).toLocaleString())}</span>
        </div>
        <div class="detail-row">
          <span class="detail-row__label">Updated</span>
          <span class="detail-row__value">${sanitizeHTML(new Date(task.updatedAt).toLocaleString())}</span>
        </div>
        ${
          isAwaiting && pendingApproval
            ? `<div class="detail-row" id="task-approval-expiry-row">
                <span class="detail-row__label">Approval Expiry</span>
                <span class="detail-row__value approval-countdown-text" id="task-approval-countdown">Expires in ${formatRemainingExpirySeconds(pendingApproval.expiresAt)}s</span>
              </div>`
            : ''
        }
      </div>

      ${actionsSection}
      <div id="task-detail-announcement" class="sr-only" aria-live="polite"></div>
    `,
    );

    // Bind evidence hash copy-to-clipboard
    content.querySelectorAll<HTMLElement>('.evidence-hash').forEach((el) => {
      el.addEventListener('click', () => {
        const hash = el.dataset['copy'] || el.textContent?.trim() || '';
        void navigator.clipboard.writeText(hash);
        el.textContent = '✓ Copied!';
        setTimeout(() => {
          el.textContent = hash;
        }, 1500);
      });
    });

    const actionsContainer = content.querySelector<HTMLElement>('#task-detail-actions');
    const announcementEl = content.querySelector<HTMLElement>('#task-detail-announcement');
    approvalExpiryManager.sync();

    // Bind Phase 4C Approval controls in modal
    const approveBtn = content.querySelector<HTMLButtonElement>('#task-approve-btn');
    const rejectBtn = content.querySelector<HTMLButtonElement>('#task-reject-btn');
    const modalApprovalBox = content.querySelector<HTMLElement>('#modal-approval-confirmation-box');
    const modalTitleEl = content.querySelector<HTMLElement>('#modal-approval-confirm-title');
    const modalDescEl = content.querySelector<HTMLElement>('#modal-approval-confirm-desc');
    const modalNotesInput = content.querySelector<HTMLInputElement>('#modal-approval-notes-input');
    const modalConfirmBtn = content.querySelector<HTMLButtonElement>('#modal-confirm-approval-btn');
    const modalAbortBtn = content.querySelector<HTMLButtonElement>('#modal-abort-approval-btn');
    const modalApprovalErrorEl = content.querySelector<HTMLElement>(
      '#modal-approval-error-message',
    );

    if (
      approveBtn &&
      rejectBtn &&
      modalApprovalBox &&
      modalConfirmBtn &&
      modalAbortBtn &&
      actionsContainer &&
      pendingApproval
    ) {
      let activeDecision: 'ALLOW' | 'DENY' = 'ALLOW';
      let isSubmittingDecision = false;
      const promptId = pendingApproval.promptId;

      const showApprovalConfirmation = (decision: 'ALLOW' | 'DENY') => {
        const currentItem = state.approvals.find((a) => a.promptId === promptId);
        if (!currentItem || !isApprovalActionable(currentItem)) {
          if (currentItem && currentItem.state === 'PENDING') {
            currentItem.state = 'EXPIRED';
          }
          markTaskModalApprovalExpiredInDOM(promptId);
          markApprovalCardExpiredInDOM(promptId);
          approvalExpiryManager.sync();
          if (modalApprovalErrorEl) {
            modalApprovalErrorEl.style.display = 'block';
            modalApprovalErrorEl.textContent = 'This approval prompt has expired.';
          }
          return;
        }

        activeDecision = decision;
        actionsContainer.style.display = 'none';
        modalApprovalBox.style.display = 'block';
        if (modalApprovalErrorEl) {
          modalApprovalErrorEl.style.display = 'none';
          modalApprovalErrorEl.textContent = '';
        }

        const capability = task.capabilityId || 'capability';
        const agent = task.targetAgentId || 'agent';

        if (decision === 'ALLOW') {
          if (modalTitleEl) modalTitleEl.textContent = 'Approve Task Execution?';
          if (modalDescEl) {
            modalDescEl.innerHTML = `Granting human authorization for capability <strong>${sanitizeHTML(capability)}</strong> on agent <strong>${sanitizeHTML(agent)}</strong> will transition task <strong>${sanitizeHTML(task.taskId)}</strong> to EXECUTING and allow runtime operations to proceed.`;
          }
          modalConfirmBtn.textContent = 'Confirm Approval';
          modalConfirmBtn.className = 'btn btn--primary btn--sm';
        } else {
          if (modalTitleEl) modalTitleEl.textContent = 'Reject Task Execution?';
          if (modalDescEl) {
            modalDescEl.innerHTML = `Denying human authorization will immediately transition task <strong>${sanitizeHTML(task.taskId)}</strong> to FAILED with error code APPROVAL_DENIED. This decision is terminal and cannot be undone.`;
          }
          modalConfirmBtn.textContent = 'Confirm Rejection';
          modalConfirmBtn.className = 'btn btn--danger btn--sm';
        }

        if (modalNotesInput) {
          modalNotesInput.value = '';
          modalNotesInput.focus();
        } else {
          modalAbortBtn.focus();
        }
      };

      approveBtn.addEventListener('click', () => showApprovalConfirmation('ALLOW'));
      rejectBtn.addEventListener('click', () => showApprovalConfirmation('DENY'));

      modalAbortBtn.addEventListener('click', () => {
        modalApprovalBox.style.display = 'none';
        actionsContainer.style.display = '';
        if (modalApprovalErrorEl) {
          modalApprovalErrorEl.style.display = 'none';
          modalApprovalErrorEl.textContent = '';
        }
        if (activeDecision === 'ALLOW') {
          approveBtn.focus();
        } else {
          rejectBtn.focus();
        }
      });

      modalConfirmBtn.addEventListener('click', async () => {
        if (isSubmittingDecision) return; // Duplicate submission guard

        // Recheck expiry immediately before submitting decision
        const currentItem = state.approvals.find((a) => a.promptId === promptId);
        if (!currentItem || !isApprovalActionable(currentItem)) {
          if (currentItem && currentItem.state === 'PENDING') {
            currentItem.state = 'EXPIRED';
          }
          markTaskModalApprovalExpiredInDOM(promptId);
          markApprovalCardExpiredInDOM(promptId);
          approvalExpiryManager.sync();
          return;
        }

        isSubmittingDecision = true;

        modalConfirmBtn.disabled = true;
        modalConfirmBtn.setAttribute('aria-disabled', 'true');
        modalAbortBtn.disabled = true;
        modalConfirmBtn.textContent = activeDecision === 'ALLOW' ? 'Approving...' : 'Rejecting...';
        if (modalApprovalErrorEl) {
          modalApprovalErrorEl.style.display = 'none';
          modalApprovalErrorEl.textContent = '';
        }

        const notes = modalNotesInput?.value?.trim() || undefined;

        try {
          const result = await executeApprovalDecision(promptId, activeDecision, notes);

          // Stale response check
          if (state.openTaskId !== taskId) return;

          const isApproved = result.decision === 'ALLOW' || result.state === 'APPROVED';

          // Update modal status badge
          const modalBadge = content.querySelector('.status-badge');
          if (modalBadge) {
            modalBadge.className = isApproved
              ? 'status-badge status-badge--executing'
              : 'status-badge status-badge--failed';
            modalBadge.textContent = isApproved ? 'Executing' : 'Failed';
          }

          // Remove controls and confirmation boxes
          actionsContainer.remove();
          modalApprovalBox.remove();
          const cancelBox = content.querySelector('#cancel-confirmation-box');
          if (cancelBox) cancelBox.remove();

          if (announcementEl) {
            announcementEl.textContent = `Task ${taskId} ${isApproved ? 'approved' : 'rejected'} successfully.`;
          }
        } catch (err: unknown) {
          if (state.openTaskId !== taskId) return;

          isSubmittingDecision = false;
          modalConfirmBtn.disabled = false;
          modalConfirmBtn.removeAttribute('aria-disabled');
          modalConfirmBtn.textContent =
            activeDecision === 'ALLOW' ? 'Confirm Approval' : 'Confirm Rejection';
          modalAbortBtn.disabled = false;

          let errorMsg = 'Failed to submit decision. Please try again.';
          if (err instanceof DashboardAPIError) {
            if (err.statusCode === 409) {
              errorMsg = 'This approval prompt has already been resolved.';
              const item = state.approvals.find((a) => a.promptId === promptId);
              if (item) item.state = 'APPROVED';
            } else if (err.statusCode === 410) {
              errorMsg = 'This approval prompt has expired.';
              const item = state.approvals.find((a) => a.promptId === promptId);
              if (item) item.state = 'EXPIRED';
              markTaskModalApprovalExpiredInDOM(promptId);
              markApprovalCardExpiredInDOM(promptId);
              approvalExpiryManager.sync();
            } else if (err.statusCode === 400) {
              errorMsg = 'Nonce mismatch or invalid input. Approval prompt is stale.';
            } else if (err.statusCode === 403) {
              errorMsg = 'Access denied: tenant mismatch.';
            } else if (err.statusCode === 404) {
              errorMsg = 'Approval prompt not found or no longer active.';
            } else if (err.statusCode === 503) {
              errorMsg = 'Approval host service is currently unavailable.';
            }
          } else if (err instanceof Error && err.message.includes('fetch failed')) {
            errorMsg =
              'Decision status uncertain due to network failure. Please verify connection.';
          }

          if (modalApprovalErrorEl) {
            modalApprovalErrorEl.style.display = 'block';
            modalApprovalErrorEl.textContent = errorMsg;
          }
        }
      });
    }

    // Bind Phase 4B Task Cancellation controls
    const cancelBtn = content.querySelector<HTMLButtonElement>('#task-cancel-btn');
    const confirmBox = content.querySelector<HTMLElement>('#cancel-confirmation-box');
    const confirmBtn = content.querySelector<HTMLButtonElement>('#confirm-cancel-btn');
    const abortBtn = content.querySelector<HTMLButtonElement>('#abort-cancel-btn');
    const reasonInput = content.querySelector<HTMLInputElement>('#cancel-reason-input');
    const cancelErrorEl = content.querySelector<HTMLElement>('#cancel-error-message');

    if (cancelBtn && confirmBox && confirmBtn && abortBtn) {
      cancelBtn.addEventListener('click', () => {
        cancelBtn.style.display = 'none';
        if (actionsContainer && actionsContainer.style) actionsContainer.style.display = 'none';
        confirmBox.style.display = 'block';
        if (cancelErrorEl) {
          cancelErrorEl.style.display = 'none';
          cancelErrorEl.textContent = '';
        }
        if (reasonInput) {
          reasonInput.value = '';
          reasonInput.focus();
        } else {
          abortBtn.focus();
        }
      });

      abortBtn.addEventListener('click', () => {
        confirmBox.style.display = 'none';
        cancelBtn.style.display = '';
        if (actionsContainer && actionsContainer.style) actionsContainer.style.display = '';
        cancelBtn.focus();
        if (cancelErrorEl) {
          cancelErrorEl.style.display = 'none';
          cancelErrorEl.textContent = '';
        }
      });

      let isCancelling = false;
      confirmBtn.addEventListener('click', async () => {
        if (isCancelling) return; // Duplicate submission guard
        isCancelling = true;

        confirmBtn.disabled = true;
        confirmBtn.setAttribute('aria-disabled', 'true');
        abortBtn.disabled = true;
        confirmBtn.textContent = 'Cancelling...';
        if (cancelErrorEl) {
          cancelErrorEl.style.display = 'none';
          cancelErrorEl.textContent = '';
        }

        const reason = reasonInput?.value?.trim() || undefined;

        try {
          const updated = await apiClient.cancelTask(taskId, reason);

          // Stale response protection: user closed or switched modal while awaiting response
          if (state.openTaskId !== taskId) return;

          // Update state.tasks
          const existing = state.tasks.find((t) => t.taskId === taskId);
          if (existing) {
            existing.state = 'CANCELLED';
            existing.updatedAt = updated.updatedAt || new Date().toISOString();
            if (updated.error) {
              existing.error = updated.error;
            }
          }

          // Update task table row if present
          if (typeof document !== 'undefined') {
            const row = document.querySelector<HTMLElement>(`.task-row[data-task-id="${taskId}"]`);
            if (row) {
              const badge = row.querySelector<HTMLElement>('.status-badge');
              if (badge) {
                badge.className = 'status-badge status-badge--cancelled';
                badge.textContent = 'Cancelled';
              }
            }
          }

          // Update modal status badge
          const modalBadge = content.querySelector('.status-badge');
          if (modalBadge) {
            modalBadge.className = 'status-badge status-badge--cancelled';
            modalBadge.textContent = 'Cancelled';
          }

          // Remove cancellation actions and confirmation box
          const actionsEl = content.querySelector('#task-detail-actions');
          if (actionsEl) actionsEl.remove();
          confirmBox.remove();
          const modalApproval = content.querySelector('#modal-approval-confirmation-box');
          if (modalApproval) modalApproval.remove();

          if (announcementEl) {
            announcementEl.textContent = `Task ${taskId} cancelled successfully.`;
          }
        } catch (err: unknown) {
          // Stale response protection
          if (state.openTaskId !== taskId) return;

          confirmBtn.disabled = false;
          confirmBtn.removeAttribute('aria-disabled');
          confirmBtn.textContent = 'Confirm Cancellation';
          abortBtn.disabled = false;

          let errorMsg = 'Failed to cancel task. Please try again.';
          if (err instanceof DashboardAPIError) {
            if (err.statusCode === 404) {
              errorMsg = 'Task not found or access denied.';
            } else if (err.statusCode === 401 || err.statusCode === 403) {
              errorMsg = 'You do not have permission to cancel this task.';
            } else if (err.statusCode === 500) {
              if (
                err.errorDetail &&
                typeof err.errorDetail === 'object' &&
                'message' in err.errorDetail
              ) {
                const msg = String(err.errorDetail.message);
                if (
                  msg.includes('COMPLETED') ||
                  msg.includes('FAILED') ||
                  msg.includes('RECEIPT_VERIFIED') ||
                  msg.includes('Illegal task state transition')
                ) {
                  errorMsg =
                    'Cannot cancel task: task is in an ineligible state or already completed.';
                } else {
                  errorMsg = `Server error: ${msg}`;
                }
              } else {
                errorMsg = 'Cannot cancel task: task is in an ineligible state or server error.';
              }
            }
          } else if (err instanceof Error) {
            if (
              err.message.includes('fetch') ||
              err.message.includes('Network') ||
              err.name === 'AbortError'
            ) {
              errorMsg =
                'Cancellation status uncertain due to network failure. Please refresh task details to verify.';
            } else {
              errorMsg = err.message;
            }
          }

          if (cancelErrorEl) {
            cancelErrorEl.textContent = errorMsg;
            cancelErrorEl.style.display = 'block';
          }

          if (announcementEl) {
            announcementEl.textContent = errorMsg;
          }
        } finally {
          isCancelling = false;
        }
      });
    }
  } catch (err: unknown) {
    if (state.openTaskId !== taskId) return; // Prevent race conditions

    console.error('[Dashboard] Failed to load task detail:', err);

    let errorMsg = 'Failed to load task details. Please try again.';
    if (err instanceof DashboardAPIError) {
      if (err.statusCode === 404) {
        errorMsg = 'Task not found. It may have been deleted or does not exist.';
      } else if (err.statusCode === 401 || err.statusCode === 403) {
        errorMsg = 'You do not have permission to view this task.';
      }
    }

    setSafeHTML(
      content,
      `<div class="empty-state" style="padding: 2rem; text-align: center; color: var(--color-error);">
        <p>${sanitizeHTML(errorMsg)}</p>
      </div>`,
    );
  }
}

function initTaskDetailModal(): void {
  const modal = $('task-detail-modal') as HTMLDialogElement | null;
  const closeBtn = $('task-detail-close');

  if (!modal || !closeBtn) return;

  closeBtn.addEventListener('click', () => modal.close());
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.close();
  });
  modal.addEventListener('close', () => {
    state.openTaskId = undefined;
    approvalExpiryManager.sync();
  });

  // Handle Escape key: dismiss confirmation if open without closing the whole dialog
  modal.addEventListener('keydown', (e: Event) => {
    const keyEvent = e as KeyboardEvent;
    if (keyEvent.key === 'Escape') {
      const approvalBox = modal.querySelector<HTMLElement>('#modal-approval-confirmation-box');
      if (approvalBox && approvalBox.style.display !== 'none') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        approvalBox.style.display = 'none';
        const actions = modal.querySelector<HTMLElement>('#task-detail-actions');
        if (actions) actions.style.display = '';
        const approveBtn = modal.querySelector<HTMLElement>('#task-approve-btn');
        if (approveBtn) approveBtn.focus();
        return;
      }

      const confirmBox = modal.querySelector<HTMLElement>('#cancel-confirmation-box');
      if (confirmBox && confirmBox.style.display !== 'none') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        confirmBox.style.display = 'none';
        const actions = modal.querySelector<HTMLElement>('#task-detail-actions');
        if (actions) actions.style.display = '';
        const cancelBtn = modal.querySelector<HTMLElement>('#task-cancel-btn');
        if (cancelBtn) {
          cancelBtn.style.display = '';
          cancelBtn.focus();
        }
      }
    }
  });
}

// ============================================================
// Approvals View
// ============================================================

async function loadApprovals(): Promise<void> {
  try {
    // 053-SEC-01 & 053-SEC-02: Query canonical approvals projection
    const approvalRes = await apiClient.getApprovals().catch(() => ({ items: [], total: 0 }));
    const now = getApprovalNow();
    const existingById = new Map(state.approvals.map((a) => [a.promptId, a]));
    const nextApprovals: ApprovalViewModel[] = [];

    if (approvalRes.items && approvalRes.items.length > 0) {
      for (const item of approvalRes.items) {
        if (!isValidExpiryTimestamp(item.expiresAt)) continue;
        const terminalDecision = getTerminalApprovalDecision(item.promptId);
        const existing = existingById.get(item.promptId);
        // Stale refresh protection: never resurrect a locally decided or expired approval
        if (existing && existing.state !== 'PENDING') {
          nextApprovals.push(existing);
          continue;
        }
        if (terminalDecision) {
          nextApprovals.push({
            promptId: item.promptId,
            taskId: item.taskId,
            title: item.title,
            description: item.description,
            riskTier: item.riskTier,
            actionIdentifier: item.actionIdentifier,
            capabilityId: item.capabilityId,
            runtimeCategory: 'security',
            submittedBy: item.deviceId || 'agent',
            nonce: item.nonce,
            createdAt: item.createdAt,
            expiresAt: item.expiresAt,
            state: terminalDecision.state,
            receiptHash: terminalDecision.receiptHash,
          });
          continue;
        }
        const isExpired = now > item.expiresAt || item.state === 'EXPIRED';
        nextApprovals.push({
          promptId: item.promptId,
          taskId: item.taskId,
          title: item.title,
          description: item.description,
          riskTier: item.riskTier,
          actionIdentifier: item.actionIdentifier,
          capabilityId: item.capabilityId,
          runtimeCategory: 'security',
          submittedBy: item.deviceId || 'agent',
          nonce: item.nonce,
          createdAt: item.createdAt,
          expiresAt: item.expiresAt,
          state: isExpired && item.state === 'PENDING' ? 'EXPIRED' : item.state,
        });
      }
    }

    state.approvals = nextApprovals;
    renderApprovals();
  } catch (err) {
    console.error('[Dashboard] Failed to load approvals:', err);
  }
}

function renderApprovals(): void {
  const container = $('approval-list-container');
  const empty = $('approval-list-empty');

  if (!container) {
    approvalExpiryManager.sync();
    return;
  }

  if (state.approvals.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML || '<div class="empty-state"><p>No pending approvals.</p></div>',
    );
    approvalExpiryManager.sync();
    return;
  }

  if (empty) empty.hidden = true;

  const cards = state.approvals.map((item) => generateApprovalCardHTML(item)).join('');
  setSafeHTML(container, cards);
  bindApprovalActionButtons(container);
  bindTaskDetailTriggers(container);
  approvalExpiryManager.sync();
}

function generateApprovalCardHTML(item: ApprovalViewModel): string {
  const now = getApprovalNow();
  const title = sanitizeHTML(item.title);
  const promptId = sanitizeHTML(item.promptId);
  const taskId = sanitizeHTML(item.taskId || item.promptId);
  const capability = sanitizeHTML(item.capabilityId || item.actionIdentifier);
  const agent = sanitizeHTML(item.targetAgentId || 'local-agent');
  const runtime = sanitizeHTML(item.runtimeCategory || 'runtime');
  const submittedBy = sanitizeHTML(item.submittedBy || 'operator');
  const relativeTime = formatRelativeTime(
    typeof item.createdAt === 'number' ? new Date(item.createdAt).toISOString() : item.createdAt,
  );

  const expired = isApprovalExpired(item, now);

  let effectiveState = item.state;
  if (expired && effectiveState === 'PENDING') {
    effectiveState = 'EXPIRED';
  }

  const riskLevel = (item.riskTier || 'HIGH').toLowerCase();

  let stateBadge = '';
  if (effectiveState === 'APPROVED') {
    stateBadge = '<span class="status-badge status-badge--completed">✓ Approved</span>';
  } else if (effectiveState === 'DENIED') {
    stateBadge = '<span class="status-badge status-badge--failed">✗ Denied</span>';
  } else if (effectiveState === 'EXPIRED') {
    stateBadge = '<span class="status-badge status-badge--cancelled">⏱ Expired / Stale</span>';
  } else if (effectiveState === 'RECONCILING') {
    stateBadge =
      '<span class="status-badge status-badge--dispatched">↻ Reconciling with backend...</span>';
  } else {
    const remainingSec = formatRemainingExpirySeconds(item.expiresAt, now);
    stateBadge = `<span class="status-badge status-badge--awaiting_approval">Awaiting Decision (${remainingSec}s)</span>`;
  }

  const isActionable = isApprovalActionable({ ...item, state: effectiveState }, now);

  return `
    <div class="approval-card" role="listitem" data-prompt-id="${promptId}" data-task-id="${taskId}">
      <div class="approval-card__header">
        <h3 class="approval-card__title">${title}</h3>
        <div style="display: flex; gap: var(--space-2); align-items: center;">
          <span class="risk-badge risk-badge--${riskLevel}">${riskLevel} risk</span>
          ${stateBadge}
        </div>
      </div>
      <div class="approval-card__detail">
        <p><strong>Capability:</strong> ${capability} → <strong>Agent:</strong> ${agent}</p>
        <p><strong>Runtime:</strong> ${runtime} · <strong>Submitted by:</strong> ${submittedBy}</p>
        <p><strong>Created:</strong> ${sanitizeHTML(relativeTime)}</p>
        ${item.receiptHash ? `<p><strong>Receipt Hash:</strong> <code class="evidence-hash">${sanitizeHTML(item.receiptHash.substring(0, 16))}…</code></p>` : ''}
      </div>
      ${
        item.policyDecision
          ? `<p style="font-size: var(--text-xs); color: var(--text-tertiary);">Policy: ${sanitizeHTML(item.policyDecision.policyVersion)} · Hash: <code>${sanitizeHTML(item.policyDecision.policyHash.substring(0, 16))}…</code></p>`
          : ''
      }
      <div class="approval-card__actions">
        <button class="btn btn--primary btn--sm approval-action-btn" data-action="ALLOW" data-prompt-id="${promptId}" ${isActionable ? '' : 'disabled'}>
          Approve
        </button>
        <button class="btn btn--danger btn--sm approval-action-btn" data-action="DENY" data-prompt-id="${promptId}" ${isActionable ? '' : 'disabled'}>
          Reject
        </button>
        <button class="btn btn--ghost btn--sm task-detail-trigger" data-task-id="${taskId}" type="button">
          View Details
        </button>
      </div>
      <div class="approval-confirmation-box" id="approval-confirm-${promptId}" role="alertdialog" aria-labelledby="approval-confirm-title-${promptId}" aria-describedby="approval-confirm-desc-${promptId}" style="display: none;">
        <h4 id="approval-confirm-title-${promptId}" class="approval-confirmation-title"></h4>
        <p id="approval-confirm-desc-${promptId}" class="approval-confirmation-desc"></p>
        <div class="approval-notes-group">
          <label for="approval-notes-${promptId}" class="approval-notes-label">Notes / Reason (optional, max 1024 chars):</label>
          <input type="text" id="approval-notes-${promptId}" class="form-input approval-notes-input" placeholder="Operator notes..." maxlength="1024" />
        </div>
        <div class="approval-confirmation-buttons">
          <button type="button" class="btn btn--sm confirm-decision-btn" id="confirm-decision-${promptId}"></button>
          <button type="button" class="btn btn--ghost btn--sm abort-decision-btn" id="abort-decision-${promptId}">Cancel</button>
        </div>
        <div id="approval-error-${promptId}" class="approval-error-message" role="alert" style="display: none; color: var(--color-error); margin-top: 0.5rem; font-size: 0.875rem;"></div>
      </div>
    </div>
  `;
}

function bindApprovalActionButtons(containerOrCard: HTMLElement): void {
  containerOrCard.querySelectorAll<HTMLElement>('.approval-card').forEach((card) => {
    const promptId = card.dataset['promptId'];
    if (!promptId) return;

    const actionsContainer = card.querySelector<HTMLElement>('.approval-card__actions');
    const confirmBox = card.querySelector<HTMLElement>(`#approval-confirm-${promptId}`);
    const titleEl = card.querySelector<HTMLElement>(`#approval-confirm-title-${promptId}`);
    const descEl = card.querySelector<HTMLElement>(`#approval-confirm-desc-${promptId}`);
    const notesInput = card.querySelector<HTMLInputElement>(`#approval-notes-${promptId}`);
    const confirmBtn = card.querySelector<HTMLButtonElement>(`#confirm-decision-${promptId}`);
    const abortBtn = card.querySelector<HTMLButtonElement>(`#abort-decision-${promptId}`);
    const errorEl = card.querySelector<HTMLElement>(`#approval-error-${promptId}`);

    if (!actionsContainer || !confirmBox || !confirmBtn || !abortBtn) return;

    let pendingDecision: 'ALLOW' | 'DENY' = 'ALLOW';
    let isSubmitting = false;

    // Action triggers (Approve / Reject)
    actionsContainer.querySelectorAll<HTMLButtonElement>('.approval-action-btn').forEach((btn) => {
      if (btn.dataset['bound'] === 'true') return;
      btn.dataset['bound'] = 'true';

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        const action = btn.dataset['action'] as 'ALLOW' | 'DENY';
        if (!action) return;

        const item = state.approvals.find((a) => a.promptId === promptId);
        if (!item || !isApprovalActionable(item)) {
          if (item && item.state === 'PENDING') {
            item.state = 'EXPIRED';
          }
          markApprovalCardExpiredInDOM(promptId);
          if (item?.taskId && state.openTaskId === item.taskId) {
            markTaskModalApprovalExpiredInDOM(promptId);
          }
          approvalExpiryManager.sync();
          if (errorEl) {
            errorEl.style.display = 'block';
            errorEl.textContent = 'This approval prompt has expired or is no longer actionable.';
          }
          return;
        }

        pendingDecision = action;
        actionsContainer.style.display = 'none';
        confirmBox.style.display = 'block';
        if (errorEl) {
          errorEl.style.display = 'none';
          errorEl.textContent = '';
        }

        const capability = item.capabilityId || item.actionIdentifier || 'capability';
        const agent = item.targetAgentId || 'agent';

        if (action === 'ALLOW') {
          if (titleEl) titleEl.textContent = 'Approve Task Execution?';
          if (descEl) {
            descEl.innerHTML = `Granting human authorization for capability <strong>${sanitizeHTML(capability)}</strong> on agent <strong>${sanitizeHTML(agent)}</strong> will transition the task to EXECUTING and allow runtime operations to proceed.`;
          }
          confirmBtn.textContent = 'Confirm Approval';
          confirmBtn.className = 'btn btn--primary btn--sm confirm-decision-btn';
        } else {
          if (titleEl) titleEl.textContent = 'Reject Task Execution?';
          if (descEl) {
            descEl.innerHTML = `Denying human authorization will immediately transition the task to FAILED with error code APPROVAL_DENIED. This decision is terminal and cannot be undone.`;
          }
          confirmBtn.textContent = 'Confirm Rejection';
          confirmBtn.className = 'btn btn--danger btn--sm confirm-decision-btn';
        }

        if (notesInput) {
          notesInput.value = '';
          notesInput.focus();
        } else {
          abortBtn.focus();
        }
      });
    });

    // Abort button
    if (abortBtn.dataset['bound'] !== 'true') {
      abortBtn.dataset['bound'] = 'true';
      abortBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmBox.style.display = 'none';
        actionsContainer.style.display = '';
        if (errorEl) {
          errorEl.style.display = 'none';
          errorEl.textContent = '';
        }
        const trigger = actionsContainer.querySelector<HTMLButtonElement>(
          `.approval-action-btn[data-action="${pendingDecision}"]`,
        );
        if (trigger) trigger.focus();
      });
    }

    // Confirm button
    if (confirmBtn.dataset['bound'] !== 'true') {
      confirmBtn.dataset['bound'] = 'true';
      confirmBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (isSubmitting) return; // Duplicate submission guard

        // Recheck expiry immediately before submitting decision
        const currentItem = state.approvals.find((a) => a.promptId === promptId);
        if (!currentItem || !isApprovalActionable(currentItem)) {
          if (currentItem && currentItem.state === 'PENDING') {
            currentItem.state = 'EXPIRED';
          }
          markApprovalCardExpiredInDOM(promptId);
          if (currentItem?.taskId && state.openTaskId === currentItem.taskId) {
            markTaskModalApprovalExpiredInDOM(promptId);
          }
          approvalExpiryManager.sync();
          return;
        }

        isSubmitting = true;

        confirmBtn.disabled = true;
        confirmBtn.setAttribute('aria-disabled', 'true');
        abortBtn.disabled = true;
        confirmBtn.textContent = pendingDecision === 'ALLOW' ? 'Approving...' : 'Rejecting...';
        if (errorEl) {
          errorEl.style.display = 'none';
          errorEl.textContent = '';
        }

        const notes = notesInput?.value?.trim() || undefined;

        try {
          const result = await executeApprovalDecision(promptId, pendingDecision, notes);

          // Update card UI
          confirmBox.remove();
          actionsContainer
            .querySelectorAll<HTMLButtonElement>('.approval-action-btn')
            .forEach((b) => {
              b.disabled = true;
            });

          const isApproved = result.decision === 'ALLOW' || result.state === 'APPROVED';
          const badgeHtml = isApproved
            ? '<span class="status-badge status-badge--completed">✓ Approved</span>'
            : '<span class="status-badge status-badge--failed">✗ Denied</span>';

          const existingHeaderBadge = card.querySelector<HTMLElement>(
            '.approval-card__header .status-badge',
          );
          if (existingHeaderBadge) {
            existingHeaderBadge.outerHTML = badgeHtml;
          } else {
            const header = card.querySelector<HTMLElement>('.approval-card__header');
            if (header) header.insertAdjacentHTML('beforeend', badgeHtml);
          }

          const detail = card.querySelector<HTMLElement>('.approval-card__detail');
          if (detail) {
            if (result.decidedBy && !detail.querySelector('.approval-decided-by')) {
              detail.insertAdjacentHTML(
                'beforeend',
                `<p class="approval-decided-by"><strong>Decided by:</strong><span class="decided-by-value"> ${sanitizeHTML(result.decidedBy)}</span></p>`,
              );
            }
            if (result.receiptHash && !detail.querySelector('.evidence-hash')) {
              detail.insertAdjacentHTML(
                'beforeend',
                `<p><strong>Receipt Hash:</strong> <code class="evidence-hash">${sanitizeHTML(result.receiptHash.substring(0, 16))}…</code></p>`,
              );
            }
          }

          // If task detail modal is open for this task, update it too
          const item = state.approvals.find((a) => a.promptId === promptId);
          if (state.openTaskId && item && state.openTaskId === item.taskId) {
            const modalBadge = document.querySelector('#task-detail-content .status-badge');
            if (modalBadge) {
              modalBadge.className = isApproved
                ? 'status-badge status-badge--executing'
                : 'status-badge status-badge--failed';
              modalBadge.textContent = isApproved ? 'Executing' : 'Failed';
            }
            const modalActions = document.getElementById('task-detail-actions');
            if (modalActions) modalActions.remove();
            const modalApprovalBox = document.getElementById('modal-approval-confirmation-box');
            if (modalApprovalBox) modalApprovalBox.remove();
            const cancelBox = document.getElementById('cancel-confirmation-box');
            if (cancelBox && !isApproved) cancelBox.remove();
          }

          void loadSummary();
        } catch (err: unknown) {
          isSubmitting = false;
          confirmBtn.disabled = false;
          confirmBtn.removeAttribute('aria-disabled');
          confirmBtn.textContent =
            pendingDecision === 'ALLOW' ? 'Confirm Approval' : 'Confirm Rejection';
          abortBtn.disabled = false;

          let errorMsg = 'Failed to submit decision. Please try again.';
          if (err instanceof DashboardAPIError) {
            if (err.statusCode === 409) {
              errorMsg = 'This approval prompt has already been resolved.';
              const item = state.approvals.find((a) => a.promptId === promptId);
              if (item) item.state = 'APPROVED';
            } else if (err.statusCode === 410) {
              errorMsg = 'This approval prompt has expired.';
              const item = state.approvals.find((a) => a.promptId === promptId);
              if (item) item.state = 'EXPIRED';
              markTaskModalApprovalExpiredInDOM(promptId);
              markApprovalCardExpiredInDOM(promptId);
              approvalExpiryManager.sync();
              const badge = card.querySelector<HTMLElement>('.approval-card__header .status-badge');
              if (badge) {
                badge.className = 'status-badge status-badge--cancelled';
                badge.textContent = '⏱ Expired / Stale';
              }
              actionsContainer
                .querySelectorAll<HTMLButtonElement>('.approval-action-btn')
                .forEach((b) => {
                  b.disabled = true;
                });
            } else if (err.statusCode === 400) {
              errorMsg = 'Nonce mismatch or invalid input. Approval prompt is stale.';
            } else if (err.statusCode === 403) {
              errorMsg = 'Access denied: tenant mismatch.';
            } else if (err.statusCode === 404) {
              errorMsg = 'Approval prompt not found or no longer active.';
            } else if (err.statusCode === 503) {
              errorMsg = 'Approval host service is currently unavailable.';
            }
          } else if (err instanceof Error && err.message.includes('fetch failed')) {
            errorMsg =
              'Decision status uncertain due to network failure. Please verify connection.';
          }

          if (errorEl) {
            errorEl.style.display = 'block';
            errorEl.textContent = errorMsg;
          }
        }
      });
    }

    // Escape key dismisses confirmation on card
    card.addEventListener('keydown', (e: Event) => {
      const keyEvent = e as KeyboardEvent;
      if (keyEvent.key === 'Escape' && confirmBox.style.display !== 'none') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        confirmBox.style.display = 'none';
        actionsContainer.style.display = '';
        const trigger = actionsContainer.querySelector<HTMLButtonElement>(
          `.approval-action-btn[data-action="${pendingDecision}"]`,
        );
        if (trigger) trigger.focus();
      }
    });
  });
}

function bindTaskDetailTriggers(containerOrCard: HTMLElement): void {
  containerOrCard.querySelectorAll<HTMLElement>('.task-detail-trigger').forEach((btn) => {
    if (btn.dataset['bound'] === 'true') return;
    btn.dataset['bound'] = 'true';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const taskId = btn.dataset['taskId'];
      if (taskId) void openTaskDetail(taskId);
    });
  });
}

// ============================================================
// Activity Stream View
// ============================================================

function initActivityView(): void {
  const loadMoreBtn = $('activity-load-more');
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => void loadActivityStream(false));
  }
}

async function loadActivityStream(reset: boolean): Promise<void> {
  try {
    if (reset) {
      state.activity = [];
      state.activityCursor = undefined;
    }

    const response = await apiClient.getActivity({
      cursor: state.activityCursor,
      limit: 30,
    });

    // 053-SEC-05: Deduplicate event IDs and maintain deterministic sorting
    const newItems = response.items;
    const existingIds = new Set(state.activity.map((a) => a.event_id));
    const merged = reset
      ? newItems
      : [...state.activity, ...newItems.filter((i) => !existingIds.has(i.event_id))];

    merged.sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));

    // Bounded rendering: cap to maximum 100 entries to protect browser memory
    state.activity = merged.slice(0, 100);
    state.activityCursor = response.nextCursor;
    state.activityTotal = response.total;

    renderActivityStream();
  } catch (err) {
    console.error('[Dashboard] Failed to load activity stream:', err);
  }
}

function renderActivityStream(): void {
  renderActivityList('activity-stream-container', 'activity-stream-empty', state.activity);

  const pagination = $('activity-pagination');
  if (pagination) {
    pagination.hidden = !state.activityCursor;
  }
}

// ============================================================
// Shared Activity Rendering
// ============================================================

function renderActivityList(
  containerId: string,
  emptyId: string,
  items: ActivityItemResponse[],
): void {
  const container = $(containerId);
  const empty = $(emptyId);

  if (!container) return;

  if (items.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML || '<div class="empty-state"><p>No activity events recorded.</p></div>',
    );
    return;
  }

  if (empty) empty.hidden = true;

  const rows = items.map(generateActivityItemHTML).join('');
  setSafeHTML(container, rows);
}

// ============================================================
// Formatting Helpers
// ============================================================

function formatState(state: string): string {
  return state
    .replace(/_/g, ' ')
    .split(' ')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function getActivityIconClass(schemaId: string): string {
  if (schemaId.includes('approval')) return 'activity-item__icon--approval';
  if (schemaId.includes('policy')) return 'activity-item__icon--policy';
  if (schemaId.includes('completed') || schemaId.includes('receipt'))
    return 'activity-item__icon--success';
  if (schemaId.includes('failed') || schemaId.includes('error'))
    return 'activity-item__icon--error';
  return 'activity-item__icon--task';
}

function getActivityIcon(schemaId: string): string {
  if (schemaId.includes('approval')) return '🛡';
  if (schemaId.includes('policy')) return '📋';
  if (schemaId.includes('completed') || schemaId.includes('receipt')) return '✓';
  if (schemaId.includes('failed') || schemaId.includes('error')) return '✗';
  if (schemaId.includes('created') || schemaId.includes('submitted')) return '➕';
  if (schemaId.includes('dispatched') || schemaId.includes('leased')) return '📡';
  return '⚡';
}

function formatSchemaLabel(schemaId: string): string {
  // nexusos.tasks.created → Tasks Created
  const parts = schemaId.split('.');
  if (parts.length >= 2) {
    const domain = parts[parts.length - 2];
    const action = parts[parts.length - 1];
    return `${capitalize(domain)} ${capitalize(action)}`;
  }
  return schemaId;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function summarizePayload(payload: Record<string, unknown>): string {
  const parts: string[] = [];

  if (typeof payload['taskId'] === 'string') {
    parts.push(`Task: ${(payload['taskId'] as string).substring(0, 8)}…`);
  }
  if (typeof payload['state'] === 'string') {
    parts.push(`State: ${formatState(payload['state'] as string)}`);
  }
  if (typeof payload['capabilityId'] === 'string') {
    parts.push(`Cap: ${payload['capabilityId'] as string}`);
  }

  return parts.join(' · ');
}

// ============================================================
// Agent Roster View
// ============================================================

function initAgentsView(): void {
  const roleSelect = $('agent-role-filter') as HTMLSelectElement | null;
  if (roleSelect) {
    roleSelect.addEventListener('change', () => {
      state.agentRoleFilter = roleSelect.value;
      void loadAgents(true);
    });
  }

  const statusSelect = $('agent-status-filter') as HTMLSelectElement | null;
  if (statusSelect) {
    statusSelect.addEventListener('change', () => {
      state.agentStatusFilter = statusSelect.value;
      void loadAgents(true);
    });
  }

  const refreshBtn = $('agent-refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => void loadAgents(true));
  }
}

async function loadAgents(reset: boolean = false): Promise<void> {
  const container = $('agent-roster-container');
  const reqId = ++state.agentsRequestId;

  if (reset && container) {
    setSafeHTML(
      container,
      '<div class="loading-state" role="status" aria-live="polite"><div class="loading-spinner"></div><p>Loading agent roster…</p></div>',
    );
  }

  try {
    const res = await apiClient.listAgents({
      role: (state.agentRoleFilter as any) || undefined,
      status: (state.agentStatusFilter as any) || undefined,
      limit: 100,
    });

    // Guard against stale response overwriting newer response
    if (reqId !== state.agentsRequestId) return;

    state.agents = res.items;
    renderAgentRoster(res.items);
  } catch (err) {
    if (reqId !== state.agentsRequestId) return;
    console.error('[Dashboard] Failed to load agents:', err);
    if (container) {
      setSafeHTML(
        container,
        `<div class="error-state" role="alert"><p>Failed to load agent roster.</p><button id="agent-retry-btn" class="btn btn--outline btn--sm" type="button">Retry</button></div>`,
      );
      const retryBtn = $('agent-retry-btn');
      if (retryBtn) {
        retryBtn.addEventListener('click', () => void loadAgents(true));
      }
    }
  }
}

function renderAgentRoster(agents: AgentRecord[]): void {
  const container = $('agent-roster-container');
  const empty = $('agent-roster-empty');
  if (!container) return;

  if (agents.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML ||
        '<div class="empty-state"><p>No agents registered in this workspace.</p></div>',
    );
    return;
  }

  if (empty) empty.hidden = true;

  // Bounded rendering: maximum 100 agents
  const boundedAgents = agents.slice(0, 100);
  const cardsHTML = boundedAgents.map((agent) => generateAgentCardHTML(agent)).join('');
  const truncationNotice =
    agents.length >= 100
      ? '<div class="truncation-notice">Displaying maximum bounded items (100).</div>'
      : '';

  setSafeHTML(container, cardsHTML + truncationNotice);
}

function getRoleBadge(role: string): string {
  switch (role) {
    case 'COORDINATOR':
      return '<span class="role-badge role-badge--coordinator">🎯 Coordinator</span>';
    case 'SPECIALIST':
      return '<span class="role-badge role-badge--specialist">🔬 Specialist</span>';
    case 'SUPERVISOR':
      return '<span class="role-badge role-badge--supervisor">👁 Supervisor</span>';
    case 'WORKER':
      return '<span class="role-badge role-badge--worker">⚙ Worker</span>';
    default:
      return `<span class="role-badge">${sanitizeHTML(role)}</span>`;
  }
}

function getAgentStatusPill(status: string): string {
  switch (status) {
    case 'AVAILABLE':
      return '<span class="agent-status-pill agent-status-pill--available"><span class="status-dot"></span><span class="status-label">Available / Healthy</span></span>';
    case 'BUSY':
      return '<span class="agent-status-pill agent-status-pill--busy"><span class="status-dot"></span><span class="status-label">Busy / Working</span></span>';
    case 'UNHEALTHY':
      return '<span class="agent-status-pill agent-status-pill--unhealthy"><span class="status-dot"></span><span class="status-label">Unhealthy / Offline</span></span>';
    case 'RETIRED':
      return '<span class="agent-status-pill agent-status-pill--retired"><span class="status-dot"></span><span class="status-label">Retired</span></span>';
    case 'REGISTERED':
      return '<span class="agent-status-pill"><span class="status-dot"></span><span class="status-label">Registered</span></span>';
    default:
      return `<span class="agent-status-pill"><span class="status-dot"></span><span class="status-label">${sanitizeHTML(status)}</span></span>`;
  }
}

function generateAgentCardHTML(agent: AgentRecord): string {
  const agentId = sanitizeHTML(agent.agentId);
  const roleBadge = getRoleBadge(agent.role);
  const statusPill = getAgentStatusPill(agent.status);
  const relativeHeartbeat = formatRelativeTime(agent.lastHeartbeat);
  const version = sanitizeHTML(agent.version || '1.0.0');
  const activeCount = agent.activeTaskIds ? agent.activeTaskIds.length : 0;
  const loadPct = Math.round((agent.currentLoad || 0) * 100);
  const loadText = `${loadPct}% (${activeCount} active)`;
  const workspaceText = sanitizeHTML(agent.workspaceScope.join(', ') || 'all');
  const caps = (agent.capabilities || [])
    .map((c) => `<span class="cap-tag">${sanitizeHTML(c)}</span>`)
    .join('');

  return `
    <div class="agent-card" role="listitem" tabindex="0" data-agent-id="${agentId}">
      <div class="agent-card__header">
        <div class="agent-card__title-group">
          <span class="agent-card__name">${agentId}</span>
          <span class="agent-card__id">v${version}</span>
        </div>
        <div class="agent-card__badges">
          ${roleBadge}
          ${statusPill}
        </div>
      </div>
      <div class="agent-card__meta">
        <div class="agent-card__meta-item">
          <span class="agent-card__meta-label">Task Load</span>
          <span class="agent-card__meta-value">${loadText}</span>
        </div>
        <div class="agent-card__meta-item">
          <span class="agent-card__meta-label">Heartbeat</span>
          <span class="agent-card__meta-value">${sanitizeHTML(relativeHeartbeat)}</span>
        </div>
        <div class="agent-card__meta-item">
          <span class="agent-card__meta-label">Workspaces</span>
          <span class="agent-card__meta-value">${workspaceText}</span>
        </div>
        <div class="agent-card__meta-item">
          <span class="agent-card__meta-label">Capabilities</span>
          <span class="agent-card__meta-value">${(agent.capabilities || []).length} declared</span>
        </div>
      </div>
      <div class="agent-capabilities" aria-label="Capabilities">
        ${caps || '<span class="cap-tag">none</span>'}
      </div>
    </div>
  `;
}

// ============================================================
// Delegation Cockpit View (Hierarchy & Timeline)
// ============================================================

function initDelegationsView(): void {
  const statusSelect = $('delegation-status-filter') as HTMLSelectElement | null;
  if (statusSelect) {
    statusSelect.addEventListener('change', () => {
      state.delegationStatusFilter = statusSelect.value;
      void loadDelegations(true);
    });
  }

  const refreshBtn = $('delegation-refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => void loadDelegations(true));
  }
}

async function loadDelegations(reset: boolean = false): Promise<void> {
  const treeContainer = $('delegation-tree-container');
  const timelineContainer = $('delegation-timeline-container');
  const reqId = ++state.delegationsRequestId;

  if (reset) {
    if (treeContainer) {
      setSafeHTML(
        treeContainer,
        '<div class="loading-state" role="status" aria-live="polite"><div class="loading-spinner"></div><p>Loading delegation hierarchy…</p></div>',
      );
    }
    if (timelineContainer) {
      setSafeHTML(
        timelineContainer,
        '<div class="loading-state" role="status" aria-live="polite"><div class="loading-spinner"></div><p>Loading activity timeline…</p></div>',
      );
    }
  }

  try {
    const res = await apiClient.listDelegations({
      status: (state.delegationStatusFilter as any) || undefined,
      limit: 100,
    });

    // Guard against stale response
    if (reqId !== state.delegationsRequestId) return;

    state.delegations = res.items;
    renderDelegationTree(res.items);
    renderDelegationTimeline(res.items);
  } catch (err) {
    if (reqId !== state.delegationsRequestId) return;
    console.error('[Dashboard] Failed to load delegations:', err);
    if (treeContainer) {
      setSafeHTML(
        treeContainer,
        `<div class="error-state" role="alert"><p>Failed to load delegation hierarchy.</p><button id="delegation-retry-btn" class="btn btn--outline btn--sm" type="button">Retry</button></div>`,
      );
      const retryBtn = $('delegation-retry-btn');
      if (retryBtn) {
        retryBtn.addEventListener('click', () => void loadDelegations(true));
      }
    }
    if (timelineContainer) {
      setSafeHTML(
        timelineContainer,
        `<div class="error-state" role="alert"><p>Failed to load timeline.</p></div>`,
      );
    }
  }
}

function renderDelegationTree(delegations: DelegationSummary[]): void {
  const container = $('delegation-tree-container');
  const empty = $('delegation-tree-empty');
  if (!container) return;

  if (delegations.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML || '<div class="empty-state"><p>No delegation sessions recorded.</p></div>',
    );
    return;
  }

  if (empty) empty.hidden = true;

  // Stable ordering: sort deterministically by depth, then by delegationId ascending
  const sorted = [...delegations].sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.delegationId.localeCompare(b.delegationId);
  });

  // Bound to 100 nodes with cycle protection
  const bounded = sorted.slice(0, 100);
  const visited = new Set<string>();
  const nodesHTML: string[] = [];

  for (const session of bounded) {
    if (visited.has(session.delegationId)) continue;
    visited.add(session.delegationId);
    nodesHTML.push(generateDelegationNodeHTML(session));
  }

  const truncationNotice =
    delegations.length >= 100
      ? '<div class="truncation-notice">Displaying maximum bounded sessions (100).</div>'
      : '';

  setSafeHTML(container, nodesHTML.join('') + truncationNotice);
}

function getDelegationStatusBadge(status: string): string {
  switch (status) {
    case 'ACCEPTED':
      return '<span class="status-badge status-badge--submitted">Accepted</span>';
    case 'EXECUTING':
      return '<span class="status-badge status-badge--executing">Executing</span>';
    case 'COMPLETED':
      return '<span class="status-badge status-badge--completed">Completed</span>';
    case 'FAILED':
      return '<span class="status-badge status-badge--failed">Failed</span>';
    case 'CANCELLED':
      return '<span class="status-badge status-badge--cancelled">Cancelled</span>';
    case 'REJECTED':
      return '<span class="status-badge status-badge--failed">Rejected</span>';
    case 'TIMED_OUT':
      return '<span class="status-badge status-badge--failed">Timed Out</span>';
    default:
      return `<span class="status-badge">${sanitizeHTML(status)}</span>`;
  }
}

function generateDelegationNodeHTML(session: DelegationSummary): string {
  const delegationId = sanitizeHTML(session.delegationId);
  const delegatorAgent = sanitizeHTML(session.delegatorAgentId);
  const assignedAgent = sanitizeHTML(session.assignedAgentId);
  const parentTask = sanitizeHTML(session.parentTaskId);
  const childTask = sanitizeHTML(session.childTaskId);
  const depth = Math.min(Math.max(session.depth || 1, 1), 3);
  const depthClass = `delegation-tree-node--depth-${depth}`;
  const statusBadge = getDelegationStatusBadge(session.status);
  const relativeExpiry = formatRelativeTime(new Date(session.expiresAt).toISOString());

  const receiptBadge = session.hasChildReceipt
    ? `<span class="badge--receipt" title="Cryptographically verified child receipt">✓ Receipt Settled</span>`
    : '';
  const compensationBadge = session.hasCompensation
    ? `<span class="badge--compensation" title="Compensation / rollback recorded">↺ Compensated</span>`
    : '';
  const leaseBadge = session.childLeaseId
    ? `<span class="badge--lease" title="Child Execution Lease ID">Lease: ${sanitizeHTML(session.childLeaseId.substring(0, 8))}…</span>`
    : '';

  return `
    <div class="delegation-tree-node ${depthClass}" role="treeitem" tabindex="0" data-delegation-id="${delegationId}" aria-expanded="true">
      <div class="delegation-tree-node__header">
        <div class="delegation-tree-node__agents">
          <span class="agent-id-pill" title="Parent Delegator Agent">${delegatorAgent}</span>
          <span class="delegation-arrow" aria-hidden="true">➔</span>
          <span class="agent-id-pill" title="Assigned Child Agent">${assignedAgent}</span>
        </div>
        ${statusBadge}
      </div>
      <div class="delegation-tree-node__tasks">
        <span>Task <span class="task-id-mono">${parentTask.substring(0, 8)}…</span></span>
        <span class="delegation-arrow" aria-hidden="true">➔</span>
        <span>Sub-Task <span class="task-id-mono">${childTask.substring(0, 8)}…</span></span>
      </div>
      <div class="delegation-tree-node__meta">
        <span class="badge--depth">Depth ${depth}</span>
        ${leaseBadge}
        ${receiptBadge}
        ${compensationBadge}
        <span class="task-id-mono" style="margin-left: auto;">Expires: ${sanitizeHTML(relativeExpiry)}</span>
      </div>
    </div>
  `;
}

export interface DelegationTimelineEvent {
  id: string;
  delegationId: string;
  type:
    | 'ACCEPTED'
    | 'EXECUTING'
    | 'COMPLETED'
    | 'FAILED'
    | 'CANCELLED'
    | 'REJECTED'
    | 'TIMED_OUT'
    | 'RECEIPT'
    | 'COMPENSATION';
  timestamp: number;
  title: string;
  description: string;
  delegatorAgentId: string;
  assignedAgentId: string;
  taskId: string;
}

function buildDelegationTimeline(delegations: DelegationSummary[]): DelegationTimelineEvent[] {
  const events: DelegationTimelineEvent[] = [];

  for (const session of delegations) {
    // Event: Status event
    const statusType = session.status as DelegationTimelineEvent['type'];
    events.push({
      id: `${session.delegationId}-${session.status.toLowerCase()}`,
      delegationId: session.delegationId,
      type: statusType,
      timestamp: session.expiresAt,
      title: `Delegation ${formatState(session.status)}`,
      description: `${session.delegatorAgentId} ➔ ${session.assignedAgentId} (Sub-Task ${session.childTaskId.substring(0, 8)}…)`,
      delegatorAgentId: session.delegatorAgentId,
      assignedAgentId: session.assignedAgentId,
      taskId: session.childTaskId,
    });

    // Event: Cryptographic settlement
    if (session.hasChildReceipt) {
      events.push({
        id: `${session.delegationId}-receipt`,
        delegationId: session.delegationId,
        type: 'RECEIPT',
        timestamp: session.expiresAt,
        title: 'Receipt Cryptographically Settled',
        description: `Evidence verified for child task ${session.childTaskId.substring(0, 8)}…`,
        delegatorAgentId: session.delegatorAgentId,
        assignedAgentId: session.assignedAgentId,
        taskId: session.childTaskId,
      });
    }

    // Event: Compensation / rollback
    if (session.hasCompensation) {
      events.push({
        id: `${session.delegationId}-compensation`,
        delegationId: session.delegationId,
        type: 'COMPENSATION',
        timestamp: session.expiresAt,
        title: 'Compensation Rollback Executed',
        description: `Compensating action settled for task ${session.childTaskId.substring(0, 8)}…`,
        delegatorAgentId: session.delegatorAgentId,
        assignedAgentId: session.assignedAgentId,
        taskId: session.childTaskId,
      });
    }
  }

  // Sort descending by timestamp (newest first)
  events.sort((a, b) => b.timestamp - a.timestamp);

  // Bounded to 100 events
  return events.slice(0, 100);
}

function generateDelegationTimelineItemHTML(event: DelegationTimelineEvent): string {
  const iconMap: Record<DelegationTimelineEvent['type'], { icon: string; cls: string }> = {
    ACCEPTED: { icon: '➕', cls: 'delegation-timeline-item__icon--created' },
    EXECUTING: { icon: '⚡', cls: 'delegation-timeline-item__icon--executing' },
    COMPLETED: { icon: '✓', cls: 'delegation-timeline-item__icon--completed' },
    FAILED: { icon: '✗', cls: 'delegation-timeline-item__icon--failed' },
    CANCELLED: { icon: '⊘', cls: 'delegation-timeline-item__icon--cancelled' },
    REJECTED: { icon: '✗', cls: 'delegation-timeline-item__icon--failed' },
    TIMED_OUT: { icon: '⏱', cls: 'delegation-timeline-item__icon--failed' },
    RECEIPT: { icon: '🛡', cls: 'delegation-timeline-item__icon--receipt' },
    COMPENSATION: { icon: '↺', cls: 'delegation-timeline-item__icon--compensation' },
  };

  const { icon, cls } = iconMap[event.type] || { icon: '•', cls: '' };
  const relativeTime = formatRelativeTime(new Date(event.timestamp).toISOString());

  return `
    <div class="delegation-timeline-item" role="listitem">
      <div class="delegation-timeline-item__icon ${cls}" aria-hidden="true">
        ${icon}
      </div>
      <div class="delegation-timeline-item__body">
        <span class="delegation-timeline-item__title">${sanitizeHTML(event.title)}</span>
        <span class="delegation-timeline-item__desc">${sanitizeHTML(event.description)}</span>
        <span class="delegation-timeline-item__time">${sanitizeHTML(relativeTime)} · Delegation ${sanitizeHTML(event.delegationId.substring(0, 8))}…</span>
      </div>
    </div>
  `;
}

function renderDelegationTimeline(delegations: DelegationSummary[]): void {
  const container = $('delegation-timeline-container');
  const empty = $('delegation-timeline-empty');
  if (!container) return;

  const events = buildDelegationTimeline(delegations);

  if (events.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML || '<div class="empty-state"><p>No timeline events available.</p></div>',
    );
    return;
  }

  if (empty) empty.hidden = true;

  const itemsHTML = events.map((ev) => generateDelegationTimelineItemHTML(ev)).join('');
  const truncationNotice =
    events.length >= 100
      ? '<div class="truncation-notice">Displaying maximum bounded events (100).</div>'
      : '';

  setSafeHTML(container, itemsHTML + truncationNotice);
}

// ============================================================
// Phase 3A: Persistent Memory Explorer
// ============================================================

/**
 * Redact / mask sensitive keys and credentials in property dictionaries (063-SEC-09).
 */
function maskSensitiveData(obj: unknown, depth = 0): unknown {
  if (depth > 5 || obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') {
    // Check if looks like a private key or bearer token
    if (obj.startsWith('bearer ') || obj.startsWith('Bearer ')) {
      return '[REDACTED_TOKEN]';
    }
    if (obj.includes('BEGIN' + ' PRIVATE KEY') || obj.includes('BEGIN' + ' RSA PRIVATE KEY')) {
      return '[REDACTED_KEY_MATERIAL]';
    }
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => maskSensitiveData(item, depth + 1));
  }
  if (typeof obj === 'object') {
    const sensitiveKeyPatterns = [
      /key/i,
      /secret/i,
      /token/i,
      /hmac/i,
      /password/i,
      /credential/i,
      /auth/i,
      /private/i,
      /cert/i,
    ];
    const masked: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const isSensitive = sensitiveKeyPatterns.some((p) => p.test(k));
      if (isSensitive) {
        masked[k] = '[REDACTED_SECRET]';
      } else {
        masked[k] = maskSensitiveData(v, depth + 1);
      }
    }
    return masked;
  }
  return obj;
}

function getSensitivityPill(sensitivity: MemorySensitivity | string): string {
  const s = String(sensitivity).toUpperCase();
  const map: Record<string, { label: string; cls: string }> = {
    PUBLIC: { label: 'Public', cls: 'sensitivity-pill--public' },
    INTERNAL: { label: 'Internal', cls: 'sensitivity-pill--internal' },
    CONFIDENTIAL: { label: 'Confidential', cls: 'sensitivity-pill--confidential' },
    RESTRICTED: { label: 'Restricted', cls: 'sensitivity-pill--restricted' },
  };
  const config = map[s] || { label: s, cls: 'sensitivity-pill--internal' };
  return `<span class="sensitivity-pill ${config.cls}">${sanitizeHTML(config.label)}</span>`;
}

function getMemoryStatusBadge(status: MemoryStatus | string): string {
  const s = String(status).toUpperCase();
  const map: Record<string, { label: string; cls: string }> = {
    ACTIVE: { label: 'Active', cls: 'status-badge--completed' },
    ARCHIVED: { label: 'Archived', cls: 'status-badge--cancelled' },
    TOMBSTONED: { label: 'Tombstoned', cls: 'status-badge--failed' },
  };
  const config = map[s] || { label: s, cls: 'status-badge--cancelled' };
  return `<span class="status-badge ${config.cls}">${sanitizeHTML(config.label)}</span>`;
}

function generateMemoryCardHTML(item: MemorySearchResultItem): string {
  const rec = item.record;
  const memoryId = sanitizeHTML(rec.id);
  const memoryClass = sanitizeHTML(rec.class);
  const title = rec.title ? sanitizeHTML(rec.title) : 'Untitled Memory';
  const preview = sanitizeHTML(
    rec.summary || (rec.content.length > 180 ? rec.content.substring(0, 180) + '…' : rec.content),
  );
  const statusBadge = getMemoryStatusBadge(rec.status);
  const sensitivityPill = getSensitivityPill(rec.sensitivity);
  const confidencePercent = Math.round(rec.confidence * 100);
  const relativeCreated = formatRelativeTime(rec.createdAt);
  const tagsHTML = (rec.tags || [])
    .slice(0, 5)
    .map((tag) => `<span class="tag-pill">${sanitizeHTML(tag)}</span>`)
    .join('');

  return `
    <article class="memory-card" role="article" tabindex="0" data-memory-id="${memoryId}" aria-labelledby="mem-title-${memoryId}">
      <div class="memory-card__header">
        <div class="memory-card__class-badge">${memoryClass}</div>
        ${statusBadge}
        <div style="margin-left: auto;">${sensitivityPill}</div>
      </div>
      <div class="memory-card__body">
        <h3 id="mem-title-${memoryId}" class="memory-card__title">${title}</h3>
        <p class="memory-card__preview">${preview}</p>
        ${tagsHTML ? `<div class="memory-card__tags">${tagsHTML}</div>` : ''}
      </div>
      <div class="memory-card__meta">
        <span class="confidence-pill" title="Advisory confidence score">${confidencePercent}% Confidence</span>
        <span class="memory-card__time">${sanitizeHTML(relativeCreated)}</span>
        <span class="evidence-hash" style="margin-left: auto;" title="${memoryId}">${memoryId.substring(0, 8)}…</span>
      </div>
    </article>
  `;
}

function initMemoryView(): void {
  const searchInput = $('memory-search-input') as HTMLInputElement | null;
  const classFilter = $('memory-class-filter') as HTMLSelectElement | null;
  const sensitivityFilter = $('memory-sensitivity-filter') as HTMLSelectElement | null;
  const statusFilter = $('memory-status-filter') as HTMLSelectElement | null;
  const refreshBtn = $('memory-refresh-btn');

  let searchTimeout: ReturnType<typeof setTimeout> | null = null;
  searchInput?.addEventListener('input', () => {
    if (searchTimeout) clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      state.memorySearchQuery = searchInput.value.trim();
      void loadMemory(true);
    }, 300);
  });

  classFilter?.addEventListener('change', () => {
    state.memoryClassFilter = classFilter.value;
    void loadMemory(true);
  });

  sensitivityFilter?.addEventListener('change', () => {
    state.memorySensitivityFilter = sensitivityFilter.value;
    void loadMemory(true);
  });

  statusFilter?.addEventListener('change', () => {
    state.memoryStatusFilter = statusFilter.value;
    void loadMemory(true);
  });

  refreshBtn?.addEventListener('click', () => {
    void loadMemory(true);
  });

  initMemoryDetailModal();
}

async function loadMemory(isRefresh = false): Promise<void> {
  const container = $('memory-container');
  if (!container) return;

  const currentSeq = ++state.memoryRequestId;

  if (isRefresh && state.memoryItems.length === 0) {
    setSafeHTML(
      container,
      '<div class="loading-state" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span> Loading persistent memory records…</div>',
    );
  }

  try {
    const classes = state.memoryClassFilter ? [state.memoryClassFilter as MemoryClass] : undefined;
    const maxSensitivity = state.memorySensitivityFilter
      ? (state.memorySensitivityFilter as MemorySensitivity)
      : undefined;

    const res = await apiClient.searchMemory({
      query: state.memorySearchQuery || undefined,
      classes,
      maxSensitivity,
      limit: 100, // Hard bound: 100 records
    });

    // Sequence check: ignore stale network responses
    if (currentSeq !== state.memoryRequestId) {
      return;
    }

    // Client-side status filter if specified
    let filteredItems = res.items;
    if (state.memoryStatusFilter) {
      filteredItems = res.items.filter((it) => it.record.status === state.memoryStatusFilter);
    }

    state.memoryItems = filteredItems.slice(0, 100);
    state.memoryTotal = res.total;

    renderMemoryFeed(state.memoryItems, res.total);
  } catch (err) {
    if (currentSeq !== state.memoryRequestId) return;
    console.error('[Dashboard] Failed to load memory records:', err);
    setSafeHTML(
      container,
      `
      <div class="error-state" role="alert">
        <p>Failed to load persistent memory records.</p>
        <button class="btn btn--outline btn--sm" type="button" id="memory-retry-btn">Retry</button>
      </div>
    `,
    );
    $('memory-retry-btn')?.addEventListener('click', () => void loadMemory(true));
  }
}

function renderMemoryFeed(items: MemorySearchResultItem[], totalCount: number): void {
  const container = $('memory-container');
  const empty = $('memory-empty');
  if (!container) return;

  if (items.length === 0) {
    if (empty) empty.hidden = false;
    setSafeHTML(
      container,
      empty?.outerHTML || '<div class="empty-state"><p>No memory records found.</p></div>',
    );
    return;
  }

  if (empty) empty.hidden = true;

  const cardsHTML = items.map((item) => generateMemoryCardHTML(item)).join('');
  const truncationNotice =
    totalCount > 100 || items.length >= 100
      ? '<div class="truncation-notice">Displaying maximum bounded memory records (100). Additional records truncated.</div>'
      : '';

  setSafeHTML(container, cardsHTML + truncationNotice);

  // Bind click & keyboard interaction for cards to open inspector
  container.querySelectorAll<HTMLElement>('.memory-card').forEach((card) => {
    const memId = card.dataset['memoryId'];
    if (!memId) return;

    const openHandler = () => {
      const target = state.memoryItems.find((it) => it.record.id === memId);
      if (target) {
        openMemoryDetailModal(target.record);
      }
    };

    card.addEventListener('click', openHandler);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openHandler();
      }
    });
  });
}

function initMemoryDetailModal(): void {
  const modal = $('memory-detail-modal') as HTMLDialogElement | null;
  const closeBtn = $('memory-detail-close');
  if (!modal || !closeBtn) return;

  closeBtn.addEventListener('click', () => modal.close());
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.close();
  });
}

function openMemoryDetailModal(record: MemoryRecord): void {
  const modal = $('memory-detail-modal') as HTMLDialogElement | null;
  const content = $('memory-detail-content');
  if (!modal || !content) return;

  state.selectedMemoryRecord = record;

  const memoryId = sanitizeHTML(record.id);
  const title = record.title ? sanitizeHTML(record.title) : 'Untitled Memory';
  setTextContent('memory-detail-title', title);
  const memoryClass = sanitizeHTML(record.class);
  const statusBadge = getMemoryStatusBadge(record.status);
  const sensitivityPill = getSensitivityPill(record.sensitivity);
  const confidencePercent = Math.round(record.confidence * 100);
  const safeContent = sanitizeHTML(record.content);
  const version = sanitizeHTML(String(record.version));
  const createdDate = sanitizeHTML(new Date(record.createdAt).toLocaleString());
  const updatedDate = sanitizeHTML(new Date(record.updatedAt).toLocaleString());
  const tombstonedDate = record.tombstonedAt
    ? sanitizeHTML(new Date(record.tombstonedAt).toLocaleString())
    : null;

  // Mask provenance & metadata to guarantee zero secrets leakage (063-SEC-09)
  const maskedProvenance = maskSensitiveData(record.provenance);
  const maskedMetadata = maskSensitiveData(record.metadata);

  const tagsHTML = (record.tags || [])
    .map((tag) => `<span class="tag-pill">${sanitizeHTML(tag)}</span>`)
    .join(' ');

  const tombstoneAction =
    record.status === 'ACTIVE'
      ? `
      <div style="margin-top: 1.5rem; text-align: right;">
        <button id="memory-tombstone-btn" class="btn btn--outline btn--sm" style="color: var(--color-error); border-color: var(--color-error);" type="button">
          Tombstone Memory (v${version})
        </button>
      </div>
    `
      : '';

  setSafeHTML(
    content,
    `
    <div class="memory-meta-grid">
      <div class="meta-item">
        <span class="meta-item__label">Memory ID</span>
        <span class="meta-item__value meta-item__value--mono">${memoryId}</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Status</span>
        <span class="meta-item__value">${statusBadge}</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Sensitivity</span>
        <span class="meta-item__value">${sensitivityPill}</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Class</span>
        <span class="meta-item__value">${memoryClass}</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Confidence</span>
        <span class="meta-item__value">${confidencePercent}% (Advisory)</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Version</span>
        <span class="meta-item__value">v${version}</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Created</span>
        <span class="meta-item__value">${createdDate}</span>
      </div>
      <div class="meta-item">
        <span class="meta-item__label">Updated</span>
        <span class="meta-item__value">${updatedDate}</span>
      </div>
      ${
        tombstonedDate
          ? `
        <div class="meta-item">
          <span class="meta-item__label">Tombstoned</span>
          <span class="meta-item__value" style="color: var(--color-error);">${tombstonedDate}</span>
        </div>
      `
          : ''
      }
    </div>

    ${tagsHTML ? `<div style="margin-top: 0.75rem;"><label style="font-size: 0.75rem; color: var(--color-text-secondary); display: block; margin-bottom: 0.25rem;">Tags</label>${tagsHTML}</div>` : ''}

    <div class="memory-content-box">
      <div class="memory-content-box__header">
        <span>Content (Inert Text)</span>
        <span style="font-size: 0.7rem; color: var(--color-text-secondary);">${record.content.length} chars</span>
      </div>
      <div class="memory-content-box__body">${safeContent}</div>
    </div>

    <div class="memory-provenance-box">
      <div class="memory-provenance-box__header">
        <span>Provenance & Auditable Origins (Masked)</span>
      </div>
      <pre class="memory-provenance-box__body">${sanitizeHTML(JSON.stringify(maskedProvenance, null, 2))}</pre>
    </div>

    ${
      maskedMetadata && Object.keys(maskedMetadata as object).length > 0
        ? `
      <div class="memory-provenance-box" style="margin-top: 0.75rem;">
        <div class="memory-provenance-box__header">
          <span>Metadata (Masked)</span>
        </div>
        <pre class="memory-provenance-box__body">${sanitizeHTML(JSON.stringify(maskedMetadata, null, 2))}</pre>
      </div>
    `
        : ''
    }

    ${tombstoneAction}
  `,
  );

  $('memory-tombstone-btn')?.addEventListener('click', async () => {
    const btn = $('memory-tombstone-btn') as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      await apiClient.deleteMemory(record.id, { expectedVersion: record.version });
      modal.close();
      void loadMemory(true);
    } catch (err) {
      console.error('[Dashboard] Failed to tombstone memory record:', err);
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Failed to Tombstone (Retry)';
      }
    }
  });

  modal.showModal();
}

// ============================================================
// Phase 3B: Knowledge Graph Observability
// ============================================================

export interface GraphLayoutNode {
  node: MemoryGraphNode;
  x: number;
  y: number;
}

/**
 * Deterministic graph layout calculation without external dependencies (063-SEC-11).
 * Clamps nodes to bounds: nodes <= 100, edges <= 100.
 */
function calculateGraphLayout(
  nodes: MemoryGraphNode[],
  width = 800,
  height = 500,
): Map<string, GraphLayoutNode> {
  const layout = new Map<string, GraphLayoutNode>();
  const boundedNodes = nodes.slice(0, 100);
  const n = boundedNodes.length;
  if (n === 0) return layout;

  const centerX = width / 2;
  const centerY = height / 2;
  const radiusX = Math.min(centerX, centerY) * 0.78;
  const radiusY = Math.min(centerX, centerY) * 0.72;

  boundedNodes.forEach((node, index) => {
    // Deterministic radial distribution
    const angle = (2 * Math.PI * index) / n - Math.PI / 2;
    const x = Math.round(centerX + radiusX * Math.cos(angle));
    const y = Math.round(centerY + radiusY * Math.sin(angle));
    layout.set(node.id, { node, x, y });
  });

  return layout;
}

function getNodeColor(nodeType: MemoryGraphNodeType | string): string {
  const type = String(nodeType).toUpperCase();
  const colors: Record<string, string> = {
    ENTITY: '#6366f1', // Indigo
    CONCEPT: '#8b5cf6', // Purple
    TASK: '#3b82f6', // Blue
    WORKSPACE: '#06b6d4', // Cyan
    DECISION: '#10b981', // Emerald
    ARTIFACT: '#f59e0b', // Amber
    ERROR_PATTERN: '#ef4444', // Red
  };
  return colors[type] || '#94a3b8';
}

function generateGraphNodeSVG(item: GraphLayoutNode, isSelected = false): string {
  const { node, x, y } = item;
  const color = getNodeColor(node.nodeType);
  const safeId = sanitizeHTML(node.id);
  const safeLabel = sanitizeHTML(node.label || node.id.substring(0, 12));
  const selectedCls = isSelected ? 'graph-node--selected' : '';

  return `
    <g class="graph-node ${selectedCls}" data-node-id="${safeId}" transform="translate(${x}, ${y})" tabindex="0" role="button" aria-label="Node ${safeLabel}, type ${sanitizeHTML(node.nodeType)}">
      <circle cx="0" cy="0" r="18" fill="${color}" stroke="var(--color-bg-primary)" stroke-width="2" />
      <text cx="0" y="28" text-anchor="middle" class="graph-node__label" fill="var(--color-text-secondary)">
        ${safeLabel.length > 14 ? safeLabel.substring(0, 12) + '…' : safeLabel}
      </text>
    </g>
  `;
}

function renderGraphTable(nodes: MemoryGraphNode[], edges: MemoryGraphEdge[]): string {
  const boundedNodes = nodes.slice(0, 100);
  const boundedEdges = edges.slice(0, 100);

  const nodesTableHTML = `
    <div style="margin-bottom: 1.5rem;">
      <h3 style="font-size: 0.9rem; margin-bottom: 0.5rem; color: var(--color-text-secondary);">Nodes (${boundedNodes.length})</h3>
      <div style="overflow-x: auto;">
        <table class="graph-accessible-table" role="table" aria-label="Graph Nodes">
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Type</th>
              <th scope="col">Label</th>
              <th scope="col">Confidence</th>
            </tr>
          </thead>
          <tbody>
            ${boundedNodes
              .map(
                (n) => `
              <tr tabindex="0" class="graph-table-row" data-node-id="${sanitizeHTML(n.id)}">
                <td class="task-id-mono">${sanitizeHTML(n.id.substring(0, 8))}…</td>
                <td><span class="badge--role">${sanitizeHTML(n.nodeType)}</span></td>
                <td>${sanitizeHTML(n.label)}</td>
                <td>${Math.round(n.confidence * 100)}%</td>
              </tr>
            `,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const edgesTableHTML = `
    <div>
      <h3 style="font-size: 0.9rem; margin-bottom: 0.5rem; color: var(--color-text-secondary);">Edges (${boundedEdges.length})</h3>
      <div style="overflow-x: auto;">
        <table class="graph-accessible-table" role="table" aria-label="Graph Edges">
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">Relationship</th>
              <th scope="col">Target</th>
              <th scope="col">Confidence</th>
            </tr>
          </thead>
          <tbody>
            ${boundedEdges
              .map(
                (e) => `
              <tr tabindex="0" class="graph-table-row" data-edge-id="${sanitizeHTML(e.id)}">
                <td class="task-id-mono">${sanitizeHTML(e.sourceNodeId.substring(0, 8))}…</td>
                <td><strong>${sanitizeHTML(e.edgeType)}</strong></td>
                <td class="task-id-mono">${sanitizeHTML(e.targetNodeId.substring(0, 8))}…</td>
                <td>${Math.round(e.confidence * 100)}%</td>
              </tr>
            `,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  return nodesTableHTML + edgesTableHTML;
}

function initGraphView(): void {
  const nodeTypeFilter = $('graph-node-type-filter') as HTMLSelectElement | null;
  const edgeTypeFilter = $('graph-edge-type-filter') as HTMLSelectElement | null;
  const depthFilter = $('graph-depth-filter') as HTMLSelectElement | null;
  const viewToggleBtn = $('graph-view-toggle-btn');
  const refreshBtn = $('graph-refresh-btn');

  nodeTypeFilter?.addEventListener('change', () => {
    state.graphNodeTypeFilter = nodeTypeFilter.value;
    void loadGraph(true);
  });

  edgeTypeFilter?.addEventListener('change', () => {
    state.graphEdgeTypeFilter = edgeTypeFilter.value;
    void loadGraph(true);
  });

  depthFilter?.addEventListener('change', () => {
    const depth = parseInt(depthFilter.value, 10);
    // Hard bound maxDepth <= 4 (063-SEC-11)
    state.graphDepth = Math.min(Math.max(1, isNaN(depth) ? 2 : depth), 4);
    void loadGraph(true);
  });

  viewToggleBtn?.addEventListener('click', () => {
    state.graphViewMode = state.graphViewMode === 'visual' ? 'table' : 'visual';
    const isTable = state.graphViewMode === 'table';
    viewToggleBtn.textContent = isTable ? 'Show Visual Graph' : 'Show Table View';
    viewToggleBtn.setAttribute('aria-pressed', String(isTable));

    const svgCanvas = $('graph-svg-canvas');
    const tableFallback = $('graph-table-fallback');
    if (svgCanvas) svgCanvas.hidden = isTable;
    if (tableFallback) tableFallback.hidden = !isTable;
  });

  refreshBtn?.addEventListener('click', () => {
    void loadGraph(true);
  });
}

async function loadGraph(_isRefresh = false): Promise<void> {
  const container = $('graph-container');
  const edgesGroup = $('graph-edges-group');
  const nodesGroup = $('graph-nodes-group');
  const tableContent = $('graph-table-content');
  if (!container) return;

  const currentSeq = ++state.graphRequestId;

  try {
    const nodeTypes = state.graphNodeTypeFilter
      ? [state.graphNodeTypeFilter as MemoryGraphNodeType]
      : undefined;
    const edgeTypes = state.graphEdgeTypeFilter
      ? [state.graphEdgeTypeFilter as MemoryGraphEdgeType]
      : undefined;

    const res = await apiClient.queryGraph({
      nodeTypes,
      edgeTypes,
      maxDepth: state.graphDepth,
      limit: 100, // Hard bound: 100 nodes/edges
    });

    // Sequence check: ignore stale network responses
    if (currentSeq !== state.graphRequestId) {
      return;
    }

    // Cycle & Bounded Guards (063-SEC-11)
    const visitedNodeIds = new Set<string>();
    const boundedNodes: MemoryGraphNode[] = [];
    for (const n of res.nodes) {
      if (boundedNodes.length >= 100) break;
      if (!visitedNodeIds.has(n.id)) {
        visitedNodeIds.add(n.id);
        boundedNodes.push(n);
      }
    }

    const visitedEdgeIds = new Set<string>();
    const boundedEdges: MemoryGraphEdge[] = [];
    for (const e of res.edges) {
      if (boundedEdges.length >= 100) break;
      if (!visitedEdgeIds.has(e.id)) {
        visitedEdgeIds.add(e.id);
        boundedEdges.push(e);
      }
    }

    state.graphNodes = boundedNodes;
    state.graphEdges = boundedEdges;

    renderGraphVisualization(
      boundedNodes,
      boundedEdges,
      res.totalNodes > 100 || res.totalEdges > 100 || res.nodes.length >= 100,
    );
  } catch (err) {
    if (currentSeq !== state.graphRequestId) return;
    console.error('[Dashboard] Failed to load knowledge graph:', err);
    if (edgesGroup) edgesGroup.innerHTML = '';
    if (nodesGroup) nodesGroup.innerHTML = '';
    if (tableContent) {
      setSafeHTML(
        tableContent,
        `
        <div class="error-state" role="alert">
          <p>Failed to load knowledge graph relationships.</p>
          <button class="btn btn--outline btn--sm" type="button" id="graph-retry-btn">Retry</button>
        </div>
      `,
      );
      $('graph-retry-btn')?.addEventListener('click', () => void loadGraph(true));
    }
  }
}

function renderGraphVisualization(
  nodes: MemoryGraphNode[],
  edges: MemoryGraphEdge[],
  truncated = false,
): void {
  const empty = $('graph-empty');
  const edgesGroup = $('graph-edges-group');
  const nodesGroup = $('graph-nodes-group');
  const tableContent = $('graph-table-content');

  if (nodes.length === 0) {
    if (empty) empty.hidden = false;
    if (edgesGroup) edgesGroup.innerHTML = '';
    if (nodesGroup) nodesGroup.innerHTML = '';
    if (tableContent) {
      setSafeHTML(
        tableContent,
        '<div class="empty-state"><p>No graph relationships discovered.</p></div>',
      );
    }
    return;
  }

  if (empty) empty.hidden = true;

  // Calculate coordinates
  const layout = calculateGraphLayout(nodes, 800, 500);

  // Render SVG Edges with cycle-safe visited mapping
  let edgesHTML = '';
  for (const edge of edges) {
    const source = layout.get(edge.sourceNodeId);
    const target = layout.get(edge.targetNodeId);
    if (source && target) {
      const safeEdgeId = sanitizeHTML(edge.id);
      const safeEdgeType = sanitizeHTML(edge.edgeType);
      const isSelected = state.selectedGraphEdge?.id === edge.id;
      const edgeCls = isSelected ? 'graph-edge--selected' : '';
      edgesHTML += `
        <line
          class="graph-edge ${edgeCls}"
          data-edge-id="${safeEdgeId}"
          x1="${source.x}"
          y1="${source.y}"
          x2="${target.x}"
          y2="${target.y}"
          stroke="var(--color-border-hover)"
          stroke-width="1.8"
          marker-end="url(#graph-arrowhead)"
          tabindex="0"
          role="button"
          aria-label="Edge ${safeEdgeType} from ${sanitizeHTML(edge.sourceNodeId)} to ${sanitizeHTML(edge.targetNodeId)}"
        />
      `;
    }
  }

  if (edgesGroup) setSafeHTML(edgesGroup, edgesHTML);

  // Render SVG Nodes
  let nodesHTML = '';
  for (const item of layout.values()) {
    const isSelected = state.selectedGraphNode?.id === item.node.id;
    nodesHTML += generateGraphNodeSVG(item, isSelected);
  }

  if (nodesGroup) setSafeHTML(nodesGroup, nodesHTML);

  // Accessible Table Fallback
  if (tableContent) {
    const tableHTML = renderGraphTable(nodes, edges);
    const truncationNotice = truncated
      ? '<div class="truncation-notice">Displaying maximum bounded graph items (100 nodes/edges). Graph truncated.</div>'
      : '';
    setSafeHTML(tableContent, tableHTML + truncationNotice);
  }

  // Bind interaction for nodes and edges
  bindGraphInteractions();
}

function bindGraphInteractions(): void {
  const container = $('graph-container');
  if (!container) return;

  // SVG Nodes click & keydown
  container.querySelectorAll<SVGElement>('.graph-node').forEach((el) => {
    const nodeId = el.dataset['nodeId'];
    if (!nodeId) return;

    const selectHandler = () => {
      const node = state.graphNodes.find((n) => n.id === nodeId);
      if (node) {
        state.selectedGraphNode = node;
        state.selectedGraphEdge = null;
        renderGraphInspector(node, null);
        highlightSelectedGraphItem();
      }
    };

    el.addEventListener('click', selectHandler);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectHandler();
      }
    });
  });

  // SVG Edges click
  container.querySelectorAll<SVGElement>('.graph-edge').forEach((el) => {
    const edgeId = el.dataset['edgeId'];
    if (!edgeId) return;

    const selectHandler = () => {
      const edge = state.graphEdges.find((e) => e.id === edgeId);
      if (edge) {
        state.selectedGraphEdge = edge;
        state.selectedGraphNode = null;
        renderGraphInspector(null, edge);
        highlightSelectedGraphItem();
      }
    };

    el.addEventListener('click', selectHandler);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectHandler();
      }
    });
  });

  // Table rows click
  container.querySelectorAll<HTMLElement>('.graph-table-row').forEach((row) => {
    const nodeId = row.dataset['nodeId'];
    const edgeId = row.dataset['edgeId'];

    row.addEventListener('click', () => {
      if (nodeId) {
        const node = state.graphNodes.find((n) => n.id === nodeId);
        if (node) {
          state.selectedGraphNode = node;
          state.selectedGraphEdge = null;
          renderGraphInspector(node, null);
        }
      } else if (edgeId) {
        const edge = state.graphEdges.find((e) => e.id === edgeId);
        if (edge) {
          state.selectedGraphEdge = edge;
          state.selectedGraphNode = null;
          renderGraphInspector(null, edge);
        }
      }
    });
  });
}

function highlightSelectedGraphItem(): void {
  const container = $('graph-container');
  if (!container) return;

  container.querySelectorAll<SVGElement>('.graph-node').forEach((el) => {
    const isSelected = el.dataset['nodeId'] === state.selectedGraphNode?.id;
    el.classList.toggle('graph-node--selected', isSelected);
  });

  container.querySelectorAll<SVGElement>('.graph-edge').forEach((el) => {
    const isSelected = el.dataset['edgeId'] === state.selectedGraphEdge?.id;
    el.classList.toggle('graph-edge--selected', isSelected);
  });
}

function renderGraphInspector(node: MemoryGraphNode | null, edge: MemoryGraphEdge | null): void {
  const inspectorContent = $('graph-inspector-content');
  if (!inspectorContent) return;

  if (node) {
    const safeId = sanitizeHTML(node.id);
    const safeType = sanitizeHTML(node.nodeType);
    const safeLabel = sanitizeHTML(node.label);
    const confidencePercent = Math.round(node.confidence * 100);
    const createdDate = sanitizeHTML(new Date(node.createdAt).toLocaleString());
    const memoryRecordId = node.memoryRecordId ? sanitizeHTML(node.memoryRecordId) : null;

    // Mask properties to prevent credentials leakage (063-SEC-09)
    const maskedProps = maskSensitiveData(node.properties);

    const linkedMemoryHTML = memoryRecordId
      ? `
      <div class="inspector-row">
        <span class="inspector-row__label">Linked Memory</span>
        <button id="inspector-open-memory-btn" class="btn btn--outline btn--sm" type="button" data-memory-id="${memoryRecordId}">
          View Memory ${memoryRecordId.substring(0, 8)}…
        </button>
      </div>
    `
      : '';

    setSafeHTML(
      inspectorContent,
      `
      <div class="inspector-section">
        <h3 class="inspector-section__title">Node Details</h3>
        <div class="inspector-row">
          <span class="inspector-row__label">Node ID</span>
          <span class="inspector-row__value inspector-row__value--mono">${safeId}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Type</span>
          <span class="inspector-row__value"><span class="badge--role">${safeType}</span></span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Label</span>
          <span class="inspector-row__value"><strong>${safeLabel}</strong></span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Confidence</span>
          <span class="inspector-row__value">${confidencePercent}% (Advisory)</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Created</span>
          <span class="inspector-row__value">${createdDate}</span>
        </div>
        ${linkedMemoryHTML}
      </div>

      <div class="inspector-section">
        <h3 class="inspector-section__title">Node Properties (Masked)</h3>
        <pre class="inspector-pre">${sanitizeHTML(JSON.stringify(maskedProps, null, 2))}</pre>
      </div>
    `,
    );

    $('inspector-open-memory-btn')?.addEventListener('click', async () => {
      if (!memoryRecordId) return;
      try {
        const mem = await apiClient.getMemory(memoryRecordId);
        if (mem) {
          openMemoryDetailModal(mem);
        }
      } catch (err) {
        console.error('[Dashboard] Failed to fetch linked memory record:', err);
      }
    });

    return;
  }

  if (edge) {
    const safeId = sanitizeHTML(edge.id);
    const safeType = sanitizeHTML(edge.edgeType);
    const safeSource = sanitizeHTML(edge.sourceNodeId);
    const safeTarget = sanitizeHTML(edge.targetNodeId);
    const confidencePercent = Math.round(edge.confidence * 100);
    const createdDate = sanitizeHTML(new Date(edge.createdAt).toLocaleString());

    // Mask properties and provenance (063-SEC-09)
    const maskedProps = maskSensitiveData(edge.properties);
    const maskedProvenance = maskSensitiveData(edge.provenance);

    setSafeHTML(
      inspectorContent,
      `
      <div class="inspector-section">
        <h3 class="inspector-section__title">Edge Relationship</h3>
        <div class="inspector-row">
          <span class="inspector-row__label">Edge ID</span>
          <span class="inspector-row__value inspector-row__value--mono">${safeId}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Relationship</span>
          <span class="inspector-row__value"><strong>${safeType}</strong></span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Source Node</span>
          <span class="inspector-row__value inspector-row__value--mono">${safeSource}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Target Node</span>
          <span class="inspector-row__value inspector-row__value--mono">${safeTarget}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Weight</span>
          <span class="inspector-row__value">${edge.weight}</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Confidence</span>
          <span class="inspector-row__value">${confidencePercent}% (Advisory)</span>
        </div>
        <div class="inspector-row">
          <span class="inspector-row__label">Created</span>
          <span class="inspector-row__value">${createdDate}</span>
        </div>
      </div>

      <div class="inspector-section">
        <h3 class="inspector-section__title">Properties (Masked)</h3>
        <pre class="inspector-pre">${sanitizeHTML(JSON.stringify(maskedProps, null, 2))}</pre>
      </div>

      ${
        maskedProvenance
          ? `
        <div class="inspector-section">
          <h3 class="inspector-section__title">Provenance (Masked)</h3>
          <pre class="inspector-pre">${sanitizeHTML(JSON.stringify(maskedProvenance, null, 2))}</pre>
        </div>
      `
          : ''
      }
    `,
    );
    return;
  }

  setSafeHTML(
    inspectorContent,
    '<div class="inspector-placeholder"><p>Select a node or edge to inspect attributes and provenance.</p></div>',
  );
}

// ============================================================
// Polling (Auto-Refresh)
// ============================================================

function startPolling(): void {
  if (state.pollingInterval) return;

  // Poll every 15 seconds for live updates
  state.pollingInterval = setInterval(() => {
    void refreshCurrentView();
  }, 15_000);
}

function stopPolling(): void {
  if (state.pollingInterval) {
    clearInterval(state.pollingInterval);
    state.pollingInterval = null;
  }
}

async function refreshCurrentView(): Promise<void> {
  // Only refresh if the tab is visible (save bandwidth)
  if (document.hidden) return;

  try {
    await loadSummary();
    await loadViewData(state.currentView);
  } catch {
    // Silently handle refresh errors to not disrupt the UX
  }
}

// Pause polling when tab is hidden
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else {
      if (streamClient.state === 'DEGRADED_POLLING') {
        startPolling();
      }
    }
  });
}

// ============================================================
// Initialization
// ============================================================

async function init(): Promise<void> {
  initNavigation();
  initThemeToggle();
  initTasksView();
  initActivityView();
  initAgentsView();
  initDelegationsView();
  initMemoryView();
  initGraphView();
  initTaskDetailModal();

  // Initial data load
  await loadSummary();
  await loadRecentActivity();

  // Start real-time telemetry stream (starts in CONNECTING -> CONNECTED_STREAMING)
  // Polling will only start if streaming degrades to DEGRADED_POLLING
  streamClient.start();

  console.log('[NexusOS Dashboard] Initialized');
}

// Boot the application when DOM is ready
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void init());
  } else {
    void init();
  }
}

// Export for testing
export {
  state,
  apiClient,
  switchView,
  loadAgents,
  loadDelegations,
  loadMemory,
  loadGraph,
  renderAgentRoster,
  renderDelegationTree,
  renderDelegationTimeline,
  buildDelegationTimeline,
  generateAgentCardHTML,
  generateDelegationNodeHTML,
  generateDelegationTimelineItemHTML,
  generateMemoryCardHTML,
  generateGraphNodeSVG,
  renderGraphTable,
  calculateGraphLayout,
  maskSensitiveData,
  getNodeColor,
  getSensitivityPill,
  getMemoryStatusBadge,
  getRoleBadge,
  getAgentStatusPill,
  getDelegationStatusBadge,
  formatState,
  sanitizeHTML as _sanitizeHTML,
  streamClient,
  updateConnectionIndicator,
  handleConnectionStateChange,
  startPolling,
  stopPolling,
  enqueueTelemetryEvent,
  flushPendingEvents,
  handleStreamResetReconciliation,
  projectAgentStatusChanged,
  projectDelegationCreated,
  projectDelegationProgress,
  projectDelegationCompleted,
  projectDelegationFailed,
  projectDelegationCancelled,
  projectTaskStatusChanged,
  projectApprovalRequested,
  projectApprovalDecided,
  projectTelemetrySample,
  applyActivityItem,
  eventToActivityItem,
  generateApprovalCardHTML,
  generateActivityItemHTML,
  prependActivityToContainer,
  formatFreshnessTime,
  updateFreshnessIndicators,
  recordRestSnapshotSuccess,
  recordLiveEventSuccess,
  _seenEventIds,
  _terminalApprovalDecisions,
  MAX_TERMINAL_APPROVAL_DECISIONS,
  getTerminalApprovalDecision,
  _pendingStateEvents,
  _pendingHistoryEvents,
  _reconcileBuffer,
  _resetProjectionState,
  openTaskDetail,
  initTaskDetailModal,
  isTaskCancellable,
  findPendingApprovalForTask,
  isApprovalActionable,
  executeApprovalDecision,
  renderApprovals,
  loadApprovals,
  bindApprovalActionButtons,
  updateApprovalBadge,
  approvalExpiryManager,
  isApprovalExpired,
  isValidExpiryTimestamp,
  formatRemainingExpirySeconds,
  getApprovalNow,
  setApprovalClock,
  resetApprovalClock,
  parseApprovalItemResponse,
};
