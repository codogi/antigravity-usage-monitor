import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockDom } from './mock-dom.mjs';
import { backendHarness } from './backend-harness.mjs';
import { App } from '../src/App.js';
import {
  CustomDashboardView,
  paginateTaskSteps,
  resolveWeeklyBillingCycleRange,
} from '../src/views/CustomDashboardView.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { getViewTabs, uiStore } from '../src/store/uiStore.js';

function makeSteps(count, modelShort = 'neon-4-high') {
  return Array.from({ length: count }, (_, idx) => {
    const stepIndex = count - idx;
    return {
      stepIndex,
      createdAtMs: Date.UTC(2026, 11, 12, 10, 0, 0) - idx * 5000,
      modelShort,
      modelLabel: modelShort,
      tokPerSec: 42.5,
      ttftSec: 2.1,
      inputTokens: 1000,
      cacheReadTokens: 19000,
      outputTokens: 500,
      thinkingTokens: 100,
      responseTokens: 400,
      contextTokens: 20500,
      cacheHitPct: 95.0,
      costUsd: 0.032,
    };
  });
}

test('CustomDashboardView pure helpers: resolveWeeklyBillingCycleRange and paginateTaskSteps', () => {
  const nowMs = Date.UTC(2026, 11, 12, 12, 30, 0);
  const resetMs = nowMs + 3 * 24 * 3600 * 1000; // 3 days from now
  const quotas = {
    pools: [
      {
        poolKey: 'claude',
        poolLabel: 'Claude',
        remainingPct: 80,
        weeklyRemainingPct: 60,
        weeklyResetTime: new Date(resetMs).toISOString(),
      },
    ],
  };

  const official = resolveWeeklyBillingCycleRange(quotas, nowMs);
  assert.equal(official.isOfficialReset, true);
  assert.equal(official.resetMs, resetMs);
  // Start should be 7 days before resetMs (i.e. 4 days before nowMs)
  const expectedStart = resetMs - 7 * 24 * 3600 * 1000;
  assert.ok(Math.abs(official.startMs - expectedStart) <= 60_000);
  assert.ok(official.endMs >= nowMs);

  const fallback = resolveWeeklyBillingCycleRange(null, nowMs);
  assert.equal(fallback.isOfficialReset, false);
  assert.equal(fallback.resetMs, 0);
  assert.ok(fallback.startMs < fallback.endMs);

  const steps23 = makeSteps(23);
  const runPreview = paginateTaskSteps(steps23, { isRunning: true, expanded: false });
  assert.equal(runPreview.isPreview, true);
  assert.equal(runPreview.visibleSteps.length, 5);
  assert.equal(runPreview.hasMore, true);
  assert.equal(runPreview.totalPages, 3);

  const idleCollapsed = paginateTaskSteps(steps23, { isRunning: false, expanded: false });
  assert.equal(idleCollapsed.visibleSteps.length, 0);
  assert.equal(idleCollapsed.hasMore, true);

  const page1 = paginateTaskSteps(steps23, { isRunning: true, expanded: true, page: 1 });
  assert.equal(page1.visibleSteps.length, 10);
  assert.equal(page1.visibleSteps[0].stepIndex, 23);
  assert.equal(page1.visibleSteps[9].stepIndex, 14);

  const page3 = paginateTaskSteps(steps23, { isRunning: false, expanded: true, page: 3 });
  assert.equal(page3.visibleSteps.length, 3);
  assert.equal(page3.visibleSteps[0].stepIndex, 3);
  assert.equal(page3.page, 3);

  const clamped = paginateTaskSteps(steps23, { isRunning: false, expanded: true, page: 99 });
  assert.equal(clamped.page, 3);
});

test('Default landing tab is Custom (dashboard) and App keyboard shortcut 0 switches to dashboard', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/' },
    innerWidth: 960,
    innerHeight: 720,
    sidecar: {
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    },
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let app = null;
  t.after(() => {
    app?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const tabs = getViewTabs();
  assert.equal(tabs[0].value, 'dashboard');
  assert.equal(tabs[0].label, '自定义');
  assert.equal(uiStore.getState().activeView, 'dashboard');

  app = App();
  document.body.appendChild(app.el);

  app.el.dispatchEvent({ type: 'keydown', key: '2', target: app.el, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'consumption');
  app.el.dispatchEvent({ type: 'keydown', key: '0', target: app.el, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'dashboard');
});

test('CustomDashboardView renders capsule, auto-defaults custom weekly billing cycle, tiles concurrent running tasks (5 rows) and idle tasks (collapsed -> 10/page)', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;

  const nowMs = Date.now();
  const weeklyResetIso = new Date(nowMs + 2 * 24 * 3600 * 1000).toISOString();
  const run1Steps = makeSteps(12, 'neon-4-high');
  const run2Steps = makeSteps(7, 'claude-4.5-sonnet');
  const idle1Steps = makeSteps(14, 'gemini-2.5-pro');

  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    const urlStr = String(url);
    fetchedUrls.push(urlStr);
    if (urlStr.includes('conversationId=run-2')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          activeConversation: {
            cascadeId: 'run-2',
            stepCount: 7,
            inputTokens: 7000,
            cacheReadTokens: 133000,
            outputTokens: 3500,
            totalTokens: 143500,
            sessionCacheHitPct: 95.0,
            sessionCostUsd: 0.224,
            recentSteps: run2Steps,
          },
        }),
      };
    }
    if (urlStr.includes('conversationId=idle-1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          activeConversation: {
            cascadeId: 'idle-1',
            stepCount: 14,
            inputTokens: 14000,
            cacheReadTokens: 266000,
            outputTokens: 7000,
            totalTokens: 287000,
            sessionCacheHitPct: 95.0,
            sessionCostUsd: 0.448,
            recentSteps: idle1Steps,
          },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({}),
    };
  };

  globalThis.window = {
    location: { pathname: '/' },
    innerWidth: 960,
    innerHeight: 720,
    sidecar: {
      fetch: (url, init) => globalThis.fetch(url, init),
    },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  setI18nLanguage('zh-CN');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  uiStore.setState({ activeView: 'dashboard', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      selectedTimeRange: 'today',
      customStartMs: 0,
      customEndMs: 0,
      telemetry: {
        settings: {
          topbarCapsuleSlots: ['tps', 'ttft', 'context', 'quota_weekly'],
          topbarMultiSessionMode: 'always',
          stepTableColumns: ['step', 'model', 'tps', 'ttft', 'tokens', 'cache', 'cost'],
        },
        quotas: {
          pools: [
            {
              poolKey: 'claude',
              poolLabel: 'Claude',
              remainingPct: 75,
              weeklyRemainingPct: 68,
              weeklyResetTime: weeklyResetIso,
            },
          ],
        },
        consumption: {
          revision: 1,
          selectedRange: { key: 'custom', label: '自定义', startMs: nowMs - 5 * 86400000, endMs: nowMs },
          account: {
            totalTokens: 2_560_000,
            inputTokens: 150_000,
            cacheReadTokens: 2_380_000,
            outputTokens: 30_000,
            responseTokens: 20_000,
            thinkingTokens: 10_000,
            costUsd: 12.34,
            cacheHitPct: 94.1,
            calls: 33,
          },
          trendSeries: [],
        },
        activeConversation: {
          cascadeId: 'run-1',
          stepCount: 12,
          inputTokens: 12000,
          cacheReadTokens: 228000,
          outputTokens: 6000,
          totalTokens: 246000,
          sessionCacheHitPct: 95.0,
          sessionCostUsd: 0.384,
          recentSteps: run1Steps,
        },
        runningConversations: [
          {
            cascadeId: 'run-1',
            title: 'Task Alpha (Running)',
            isRunning: true,
            totalStepCount: 12,
            stepCalls: 12,
            totalTokens: 246000,
            cacheHitPct: 95.0,
            sessionCostUsd: 0.384,
          },
          {
            cascadeId: 'run-2',
            title: 'Task Beta (Concurrent)',
            isRunning: true,
            totalStepCount: 7,
            stepCalls: 7,
            totalTokens: 143500,
            cacheHitPct: 95.0,
            sessionCostUsd: 0.224,
          },
        ],
        conversations: [
          {
            cascadeId: 'run-1',
            title: 'Task Alpha (Running)',
            isRunning: true,
            stepCalls: 12,
            totalTokens: 246000,
            cacheHitPct: 95.0,
            sessionCostUsd: 0.384,
          },
          {
            cascadeId: 'run-2',
            title: 'Task Beta (Concurrent)',
            isRunning: true,
            stepCalls: 7,
            totalTokens: 143500,
            cacheHitPct: 95.0,
            sessionCostUsd: 0.224,
          },
          {
            cascadeId: 'idle-1',
            title: 'Task Gamma (Resting)',
            isRunning: false,
            stepCalls: 14,
            totalTokens: 287000,
            cacheHitPct: 95.0,
            sessionCostUsd: 0.448,
          },
        ],
      },
    },
    { sync: true }
  );

  view = CustomDashboardView();
  document.body.appendChild(view.el);

  // 1. Auto-initialized consumption range to 'custom' using weekly billing cycle
  assert.equal(telemetryStore.getState().selectedTimeRange, 'custom');
  assert.ok(telemetryStore.getState().customStartMs > 0);
  assert.ok(telemetryStore.getState().customEndMs > telemetryStore.getState().customStartMs);

  // Wait for lazy fetch of concurrent running task run-2
  await new Promise((r) => setTimeout(r, 20));

  const cards = view.el.querySelectorAll('.dash-task-card');
  assert.equal(cards.length, 3, '2 running tasks + 1 idle task tiled');
  assert.equal(cards[0].classList.contains('is-running'), true);
  assert.equal(cards[1].classList.contains('is-running'), true);
  assert.equal(cards[2].classList.contains('is-idle'), true);

  // Running task 1 shows latest 5 rows immediately
  assert.equal(cards[0].querySelector('.dash-task-body').hasAttribute('hidden'), false);
  assert.equal(cards[0].querySelectorAll('tbody tr').length, 5);

  // Concurrent running task 2 lazy-fetched and shows latest 5 rows
  assert.ok(fetchedUrls.some((u) => u.includes('conversationId=run-2')));
  assert.equal(cards[1].querySelector('.dash-task-body').hasAttribute('hidden'), false);
  assert.equal(cards[1].querySelectorAll('tbody tr').length, 5);

  // Idle task 3 is collapsed by default, showing name + usage stats only
  assert.equal(cards[2].querySelector('.dash-task-body').hasAttribute('hidden'), true);
  assert.match(cards[2].querySelector('.dash-task-stats-row').textContent, /287\.0k/);
  assert.match(cards[2].querySelector('.dash-task-stats-row').textContent, /\$0\.45|\$0\.448/);
  assert.equal(fetchedUrls.some((u) => u.includes('conversationId=idle-1')), false, 'Idle task steps not fetched until expanded');

  // Expand idle task -> lazy-fetches 14 steps and paginates at 10 rows per page
  cards[2].querySelector('.dash-task-header').dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(fetchedUrls.some((u) => u.includes('conversationId=idle-1')));
  assert.equal(cards[2].querySelector('.dash-task-body').hasAttribute('hidden'), false);
  assert.equal(cards[2].querySelectorAll('tbody tr').length, 10, 'Page 1 shows 10 rows');
  assert.match(cards[2].querySelector('.dash-page-indicator').textContent, /1 \/ 2/);

  // Click Next page -> Page 2 shows remaining 4 rows
  const pageBtns = cards[2].querySelectorAll('.dash-page-btn');
  pageBtns[1].dispatchEvent({ type: 'click' });
  assert.equal(cards[2].querySelectorAll('tbody tr').length, 4, 'Page 2 shows 4 rows');
  assert.match(cards[2].querySelector('.dash-page-indicator').textContent, /2 \/ 2/);

  // Recent 5 tasks panel & bottom nav placement
  const recentRows = view.el.querySelectorAll('.dash-recent-row');
  assert.equal(recentRows.length, 3, 'Renders recent conversations (up to 5)');
  assert.match(recentRows[0].textContent, /246\.0k/);
  assert.match(recentRows[0].textContent, /12/);
  assert.match(recentRows[0].textContent, /95\.0%/);
  assert.match(recentRows[0].textContent, /\$0\.38/);

  // Clicking a recent task row triggers both selectConversation and bridge switch-conversation
  recentRows[1].dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    fetchedUrls.some((u) => u.includes('/api/bridge/switch-conversation')),
    'Clicking recent task row calls /api/bridge/switch-conversation'
  );

  // Bottom pill nav is placed after tasks section
  const stackChildren = Array.from(view.el.querySelector('.dash-content-stack').children);
  const tasksIdx = stackChildren.indexOf(view.el.querySelector('.dash-tasks-section'));
  const bottomNavIdx = stackChildren.indexOf(view.el.querySelector('.dash-bottom-nav-wrap'));
  assert.ok(tasksIdx >= 0 && bottomNavIdx > tasksIdx, 'Bottom pill nav sits below tasks section');
});

test('Backend conversation list and running conversations expose start-to-now token/call/cache quick stats', async () => {
  const now = Date.now();
  const harn = backendHarness({
    cache: {
      'stats-conv-1': {
        cascadeId: 'stats-conv-1',
        title: 'Quick Stats Session',
        steps: [
          {
            stepIndex: 1,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 10_000,
            cacheReadTokens: 90_000,
            outputTokens: 2_000,
            createdAtMs: now - 10_000,
          },
          {
            stepIndex: 2,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 20_000,
            cacheReadTokens: 80_000,
            outputTokens: 3_000,
            createdAtMs: now - 5_000,
          },
        ],
      },
    },
    summaries: {
      'stats-conv-1': {
        summary: 'Quick Stats Session',
        stepCount: 2,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: new Date(now - 5_000).toISOString(),
      },
    },
  });

  const payload = await harn.buildTelemetryPayloadInternal('stats-conv-1');
  const conv = payload.conversations.find((c) => c.cascadeId === 'stats-conv-1');
  assert.ok(conv);
  assert.equal(conv.stepCalls, 2);
  assert.equal(conv.inputTokens, 30_000);
  assert.equal(conv.cacheReadTokens, 170_000);
  assert.equal(conv.outputTokens, 5_000);
  assert.equal(conv.totalTokens, 205_000);
  assert.equal(conv.cacheHitPct, 85.0);
});
