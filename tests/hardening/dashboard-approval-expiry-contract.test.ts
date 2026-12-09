/**
 * NexusOS — Approval Expiry Contract Hardening Tests
 *
 * Verifies strict alignment between backend approval expiry contract and web dashboard:
 * 1. Contract & parsing (valid, missing, zero, negative, non-integer, string/NaN/Infinity)
 * 2. Expiry boundaries (before, exact expiresAt, immediately after expiresAt, auto-update without reload)
 * 3. Interaction safety (ALLOW/DENY disabled, client blocks submission, deadline passing while confirm open, 410 handling)
 * 4. SSE & lifecycle (delayed SSE cannot resurrect expired, stale refresh cannot resurrect, timer cleanup on unmount, card/modal consistency)
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

class MockElement {
  tagName: string;
  id = '';
  className = '';
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  hidden = false;
  disabled = false;
  isFocused = false;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  _text = '';
  _value = '';
  style: Record<string, string> = {};
  eventListeners: Record<string, ((e: unknown) => void)[]> = {};
  open = false;

  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
  }

  get value(): string {
    return this._value || (this.getAttribute('value') ?? '');
  }

  set value(v: string) {
    this._value = v;
    this.setAttribute('value', v);
  }

  addEventListener(eventName: string, handler: (e: unknown) => void): void {
    if (!this.eventListeners[eventName]) {
      this.eventListeners[eventName] = [];
    }
    this.eventListeners[eventName].push(handler);
  }

  removeEventListener(): void {}

  click(): void {
    if (this.disabled) return;
    if (this.eventListeners['click']) {
      for (const fn of this.eventListeners['click']) {
        fn({
          type: 'click',
          target: this,
          preventDefault: () => {},
          stopPropagation: () => {},
        });
      }
    }
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
    if (this.eventListeners['close']) {
      for (const fn of this.eventListeners['close']) {
        fn({ type: 'close' });
      }
    }
  }

  get classList() {
    return {
      add: (...classes: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of classes) if (c) set.add(c);
        this.className = Array.from(set).join(' ');
      },
      remove: (...classes: string[]) => {
        const toRemove = new Set(classes);
        this.className = this.className
          .split(/\s+/)
          .filter((c) => c && !toRemove.has(c))
          .join(' ');
      },
      toggle: (cls: string, force?: boolean) => {
        const has = this.classList.contains(cls);
        const shouldAdd = force !== undefined ? force : !has;
        if (shouldAdd) this.classList.add(cls);
        else this.classList.remove(cls);
        return shouldAdd;
      },
      contains: (cls: string) => this.className.split(/\s+/).includes(cls),
    };
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    if (name === 'disabled') return this.disabled ? '' : null;
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      return this.dataset[key] ?? this.attributes.get(name) ?? null;
    }
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, val: string): void {
    if (name === 'id') this.id = val;
    else if (name === 'class') this.className = val;
    else if (name === 'disabled') this.disabled = true;
    else if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      this.dataset[key] = val;
    }
    this.attributes.set(name, val);
  }

  removeAttribute(name: string): void {
    if (name === 'disabled') this.disabled = false;
    this.attributes.delete(name);
  }

  focus(): void {
    this.isFocused = true;
  }

  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join(' ');
  }

  set textContent(val: string) {
    this._text = val;
    this.children = [];
  }

  get innerHTML(): string {
    return this.textContent;
  }

  set innerHTML(html: string) {
    this._text = '';
    this.children = parseHtmlToMockNodes(html, this);
  }

  get outerHTML(): string {
    return `<${this.tagName.toLowerCase()} id="${this.id}">${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }

  set outerHTML(html: string) {
    if (!this.parentElement) return;
    const nodes = parseHtmlToMockNodes(html, this.parentElement);
    const idx = this.parentElement.children.indexOf(this);
    if (idx !== -1) {
      for (const n of nodes) {
        n.parentElement = this.parentElement;
      }
      this.parentElement.children.splice(idx, 1, ...nodes);
    }
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    }
  }

  insertAdjacentHTML(position: string, html: string): void {
    const nodes = parseHtmlToMockNodes(html, null);
    if (position === 'afterbegin') {
      for (let i = nodes.length - 1; i >= 0; i--) {
        nodes[i].parentElement = this;
        this.children.unshift(nodes[i]);
      }
    } else if (position === 'beforeend') {
      for (const n of nodes) {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const traverse = (el: MockElement) => {
      for (const child of el.children) {
        if (matchesSelector(child, selector)) results.push(child);
        traverse(child);
      }
    };
    traverse(this);
    return results;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSelector(el: MockElement, selector: string): boolean {
  const parts = selector.trim().split(/\s+/);
  if (parts.length > 1) {
    const targetSel = parts[parts.length - 1];
    if (!matchesSingleSelector(el, targetSel)) return false;
    let curr: MockElement | null = el.parentElement;
    let partIdx = parts.length - 2;
    while (curr && partIdx >= 0) {
      if (matchesSingleSelector(curr, parts[partIdx])) partIdx--;
      curr = curr.parentElement;
    }
    return partIdx < 0;
  }
  return matchesSingleSelector(el, selector);
}

function matchesSingleSelector(el: MockElement, sel: string): boolean {
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) {
    const dotParts = sel.slice(1).split('[');
    const cls = dotParts[0];
    if (!el.classList.contains(cls)) return false;
    for (let i = 1; i < dotParts.length; i++) {
      const attrMatch = dotParts[i].match(/^([^\]]+)="([^"]+)"\]$/);
      if (attrMatch && el.getAttribute(attrMatch[1]) !== attrMatch[2]) return false;
    }
    return true;
  }
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

function parseHtmlToMockNodes(html: string, parent: MockElement | null): MockElement[] {
  const root = new MockElement('root');
  const stack: MockElement[] = [root];
  const tokenRegex = /(<\/?[a-zA-Z0-9-]+(?:\s+[^>]*)?>)|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(html)) !== null) {
    const tagToken = match[1];
    const textToken = match[2];

    if (textToken) {
      const trimmed = textToken.trim();
      if (trimmed) {
        stack[stack.length - 1]._text += (stack[stack.length - 1]._text ? ' ' : '') + trimmed;
      }
      continue;
    }

    if (tagToken) {
      if (tagToken.startsWith('</')) {
        if (stack.length > 1) stack.pop();
      } else {
        const isSelfClosing =
          tagToken.endsWith('/>') || /^<(input|br|hr|img|meta|link)\b/i.test(tagToken);
        const tagMatch = tagToken.match(/^<([a-zA-Z0-9-]+)/);
        const tagName = tagMatch ? tagMatch[1] : 'div';
        const el = new MockElement(tagName);

        const attrRegex = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
        const attrPart = tagToken.slice(tagName.length + 1, isSelfClosing ? -2 : -1);
        let attrMatch: RegExpExecArray | null;
        while ((attrMatch = attrRegex.exec(attrPart)) !== null) {
          const attrName = attrMatch[1];
          const attrVal = attrMatch[2] ?? '';
          if (attrName === 'style' && attrVal.includes('display: none')) {
            el.style.display = 'none';
          }
          el.setAttribute(attrName, attrVal);
        }

        const currentParent = stack[stack.length - 1];
        el.parentElement = currentParent === root ? parent : currentParent;
        currentParent.children.push(el);
        if (!isSelfClosing) stack.push(el);
      }
    }
  }
  return root.children;
}

class MockDocument {
  body = new MockElement('body');
  hidden = false;
  readyState = 'complete';
  eventListeners: Record<string, ((e: unknown) => void)[]> = {};

  getElementById(id: string): MockElement | null {
    const find = (el: MockElement): MockElement | null => {
      if (el.id === id) return el;
      for (const child of el.children) {
        const res = find(child);
        if (res) return res;
      }
      return null;
    };
    return find(this.body);
  }

  querySelector(selector: string): MockElement | null {
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector: string): MockElement[] {
    return this.body.querySelectorAll(selector);
  }

  addEventListener(eventName: string, handler: (e: unknown) => void): void {
    if (!this.eventListeners[eventName]) this.eventListeners[eventName] = [];
    this.eventListeners[eventName].push(handler);
  }
}

const mockDoc = new MockDocument();
(globalThis as Record<string, unknown>).document = mockDoc;
(globalThis as Record<string, unknown>).window = {
  location: { origin: 'http://localhost:3000' },
  addEventListener: () => {},
};

function setupDashboardDOM(): void {
  mockDoc.body = new MockElement('body');
  mockDoc.body.innerHTML = `
    <div id="approval-badge" hidden>0</div>
    <div id="pending-approval-count">0</div>
    <div id="approval-list-empty">No pending approvals.</div>
    <div id="approval-list-container"></div>
    <dialog id="task-detail-modal">
      <h2 id="task-detail-title">Task Detail</h2>
      <button id="task-detail-close" type="button">Close</button>
      <div id="task-detail-content"></div>
    </dialog>
  `;
}

import {
  state,
  apiClient,
  openTaskDetail,
  initTaskDetailModal,
  isApprovalActionable,
  isApprovalExpired,
  isValidExpiryTimestamp,
  parseApprovalItemResponse,
  findPendingApprovalForTask,
  renderApprovals,
  loadApprovals,
  projectApprovalRequested,
  projectApprovalDecided,
  handleStreamResetReconciliation,
  _terminalApprovalDecisions,
  MAX_TERMINAL_APPROVAL_DECISIONS,
  getTerminalApprovalDecision,
  approvalExpiryManager,
  setApprovalClock,
  resetApprovalClock,
  _resetProjectionState,
  type ApprovalViewModel,
} from '../../apps/web-dashboard/src/main.js';
import {
  DashboardAPIError,
  type TaskItemResponse,
  type ApprovalDecisionRequest,
} from '../../apps/web-dashboard/src/api/client.js';

function createSampleApproval(overrides?: Partial<ApprovalViewModel>): ApprovalViewModel {
  return {
    promptId: '11111111-1111-4111-8111-111111111111',
    taskId: 'task-exp-1',
    title: 'Sensitive Action',
    description: 'Requires operator approval',
    riskTier: 'HIGH',
    actionIdentifier: 'action:fs:delete',
    capabilityId: 'fs.delete',
    runtimeCategory: 'filesystem',
    targetAgentId: 'agent-1',
    submittedBy: 'operator-1',
    nonce: 'nonce-123',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_060_000,
    state: 'PENDING',
    ...overrides,
  };
}

function createSampleTask(overrides?: Partial<TaskItemResponse>): TaskItemResponse {
  return {
    taskId: 'task-exp-1',
    tenantId: 'tenant-1',
    title: 'Sensitive Action',
    submittedBy: 'operator-1',
    targetAgentId: 'agent-1',
    capabilityId: 'fs.delete',
    runtimeCategory: 'filesystem',
    state: 'AWAITING_APPROVAL',
    createdAt: new Date(1_700_000_000_000).toISOString(),
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    ...overrides,
  };
}

describe('Approval Expiry Contract Hardening', () => {
  let originalGetTask: typeof apiClient.getTask;
  let originalGetApprovals: typeof apiClient.getApprovals;
  let originalSubmitDecision: typeof apiClient.submitApprovalDecision;

  beforeEach(() => {
    setupDashboardDOM();
    initTaskDetailModal();
    _resetProjectionState();
    state.openTaskId = undefined;
    state.approvals = [];
    setApprovalClock(() => 1_700_000_030_000);
    originalGetTask = apiClient.getTask;
    originalGetApprovals = apiClient.getApprovals;
    originalSubmitDecision = apiClient.submitApprovalDecision;
  });

  afterEach(() => {
    apiClient.getTask = originalGetTask;
    apiClient.getApprovals = originalGetApprovals;
    apiClient.submitApprovalDecision = originalSubmitDecision;
    _resetProjectionState();
    resetApprovalClock();
    state.openTaskId = undefined;
    state.approvals = [];
  });

  // ------------------------------------------------------------
  // 1. Contract & Parsing
  // ------------------------------------------------------------
  describe('Contract and parsing', () => {
    it('accepts valid future integer epoch ms expiresAt', () => {
      const validPayload = {
        promptId: '11111111-1111-4111-8111-111111111111',
        title: 'Valid Prompt',
        state: 'PENDING',
        expiresAt: 1_700_000_060_000,
      };
      assert.equal(isValidExpiryTimestamp(validPayload.expiresAt), true);
      const parsed = parseApprovalItemResponse(validPayload);
      assert.equal(parsed.expiresAt, 1_700_000_060_000);
    });

    it('rejects missing, zero, negative, non-integer, string, and NaN/Infinity expiry values', () => {
      const invalidValues: unknown[] = [
        undefined,
        null,
        0,
        -1,
        -1_700_000_000_000,
        1_700_000_000_000.5,
        '1700000060000',
        '2026-01-01T00:00:00Z',
        Number.NaN,
        Number.POSITIVE_INFINITY,
        {},
      ];

      for (const badExpiry of invalidValues) {
        assert.equal(isValidExpiryTimestamp(badExpiry), false);
        assert.throws(
          () =>
            parseApprovalItemResponse({
              promptId: '11111111-1111-4111-8111-111111111111',
              title: 'Invalid Prompt',
              state: 'PENDING',
              expiresAt: badExpiry,
            }),
          /expiresAt contract violation/,
        );

        // Invalid expiry must NEVER produce an actionable or non-expiring approval
        const synthetic = {
          state: 'PENDING',
          expiresAt: badExpiry,
        } as unknown as ApprovalViewModel;
        assert.equal(isApprovalActionable(synthetic), false);
        assert.equal(isApprovalExpired(synthetic), true);
      }
    });

    it('loadApprovals rejects malformed API records and never falls back to unexpiring tasks', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        ({
          ok: true,
          json: async () => ({
            items: [
              {
                promptId: '11111111-1111-4111-8111-111111111111',
                title: 'Valid Prompt',
                state: 'PENDING',
                expiresAt: 1_700_000_060_000,
              },
              {
                promptId: '22222222-2222-4222-8222-222222222222',
                title: 'Missing Expiry Prompt',
                state: 'PENDING',
              },
              {
                promptId: '33333333-3333-4333-8333-333333333333',
                title: 'Zero Expiry Prompt',
                state: 'PENDING',
                expiresAt: 0,
              },
            ],
            total: 3,
          }),
        }) as unknown as Response) as typeof fetch;

      try {
        await loadApprovals();
        assert.equal(state.approvals.length, 1);
        assert.equal(state.approvals[0].promptId, '11111111-1111-4111-8111-111111111111');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  // ------------------------------------------------------------
  // 2. Expiry Boundaries
  // ------------------------------------------------------------
  describe('Expiry boundaries', () => {
    it('remains valid before and at exact expiresAt, and expires immediately after expiresAt', () => {
      const deadline = 1_700_000_060_000;
      const item = createSampleApproval({ expiresAt: deadline });

      // Before expiry
      setApprovalClock(() => deadline - 1);
      assert.equal(isApprovalActionable(item), true);
      assert.equal(isApprovalExpired(item), false);

      // Exact boundary: valid while now <= expiresAt
      setApprovalClock(() => deadline);
      assert.equal(isApprovalActionable(item), true);
      assert.equal(isApprovalExpired(item), false);

      // Immediately after: expired when now > expiresAt
      setApprovalClock(() => deadline + 1);
      assert.equal(isApprovalActionable(item), false);
      assert.equal(isApprovalExpired(item), true);
    });

    it('updates expiry state automatically in DOM without page reload when deadline passes', async () => {
      const deadline = 1_700_000_060_000;
      let currentNow = deadline - 2000;
      setApprovalClock(() => currentNow);

      const item = createSampleApproval({ expiresAt: deadline });
      state.approvals = [item];
      apiClient.getTask = async () => createSampleTask();

      renderApprovals();
      await openTaskDetail('task-exp-1');

      const card = mockDoc.querySelector(`.approval-card[data-prompt-id="${item.promptId}"]`);
      assert.ok(card);
      const cardApproveBtn = card.querySelector('.approval-action-btn[data-action="ALLOW"]');
      const modalApproveBtn = mockDoc.getElementById('task-approve-btn');
      const modalCountdown = mockDoc.getElementById('task-approval-countdown');

      assert.equal(cardApproveBtn?.disabled, false);
      assert.equal(modalApproveBtn?.disabled, false);
      assert.match(modalCountdown?.textContent ?? '', /Expires in 2s/);

      // Advance clock past deadline and trigger shared manager tick (no page reload)
      currentNow = deadline + 1;
      approvalExpiryManager.tick();

      assert.equal(item.state, 'EXPIRED');
      assert.equal(cardApproveBtn?.disabled, true);
      assert.equal(card.querySelector('.approval-action-btn[data-action="DENY"]')?.disabled, true);
      assert.match(card.querySelector('.status-badge')?.textContent ?? '', /Expired \/ Stale/);

      assert.equal(modalApproveBtn?.disabled, true);
      assert.equal(mockDoc.getElementById('task-reject-btn')?.disabled, true);
      assert.match(modalCountdown?.textContent ?? '', /Expired \/ Stale/);
      assert.equal(approvalExpiryManager.isRunning(), false);
    });
  });

  // ------------------------------------------------------------
  // 3. Interaction Safety
  // ------------------------------------------------------------
  describe('Interaction safety', () => {
    it('blocks submission if deadline passes while confirmation dialog is open', async () => {
      let apiCalls = 0;
      apiClient.submitApprovalDecision = async () => {
        apiCalls++;
        throw new Error('Should not be invoked after expiry');
      };

      const deadline = 1_700_000_060_000;
      let currentNow = deadline - 5000;
      setApprovalClock(() => currentNow);

      const item = createSampleApproval({ expiresAt: deadline });
      state.approvals = [item];
      apiClient.getTask = async () => createSampleTask();

      await openTaskDetail('task-exp-1');

      // Open confirmation dialog while valid
      const approveBtn = mockDoc.getElementById('task-approve-btn');
      assert.ok(approveBtn);
      approveBtn.click();

      const confirmBtn = mockDoc.getElementById('modal-confirm-approval-btn');
      assert.ok(confirmBtn);
      assert.equal(confirmBtn.disabled, false);

      // Clock crosses deadline BEFORE operator clicks Confirm
      currentNow = deadline + 1;
      confirmBtn.click();

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(apiCalls, 0, 'Client must block submission after deadline');
      assert.equal(item.state, 'EXPIRED');
      assert.equal(confirmBtn.disabled, true);
      assert.match(
        mockDoc.getElementById('modal-approval-error-message')?.textContent ?? '',
        /expired/,
      );
    });

    it('handles server-side 410 PROMPT_EXPIRED rejection by disabling controls in both modal and card', async () => {
      apiClient.submitApprovalDecision = async (_id: string, _req: ApprovalDecisionRequest) => {
        throw new DashboardAPIError(
          410,
          { code: 'PROMPT_EXPIRED', message: 'Prompt expired on server' },
          '/v1/approvals/decision',
        );
      };

      const item = createSampleApproval({ expiresAt: 1_700_000_060_000 });
      state.approvals = [item];
      apiClient.getTask = async () => createSampleTask();

      renderApprovals();
      await openTaskDetail('task-exp-1');

      mockDoc.getElementById('task-approve-btn')?.click();
      mockDoc.getElementById('modal-confirm-approval-btn')?.click();

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(item.state, 'EXPIRED');
      assert.equal(mockDoc.getElementById('task-approve-btn')?.disabled, true);
      assert.equal(mockDoc.getElementById('task-reject-btn')?.disabled, true);
      const card = mockDoc.querySelector(`.approval-card[data-prompt-id="${item.promptId}"]`);
      assert.equal(
        card?.querySelector('.approval-action-btn[data-action="ALLOW"]')?.disabled,
        true,
      );
    });
  });

  // ------------------------------------------------------------
  // 4. SSE and Lifecycle
  // ------------------------------------------------------------
  describe('SSE and lifecycle', () => {
    it('delayed pending SSE event cannot resurrect an expired approval', () => {
      const deadline = 1_700_000_050_000;
      setApprovalClock(() => 1_700_000_060_000); // already past deadline

      const item = createSampleApproval({
        promptId: '44444444-4444-4444-8444-444444444444',
        expiresAt: deadline,
        state: 'EXPIRED',
      });
      state.approvals = [item];

      // Delayed SSE arrives with future-looking or same payload
      projectApprovalRequested(
        {
          promptId: '44444444-4444-4444-8444-444444444444',
          requestId: 'req-1',
          taskId: 'task-exp-1',
          tenantId: 'tenant-1',
          title: 'Sensitive Action',
          riskTier: 'HIGH',
          actionIdentifier: 'action:fs:delete',
          expiresAt: deadline,
        },
        new Date(1_700_000_040_000).toISOString(),
      );

      assert.equal(state.approvals.length, 1);
      assert.equal(state.approvals[0].state, 'EXPIRED');
      assert.equal(isApprovalActionable(state.approvals[0]), false);
    });

    it('stale refresh data cannot restore an expired approval to actionable state', async () => {
      const deadline = 1_700_000_060_000;
      setApprovalClock(() => 1_700_000_030_000);

      const expiredLocally = createSampleApproval({
        promptId: '55555555-5555-4555-8555-555555555555',
        expiresAt: deadline,
        state: 'EXPIRED',
      });
      state.approvals = [expiredLocally];

      apiClient.getApprovals = async () => ({
        items: [
          {
            promptId: '55555555-5555-4555-8555-555555555555',
            requestId: 'req-1',
            taskId: 'task-exp-1',
            leaseId: 'lease-1',
            tenantId: 'tenant-1',
            title: 'Sensitive Action',
            description: 'desc',
            riskTier: 'HIGH',
            actionIdentifier: 'action:fs:delete',
            nonce: 'nonce-1',
            state: 'PENDING',
            createdAt: 1_700_000_000_000,
            expiresAt: deadline,
            isLockScreenPrivate: false,
          },
        ],
        total: 1,
      });

      await loadApprovals();
      assert.equal(state.approvals[0].state, 'EXPIRED');
      assert.equal(isApprovalActionable(state.approvals[0]), false);
    });

    it('cleans up timers when no actionable approvals exist or on reset/unmount', () => {
      const item = createSampleApproval({ expiresAt: 1_700_000_060_000 });
      state.approvals = [item];
      renderApprovals();
      assert.equal(approvalExpiryManager.isRunning(), true);

      // Reset / unmount stops timer
      _resetProjectionState();
      assert.equal(approvalExpiryManager.isRunning(), false);

      // Rendering only non-actionable approvals does not start timer
      state.approvals = [createSampleApproval({ state: 'APPROVED' })];
      renderApprovals();
      assert.equal(approvalExpiryManager.isRunning(), false);
    });

    it('findPendingApprovalForTask excludes expired prompts consistently with card view', () => {
      setApprovalClock(() => 1_700_000_060_001);
      const expired = createSampleApproval({ expiresAt: 1_700_000_060_000 });
      state.approvals = [expired];

      assert.equal(findPendingApprovalForTask('task-exp-1'), undefined);
      renderApprovals();
      const card = mockDoc.querySelector(`.approval-card[data-prompt-id="${expired.promptId}"]`);
      assert.equal(
        card?.querySelector('.approval-action-btn[data-action="ALLOW"]')?.disabled,
        true,
      );
    });
  });

  // ------------------------------------------------------------
  // 5. Out-of-order terminal decision resurrection protection
  // ------------------------------------------------------------
  describe('Out-of-order terminal decision resurrection protection', () => {
    for (const scenario of [
      { decision: 'ALLOW' as const, state: 'APPROVED' as const },
      { decision: 'DENY' as const, state: 'DENIED' as const },
    ]) {
      it(`1. (${scenario.state}) approval.decided arriving first prevents delayed approval.requested from inserting PENDING`, () => {
        const promptId = `aaaa1111-1111-4111-8111-${scenario.state === 'APPROVED' ? '000000000001' : '000000000002'}`;
        const futureExpiry = 1_700_000_090_000;

        // Decision arrives BEFORE request is known locally
        projectApprovalDecided({
          promptId,
          taskId: 'task-race-1',
          decision: scenario.decision,
          state: scenario.state,
          receiptHash: `hash-${scenario.state}`,
          decidedBy: 'ops-lead',
        });

        assert.equal(state.approvals.length, 0);
        assert.equal(getTerminalApprovalDecision(promptId)?.state, scenario.state);

        // Delayed approval.requested arrives in a later flush
        projectApprovalRequested(
          {
            promptId,
            requestId: 'req-race-1',
            taskId: 'task-race-1',
            tenantId: 'tenant-1',
            title: 'Delayed Prompt',
            riskTier: 'HIGH',
            actionIdentifier: 'action:fs:write',
            expiresAt: futureExpiry,
          },
          new Date(1_700_000_020_000).toISOString(),
        );

        assert.equal(state.approvals.length, 0);
        assert.equal(findPendingApprovalForTask('task-race-1'), undefined);
        assert.equal(mockDoc.querySelector(`.approval-card[data-prompt-id="${promptId}"]`), null);
      });

      it(`2. (${scenario.state}) decision-first ordering followed by stale getApprovals() never becomes actionable`, async () => {
        const promptId = `bbbb1111-1111-4111-8111-${scenario.state === 'APPROVED' ? '000000000001' : '000000000002'}`;
        const futureExpiry = 1_700_000_090_000;

        projectApprovalDecided({
          promptId,
          taskId: 'task-race-2',
          decision: scenario.decision,
          state: scenario.state,
          receiptHash: `hash-${scenario.state}`,
        });

        apiClient.getApprovals = async () => ({
          items: [
            {
              promptId,
              requestId: 'req-race-2',
              taskId: 'task-race-2',
              leaseId: 'lease-2',
              tenantId: 'tenant-1',
              title: 'Stale REST Prompt',
              description: 'stale snapshot still says PENDING',
              riskTier: 'HIGH',
              actionIdentifier: 'action:fs:write',
              nonce: 'nonce-2',
              state: 'PENDING',
              createdAt: 1_700_000_000_000,
              expiresAt: futureExpiry,
              isLockScreenPrivate: false,
            },
          ],
          total: 1,
        });

        await loadApprovals();
        assert.equal(state.approvals.length, 1);
        assert.equal(state.approvals[0].state, scenario.state);
        assert.equal(isApprovalActionable(state.approvals[0]), false);
        assert.equal(findPendingApprovalForTask('task-race-2'), undefined);
      });

      it(`3. (${scenario.state}) decision-first ordering followed by task-detail approval hydration never exposes Approve/Reject`, async () => {
        const promptId = `cccc1111-1111-4111-8111-${scenario.state === 'APPROVED' ? '000000000001' : '000000000002'}`;
        const futureExpiry = 1_700_000_090_000;

        projectApprovalDecided({
          promptId,
          taskId: 'task-race-3',
          decision: scenario.decision,
          state: scenario.state,
          receiptHash: `hash-${scenario.state}`,
        });

        apiClient.getTask = async () =>
          createSampleTask({ taskId: 'task-race-3', state: 'AWAITING_APPROVAL' });
        apiClient.getApprovals = async () => ({
          items: [
            {
              promptId,
              requestId: 'req-race-3',
              taskId: 'task-race-3',
              leaseId: 'lease-3',
              tenantId: 'tenant-1',
              title: 'Stale Modal Hydration Prompt',
              description: 'stale snapshot still says PENDING',
              riskTier: 'HIGH',
              actionIdentifier: 'action:fs:write',
              nonce: 'nonce-3',
              state: 'PENDING',
              createdAt: 1_700_000_000_000,
              expiresAt: futureExpiry,
              isLockScreenPrivate: false,
            },
          ],
          total: 1,
        });

        await openTaskDetail('task-race-3');
        assert.equal(mockDoc.getElementById('task-approve-btn'), null);
        assert.equal(mockDoc.getElementById('task-reject-btn'), null);
        assert.equal(findPendingApprovalForTask('task-race-3'), undefined);
      });
    }

    it('4. normal request-first, decision-second ordering continues to update existing approval correctly', () => {
      const promptId = 'dddd1111-1111-4111-8111-000000000001';
      projectApprovalRequested(
        {
          promptId,
          requestId: 'req-normal',
          taskId: 'task-normal',
          tenantId: 'tenant-1',
          title: 'Normal Prompt',
          riskTier: 'HIGH',
          actionIdentifier: 'action:fs:read',
          expiresAt: 1_700_000_090_000,
        },
        new Date(1_700_000_020_000).toISOString(),
      );

      assert.equal(state.approvals.length, 1);
      assert.equal(isApprovalActionable(state.approvals[0]), true);

      projectApprovalDecided({
        promptId,
        taskId: 'task-normal',
        decision: 'DENY',
        state: 'DENIED',
        receiptHash: 'hash-normal-deny',
      });

      assert.equal(state.approvals[0].state, 'DENIED');
      assert.equal(state.approvals[0].receiptHash, 'hash-normal-deny');
      assert.equal(isApprovalActionable(state.approvals[0]), false);
    });

    it('5. replayed or duplicated decision events remain idempotent and preserve first decision', () => {
      const promptId = 'eeee1111-1111-4111-8111-000000000001';
      const badge = mockDoc.getElementById('approval-badge')!;
      badge.hidden = false;
      badge.textContent = '1';

      projectApprovalRequested(
        {
          promptId,
          requestId: 'req-dup',
          taskId: 'task-dup',
          tenantId: 'tenant-1',
          title: 'Dup Prompt',
          riskTier: 'HIGH',
          actionIdentifier: 'action:fs:read',
          expiresAt: 1_700_000_090_000,
        },
        new Date(1_700_000_020_000).toISOString(),
      );
      assert.equal(badge.textContent, '2');

      projectApprovalDecided({
        promptId,
        taskId: 'task-dup',
        decision: 'ALLOW',
        state: 'APPROVED',
        receiptHash: 'hash-first',
      });
      assert.equal(badge.textContent, '1');

      // Duplicate / conflicting replay must be idempotent
      projectApprovalDecided({
        promptId,
        taskId: 'task-dup',
        decision: 'DENY',
        state: 'DENIED',
        receiptHash: 'hash-second',
      });
      assert.equal(badge.textContent, '1');
      assert.equal(getTerminalApprovalDecision(promptId)?.state, 'APPROVED');
    });

    it('6. stream reset / reconciliation does not discard terminal-state protection', async () => {
      const promptId = 'ffff1111-1111-4111-8111-000000000001';
      state.currentView = 'approvals';

      projectApprovalDecided({
        promptId,
        taskId: 'task-reset',
        decision: 'DENY',
        state: 'DENIED',
        receiptHash: 'hash-reset-deny',
      });

      const originalGetSummary = apiClient.getDashboardSummary;
      apiClient.getDashboardSummary = async () => ({
        tenantId: 'tenant-1',
        activeTaskCount: 0,
        pendingApprovalCount: 0,
        completedTaskCount: 0,
        failedTaskCount: 1,
        connectedDeviceCount: 1,
        healthStatus: 'HEALTHY',
        updatedAt: new Date().toISOString(),
      });
      apiClient.getApprovals = async () => ({
        items: [
          {
            promptId,
            requestId: 'req-reset',
            taskId: 'task-reset',
            leaseId: 'lease-reset',
            tenantId: 'tenant-1',
            title: 'Stale After Reset',
            description: 'desc',
            riskTier: 'HIGH',
            actionIdentifier: 'action:fs:write',
            nonce: 'nonce-reset',
            state: 'PENDING',
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_090_000,
            isLockScreenPrivate: false,
          },
        ],
        total: 1,
      });

      try {
        await handleStreamResetReconciliation({
          reason: 'SERVER_EPOCH_CHANGED',
          currentEpoch: 'epoch-2',
          currentSequence: 1,
          message: 'Stream reset',
        });

        assert.equal(getTerminalApprovalDecision(promptId)?.state, 'DENIED');
        assert.equal(state.approvals.length, 1);
        assert.equal(state.approvals[0].state, 'DENIED');
        assert.equal(isApprovalActionable(state.approvals[0]), false);
      } finally {
        apiClient.getDashboardSummary = originalGetSummary;
      }
    });

    it('7. terminal-state ledger remains bounded and does not affect unrelated prompts', () => {
      const totalInserted = MAX_TERMINAL_APPROVAL_DECISIONS + 25;
      for (let i = 0; i < totalInserted; i++) {
        projectApprovalDecided({
          promptId: `prompt-bound-${i}`,
          taskId: `task-bound-${i}`,
          decision: i % 2 === 0 ? 'ALLOW' : 'DENY',
          state: i % 2 === 0 ? 'APPROVED' : 'DENIED',
          receiptHash: `hash-${i}`,
        });
      }

      assert.equal(_terminalApprovalDecisions.size, MAX_TERMINAL_APPROVAL_DECISIONS);
      // Oldest 25 entries evicted
      assert.equal(getTerminalApprovalDecision('prompt-bound-0'), undefined);
      assert.equal(getTerminalApprovalDecision('prompt-bound-24'), undefined);
      // Most recent entries retained
      assert.equal(
        getTerminalApprovalDecision(`prompt-bound-${totalInserted - 1}`)?.state,
        (totalInserted - 1) % 2 === 0 ? 'APPROVED' : 'DENIED',
      );

      // Unrelated legitimate prompt remains actionable
      const freshPromptId = '99999999-9999-4999-8999-999999999999';
      projectApprovalRequested(
        {
          promptId: freshPromptId,
          requestId: 'req-fresh',
          taskId: 'task-fresh',
          tenantId: 'tenant-1',
          title: 'Fresh Unrelated Prompt',
          riskTier: 'MEDIUM',
          actionIdentifier: 'action:fs:read',
          expiresAt: 1_700_000_090_000,
        },
        new Date(1_700_000_020_000).toISOString(),
      );
      assert.equal(state.approvals.length, 1);
      assert.equal(state.approvals[0].promptId, freshPromptId);
      assert.equal(isApprovalActionable(state.approvals[0]), true);
    });
  });

  // ------------------------------------------------------------
  // 6. Conflicting replay & canonical first terminal projection
  // ------------------------------------------------------------
  describe('Conflicting replay & canonical first terminal projection', () => {
    it('first APPROVED event followed by conflicting DENIED event keeps ledger, state.approvals, receiptHash, card badge, and modal projection APPROVED', async () => {
      const promptId = '12121212-1212-4121-8121-000000000001';
      const taskId = 'task-conflict-allow';
      const badge = mockDoc.getElementById('approval-badge')!;
      badge.hidden = false;
      badge.textContent = '1';

      projectApprovalRequested(
        {
          promptId,
          requestId: 'req-conflict-1',
          taskId,
          tenantId: 'tenant-1',
          title: 'Conflict Test 1',
          riskTier: 'HIGH',
          actionIdentifier: 'action:deploy',
          expiresAt: 1_700_000_090_000,
        },
        new Date(1_700_000_020_000).toISOString(),
      );
      assert.equal(badge.textContent, '2');

      apiClient.getTask = async () => createSampleTask({ taskId, state: 'AWAITING_APPROVAL' });
      await openTaskDetail(taskId);

      // 1. First terminal decision: APPROVED
      projectApprovalDecided({
        promptId,
        taskId,
        decision: 'ALLOW',
        state: 'APPROVED',
        receiptHash: 'receipt-first-allow',
        decidedBy: 'admin-1',
      });
      assert.equal(badge.textContent, '1');

      // 2. Conflicting replay: DENIED
      projectApprovalDecided({
        promptId,
        taskId,
        decision: 'DENY',
        state: 'DENIED',
        receiptHash: 'receipt-conflicting-deny',
        decidedBy: 'admin-2',
      });

      // Verify all projections remain APPROVED and badge did not decrement twice
      assert.equal(badge.textContent, '1');
      assert.equal(getTerminalApprovalDecision(promptId)?.state, 'APPROVED');
      assert.equal(getTerminalApprovalDecision(promptId)?.receiptHash, 'receipt-first-allow');
      assert.equal(state.approvals[0].state, 'APPROVED');
      assert.equal(state.approvals[0].receiptHash, 'receipt-first-allow');

      const card = mockDoc.querySelector(`.approval-card[data-prompt-id="${promptId}"]`);
      assert.match(card?.querySelector('.status-badge')?.textContent ?? '', /Approved/);
      assert.match(card?.querySelector('.evidence-hash')?.textContent ?? '', /receipt-first-al/);

      const modalBadge = mockDoc.querySelector('#task-detail-content .status-badge');
      assert.equal(modalBadge?.textContent.trim(), 'Executing');
    });

    it('first DENIED event followed by conflicting APPROVED event keeps all projections DENIED', async () => {
      const promptId = '13131313-1313-4131-8131-000000000002';
      const taskId = 'task-conflict-deny';
      const badge = mockDoc.getElementById('approval-badge')!;
      badge.hidden = false;
      badge.textContent = '1';

      projectApprovalRequested(
        {
          promptId,
          requestId: 'req-conflict-2',
          taskId,
          tenantId: 'tenant-1',
          title: 'Conflict Test 2',
          riskTier: 'HIGH',
          actionIdentifier: 'action:deploy',
          expiresAt: 1_700_000_090_000,
        },
        new Date(1_700_000_020_000).toISOString(),
      );
      assert.equal(badge.textContent, '2');

      apiClient.getTask = async () => createSampleTask({ taskId, state: 'AWAITING_APPROVAL' });
      await openTaskDetail(taskId);

      // 1. First terminal decision: DENIED
      projectApprovalDecided({
        promptId,
        taskId,
        decision: 'DENY',
        state: 'DENIED',
        receiptHash: 'receipt-first-deny',
        decidedBy: 'sec-1',
      });
      assert.equal(badge.textContent, '1');

      // 2. Conflicting replay: APPROVED
      projectApprovalDecided({
        promptId,
        taskId,
        decision: 'ALLOW',
        state: 'APPROVED',
        receiptHash: 'receipt-conflicting-allow',
        decidedBy: 'sec-2',
      });

      // Verify all projections remain DENIED and badge did not decrement twice
      assert.equal(badge.textContent, '1');
      assert.equal(getTerminalApprovalDecision(promptId)?.state, 'DENIED');
      assert.equal(getTerminalApprovalDecision(promptId)?.receiptHash, 'receipt-first-deny');
      assert.equal(state.approvals[0].state, 'DENIED');
      assert.equal(state.approvals[0].receiptHash, 'receipt-first-deny');

      const card = mockDoc.querySelector(`.approval-card[data-prompt-id="${promptId}"]`);
      assert.match(card?.querySelector('.status-badge')?.textContent ?? '', /Denied/);
      assert.match(card?.querySelector('.evidence-hash')?.textContent ?? '', /receipt-first-de/);

      const modalBadge = mockDoc.querySelector('#task-detail-content .status-badge');
      assert.equal(modalBadge?.textContent.trim(), 'Failed');
    });

    it('preserves existing terminal REST state without ledger when conflicting SSE decision arrives and initializes ledger', async () => {
      const promptId = '14141414-1414-4141-8141-000000000003';
      const taskId = 'task-rest-terminal';
      const badge = mockDoc.getElementById('approval-badge')!;
      badge.hidden = false;
      badge.textContent = '1';

      // Populate state.approvals from REST without going through projectApprovalDecided
      state.approvals = [
        createSampleApproval({
          promptId,
          taskId,
          state: 'DENIED',
          receiptHash: 'rest-receipt-deny',
          expiresAt: 1_700_000_090_000,
        }),
      ];
      renderApprovals();
      assert.equal(getTerminalApprovalDecision(promptId), undefined);

      apiClient.getTask = async () => createSampleTask({ taskId, state: 'FAILED' });
      await openTaskDetail(taskId);

      // Conflicting SSE ALLOW arrives
      projectApprovalDecided({
        promptId,
        taskId,
        decision: 'ALLOW',
        state: 'APPROVED',
        receiptHash: 'sse-conflicting-allow',
      });

      // Existing terminal REST state must be preserved and ledger initialized consistently
      assert.equal(badge.textContent, '1');
      assert.equal(state.approvals[0].state, 'DENIED');
      assert.equal(state.approvals[0].receiptHash, 'rest-receipt-deny');
      assert.equal(getTerminalApprovalDecision(promptId)?.state, 'DENIED');
      assert.equal(getTerminalApprovalDecision(promptId)?.receiptHash, 'rest-receipt-deny');

      const card = mockDoc.querySelector(`.approval-card[data-prompt-id="${promptId}"]`);
      assert.match(card?.querySelector('.status-badge')?.textContent ?? '', /Denied/);
      const modalBadge = mockDoc.querySelector('#task-detail-content .status-badge');
      assert.equal(modalBadge?.textContent.trim(), 'Failed');
    });
  });
});
