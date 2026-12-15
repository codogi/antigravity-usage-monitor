import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockDom } from './mock-dom.mjs';
import {
  aqhComputeConsumedPctInRange,
  createAccountQuotaHistoryTracker,
  summarizeAccountQuotaEfficiency,
} from '../backend/quota/account-history.mjs';
import { createUsageTrendCard } from '../src/components/widgets/UsageTrendCard.js';
import { createCumulativeQuotaCard } from '../src/components/widgets/CumulativeQuotaCard.js';
import { CustomDashboardView } from '../src/views/CustomDashboardView.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { uiStore } from '../src/store/uiStore.js';
import { applyCachedConsumptionSlice } from '../src/store/telemetryReconcile.js';
import { recordConsumptionSliceToCache, getConsumptionRangeCacheEntry, invalidateConsumptionCache } from '../src/store/telemetryCache.js';

test('aqhComputeConsumedPctInRange handles resets, lease bounces, interpolation, and slot coverage', () => {
  const T0 = Date.UTC(2026, 11, 10, 10, 0, 0);
  const H = 3600 * 1000;

  // 1. Lease bounce (100 -> 98 -> 99.5 -> 95) should yield net 5%, not 2 + 4.5 = 6.5%
  const bouncePts = [
    [T0, 100, 100],
    [T0 + H, 98, 99.5],
    [T0 + 2 * H, 99.5, 99.8],
    [T0 + 3 * H, 95, 98.5],
  ];
  const rBounce = aqhComputeConsumedPctInRange(bouncePts, 1, T0, T0 + 3 * H);
  assert.equal(rBounce.consumedPct, 5);
  assert.equal(rBounce.resetCount, 0);

  // 2. Multi-cycle resets (100 -> 40 -> [reset] 100 -> 70) -> 60 + 30 = 90%
  const resetPts = [
    [T0, 100, 100],
    [T0 + 2 * H, 40, 88],
    [T0 + 2 * H + 60_000, 100, 88],
    [T0 + 4 * H, 70, 82],
  ];
  const rReset = aqhComputeConsumedPctInRange(resetPts, 1, T0, T0 + 4 * H);
  assert.equal(rReset.consumedPct, 90);
  assert.equal(rReset.resetCount, 1);

  // 3. Weekly drop + reset from 95 -> 100 -> 94 -> (97 - 95) + (100 - 94) = 8%
  const wkResetPts = [
    [T0, 85, 97],
    [T0 + H, 80, 95],
    [T0 + 2 * H, 100, 100],
    [T0 + 3 * H, 90, 94],
  ];
  const rWkReset = aqhComputeConsumedPctInRange(wkResetPts, 2, T0, T0 + 3 * H);
  assert.equal(rWkReset.consumedPct, 8);
  assert.equal(rWkReset.resetCount, 1);

  // 4. requireLocalCoverage rejects multi-day gaps (> 6h) with no nearby sample
  const sparsePts = [
    [T0, 100, 100],
    [T0 + 48 * H, 50, 80],
  ];
  const rSparseSlot = aqhComputeConsumedPctInRange(sparsePts, 2, T0 + 20 * H, T0 + 24 * H, {
    requireLocalCoverage: true,
  });
  assert.equal(rSparseSlot.consumedPct, 0);
  assert.equal(rSparseSlot.sampleCount, 0);
});

test('summarizeAccountQuotaEfficiency aligns partial history coverage and computes per-pool & per-slot USD/Tokens per 1%', () => {
  const DAY = 24 * 3600 * 1000;
  const H = 3600 * 1000;
  const D0 = Date.UTC(2026, 11, 10, 0, 0, 0);
  const D1 = D0 + DAY;
  const D2 = D0 + 2 * DAY;

  // History only starts on D1 (partial coverage over D0..D2)
  const historyEntry = {
    pools: {
      Gemini: {
        label: 'Gemini',
        points: [
          [D1 + H, 100, 100],
          [D1 + 5 * H, 90, 96],   // -10% 5h, -4% wk
          [D1 + 12 * H, 100, 96], // 5h reset
          [D1 + 15 * H, 95, 94],  // -5% 5h, -2% wk (Day 1 total: -15% 5h, -6% wk)
        ],
      },
      'Claude & GPT': {
        label: 'Claude & GPT',
        points: [
          [D1 + 2 * H, 100, 100],
          [D1 + 6 * H, 99.9, 99.95], // < 0.2% -> insufficient
        ],
      },
    },
  };

  // Steps: 1 step on D0 (outside history!), 2 steps on D1 inside [D1+H, D1+15H]
  const steps = [
    {
      tMs: D0 + 3 * H,
      qMs: D0 + 3 * H,
      tokens: 5_000_000,
      inputTokens: 500_000,
      cacheReadTokens: 4_500_000,
      costUsd: 10.0,
      poolKey: 'Gemini',
    },
    {
      tMs: D1 + 2 * H,
      qMs: D1 + 2 * H,
      tokens: 1_200_000,
      inputTokens: 100_000,
      cacheReadTokens: 1_000_000,
      costUsd: 3.0,
      poolKey: 'Gemini',
    },
    {
      tMs: D1 + 14 * H,
      qMs: D1 + 14 * H,
      tokens: 1_800_000,
      inputTokens: 200_000,
      cacheReadTokens: 1_500_000,
      costUsd: 3.0,
      poolKey: 'Gemini',
    },
    {
      tMs: D1 + 3 * H,
      qMs: D1 + 3 * H,
      tokens: 50_000,
      inputTokens: 10_000,
      cacheReadTokens: 40_000,
      costUsd: 0.2,
      poolKey: 'Claude & GPT',
    },
  ];

  const slot0 = { startMs: D0, endMs: D1, tokens: 5_000_000, costUsd: 10, calls: 1 };
  const slot1 = { startMs: D1, endMs: D2, tokens: 3_050_000, costUsd: 6.2, calls: 3 };
  Object.defineProperty(slot0, '_poolStats', {
    value: new Map([['Gemini', { tokens: 5_000_000, costUsd: 10.0, calls: 1 }]]),
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(slot1, '_poolStats', {
    value: new Map([
      ['Gemini', { tokens: 3_000_000, costUsd: 6.0, calls: 2 }],
      ['Claude & GPT', { tokens: 50_000, costUsd: 0.2, calls: 1 }],
    ]),
    enumerable: false,
    configurable: true,
  });

  const eff = summarizeAccountQuotaEfficiency({
    historyEntry,
    steps,
    trendSeries: [slot0, slot1],
    startMs: D0,
    endMs: D2,
    rangeKey: '7d',
    nowMs: D2,
  });

  assert.equal(eff.defaultPool, 'Gemini');
  assert.equal(eff.defaultWindow, 'weekly');
  const gem = eff.pools.find((p) => p.poolKey === 'Gemini');
  assert.ok(gem);
  // Only D1 steps ($6, 3M tokens) should be matched to D1 quota drop (6% weekly / 15% 5h), NOT D0!
  assert.equal(gem.winWeekly.consumedPct, 6);
  assert.equal(gem.winWeekly.matchedCostUsd, 6);
  assert.equal(gem.winWeekly.matchedTokens, 3_000_000);
  assert.equal(gem.winWeekly.usdPerPct, 1);
  assert.equal(gem.winWeekly.tokensPerPct, 500_000);
  assert.equal(gem.winWeekly.eqFullUsd, 100);
  assert.equal(gem.winWeekly.eqFullTokens, 50_000_000);
  assert.ok(Math.abs(gem.winWeekly.coverageRatio - 0.375) < 0.01);

  assert.equal(gem.win5h.consumedPct, 15);
  assert.equal(gem.win5h.usdPerPct, 0.4);
  assert.equal(gem.win5h.tokensPerPct, 200_000);

  // Claude & GPT (< 0.2% drop) should mark usdPerPct/tokensPerPct as null
  const claude = eff.pools.find((p) => p.poolKey === 'Claude & GPT');
  assert.ok(claude);
  assert.equal(claude.winWeekly.usdPerPct, null);
  assert.equal(claude.winWeekly.tokensPerPct, null);

  // Slot 0 had no quota samples; Slot 1 has Gemini slot efficiency
  assert.equal(slot0.quotaEfficiency, undefined);
  assert.equal(slot1.quotaEfficiency.pools.Gemini.winWeekly.usdPerPct, 1);
  assert.equal(slot1.quotaEfficiency.pools.Gemini.winWeekly.tokensPerPct, 500_000);
  assert.equal('_poolStats' in slot1, false);

  // Partial day slot: 12/09 has 6M tokens BEFORE quota history starts at D1+12H, and 2M tokens AFTER D1+12H.
  // Quota drops 2% inside [D1+12H, D1+20H] -> per-slot efficiency must match 2M / 2% = 1M/1%, NOT 8M / 2% = 4M/1%!
  const slot1PartialSteps = [
    {
      tMs: D1 + 2 * H,
      qMs: D1 + 2 * H,
      tokens: 6_000_000,
      inputTokens: 600_000,
      cacheReadTokens: 5_400_000,
      costUsd: 12.0,
      poolKey: 'Gemini',
    },
    {
      tMs: D1 + 14 * H,
      qMs: D1 + 14 * H,
      tokens: 2_000_000,
      inputTokens: 200_000,
      cacheReadTokens: 1_800_000,
      costUsd: 4.0,
      poolKey: 'Gemini',
    },
  ];
  const partialSlot = { startMs: D1, endMs: D2, tokens: 8_000_000, costUsd: 16.0, calls: 2 };
  Object.defineProperty(partialSlot, '_poolStats', {
    value: new Map([['Gemini', { tokens: 8_000_000, costUsd: 16.0, calls: 2 }]]),
    enumerable: false,
    configurable: true,
  });
  const partialEff = summarizeAccountQuotaEfficiency({
    historyEntry: {
      pools: {
        Gemini: {
          label: 'Gemini',
          points: [
            [D1 + 12 * H, 100, 100],
            [D1 + 20 * H, 96, 98],
          ],
        },
      },
    },
    steps: slot1PartialSteps,
    trendSeries: [partialSlot],
    startMs: D1,
    endMs: D2,
    rangeKey: 'custom',
    nowMs: D2,
  });
  assert.equal(partialEff.pools[0].winWeekly.matchedTokens, 2_000_000);
  assert.equal(partialSlot.quotaEfficiency.pools.Gemini.winWeekly.tokensPerPct, 1_000_000);
  assert.equal(partialSlot.quotaEfficiency.pools.Gemini.winWeekly.usdPerPct, 2);

  // Mid-day reset cycle boundary: selected cycle starts at D1+10H (reset), while D1 daily slot spans [D1, D2].
  // Old-cycle burn [D1+1H..D1+9H] (5.2% -> 1.2% = 4%) must NOT leak into D1 slot's new-cycle consumedPct (100% -> 82% = 18%).
  const resetDaySlot = { startMs: D1, endMs: D2, tokens: 18_000_000, costUsd: 18.0, calls: 1 };
  Object.defineProperty(resetDaySlot, '_poolStats', {
    value: new Map([['Gemini', { tokens: 18_000_000, costUsd: 18.0, calls: 1 }]]),
    enumerable: false,
    configurable: true,
  });
  const resetCycleEff = summarizeAccountQuotaEfficiency({
    historyEntry: {
      pools: {
        Gemini: {
          label: 'Gemini',
          points: [
            [D1 + 1 * H, 80, 5.2],
            [D1 + 9 * H, 70, 1.2],
            [D1 + 10 * H + 60_000, 100, 100],
            [D1 + 20 * H, 65, 82],
          ],
        },
      },
    },
    steps: [
      {
        tMs: D1 + 14 * H,
        qMs: D1 + 14 * H,
        tokens: 18_000_000,
        inputTokens: 1_800_000,
        cacheReadTokens: 16_200_000,
        costUsd: 18.0,
        poolKey: 'Gemini',
      },
    ],
    trendSeries: [resetDaySlot],
    startMs: D1 + 10 * H,
    endMs: D2,
    rangeKey: 'custom',
    nowMs: D2,
  });
  assert.equal(resetCycleEff.pools[0].winWeekly.consumedPct, 18);
  assert.equal(resetDaySlot.quotaEfficiency.pools.Gemini.winWeekly.consumedPct, 18);
  assert.equal(resetDaySlot.quotaEfficiency.pools.Gemini.winWeekly.tokensPerPct, 1_000_000);
});

test('createAccountQuotaHistoryTracker tracks historyRevision and getAccountEntry', () => {
  const tracker = createAccountQuotaHistoryTracker();
  const r0 = tracker.getHistoryRevision();
  const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);
  tracker.recordSnapshot('alice@example.com', [
    { poolKey: 'Gemini', poolLabel: 'Gemini', remainingPct: 95, weeklyRemainingPct: 98 },
  ], T0);
  assert.ok(tracker.getHistoryRevision() > r0);
  const entry = tracker.getAccountEntry('ALICE@example.com');
  assert.equal(entry.pools.Gemini.points.length, 1);
  assert.deepEqual(entry.pools.Gemini.points[0], [T0, 95, 98]);
});

test('UsageTrendCard & CustomDashboardView render USD/1% and Tokens/1%, switch chart metric, and show tooltip efficiency', async (t) => {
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
    sidecar: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  setI18nLanguage('zh-CN');

  let card = null;
  let dashView = null;
  t.after(() => {
    card?.destroy?.();
    dashView?.destroy?.();
    invalidateConsumptionCache();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const dayMs = 24 * 3600 * 1000;
  const trendSeries = [
    {
      startMs: nowMs - 2 * dayMs,
      endMs: nowMs - dayMs,
      granularity: 'day',
      label: '12/12',
      fullLabel: '12月12日',
      tokens: 2_000_000,
      inputTokens: 200_000,
      cacheReadTokens: 1_700_000,
      thinkingTokens: 40_000,
      responseTokens: 60_000,
      costUsd: 4.0,
      calls: 10,
      quotaEfficiency: {
        pools: {
          Gemini: {
            tokens: 2_000_000,
            costUsd: 4.0,
            winWeekly: { consumedPct: 2.0, usdPerPct: 2.0, tokensPerPct: 1_000_000 },
            win5h: { consumedPct: 8.0, usdPerPct: 0.5, tokensPerPct: 250_000 },
          },
        },
      },
    },
    {
      startMs: nowMs - dayMs,
      endMs: nowMs,
      granularity: 'day',
      label: '12/13',
      fullLabel: '12月13日',
      tokens: 1_500_000,
      inputTokens: 250_000,
      cacheReadTokens: 1_150_000,
      thinkingTokens: 50_000,
      responseTokens: 50_000,
      costUsd: 3.0,
      calls: 8,
      quotaEfficiency: {
        pools: {
          Gemini: {
            tokens: 1_500_000,
            costUsd: 3.0,
            winWeekly: { consumedPct: 3.0, usdPerPct: 1.0, tokensPerPct: 500_000 },
            win5h: { consumedPct: 10.0, usdPerPct: 0.3, tokensPerPct: 150_000 },
          },
        },
      },
    },
  ];
  const quotaEfficiency = {
    defaultPool: 'Gemini',
    defaultWindow: 'weekly',
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        totalTokens: 3_500_000,
        totalCostUsd: 7.0,
        totalCalls: 18,
        winWeekly: {
          consumedPct: 5.0,
          usdPerPct: 1.4,
          tokensPerPct: 700_000,
          eqFullUsd: 140,
          eqFullTokens: 70_000_000,
          matchedCostUsd: 7.0,
          matchedTokens: 3_500_000,
          matchedCalls: 18,
          cacheHitPct: 86.4,
          coverageRatio: 1,
        },
        win5h: {
          consumedPct: 18.0,
          usdPerPct: 0.3889,
          tokensPerPct: 194_444,
          eqFullUsd: 38.9,
          eqFullTokens: 19_444_400,
          matchedCostUsd: 7.0,
          matchedTokens: 3_500_000,
          matchedCalls: 18,
          cacheHitPct: 86.4,
          coverageRatio: 1,
        },
      },
    ],
  };

  // 1. Standalone UsageTrendCard: unified overlay chart (当期 / 累计 + Token/1% bars) + summary strip
  card = createUsageTrendCard({ initialRangeBadgeText: '近7天' });
  document.body.appendChild(card.el);
  card.update({
    rangeBadgeText: '近7天',
    rawTrendSeries: trendSeries,
    enrichedTrendSeries: trendSeries,
    quotaEfficiency,
    hasUsage: true,
  });

  const text = card.el.textContent;
  assert.match(text, /每 1% 折合费用/);
  assert.match(text, /\$1\.40/);
  assert.match(text, /每 1% 用掉 Token/);
  assert.match(text, /700\.0k/);

  // Unified overlay chart is visible in 当期 mode with top blue Token + amber % rows and bottom green Token/1% labels
  const cardCumSvg = card.el.querySelector('.cons-cum-svg');
  assert.ok(cardCumSvg);
  assert.deepEqual(
    cardCumSvg.querySelectorAll('.cons-cum-top-tok-labels .trend-point-label.is-tokens').map((el) => el.textContent),
    ['2.00M', '1.50M']
  );
  assert.deepEqual(
    cardCumSvg.querySelectorAll('.cons-cum-top-quota-labels .trend-point-label.is-quota').map((el) => el.textContent),
    ['2.0%', '3.0%']
  );
  const ratioLbls = cardCumSvg.querySelectorAll('.trend-point-label.is-ratio');
  assert.deepEqual(
    ratioLbls.map((el) => el.textContent),
    ['1.00M', '500.0k']
  );
  assert.ok(Number(ratioLbls[0].getAttribute('y')) > 166);

  // Hovering second tick shows slot & cumulative ratio in overlay tooltip
  const overlayWrap = card.el.querySelector('.cons-cum-embedded');
  const overlayTicks = overlayWrap.querySelectorAll('.trend-x-tick');
  assert.equal(overlayTicks.length, 2);
  overlayTicks[1].onclick();
  const tip = overlayWrap.querySelector('.cons-cum-tooltip');
  assert.equal(tip?.hasAttribute('hidden'), false);
  assert.match(tip?.textContent || '', /1\.50M/);
  assert.match(tip?.textContent || '', /3\.0%/);
  assert.match(tip?.textContent || '', /500\.0k\/1%/);

  // Switch overlay mode to 累计 -> bar labels show 1.00M, 700.0k
  const modeBtns = card.el.querySelectorAll('.cons-trend-head-right .cons-trend-metric-switch .seg-btn');
  const overlayModeBtns = Array.from(modeBtns).filter((b) => b.textContent === '当期' || b.textContent === '累计');
  assert.equal(overlayModeBtns.length, 2);
  overlayModeBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.deepEqual(
    cardCumSvg.querySelectorAll('.trend-point-label.is-ratio').map((el) => el.textContent),
    ['1.00M', '700.0k']
  );

  // Toggle Token/1% bars off & back on
  const ratioToggleBtn = card.el.querySelector('.cons-cum-ratio-toggle');
  assert.ok(ratioToggleBtn);
  ratioToggleBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(cardCumSvg.querySelectorAll('.cons-cum-bar').length, 0);
  ratioToggleBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(cardCumSvg.querySelectorAll('.cons-cum-bar').length, 2);

  // Switch window to 5h: values update to $0.389 and 194.4k
  const winBtns = card.el.querySelectorAll('.cons-quota-eff-section .seg-btn');
  assert.equal(winBtns.length, 2);
  winBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.match(card.el.textContent, /\$0\.389/);
  assert.match(card.el.textContent, /194\.4k/);

  // 2. Cache record & applyCachedConsumptionSlice preserve quotaEfficiency
  invalidateConsumptionCache();
  const consPayload = {
    revision: 7,
    selectedRange: { key: '7d', label: '近 7 天', startMs: nowMs - 7 * dayMs, endMs: nowMs },
    session: { totalTokens: 0, calls: 0, costUsd: 0 },
    account: { totalTokens: 3_500_000, calls: 18, costUsd: 7.0, inputTokens: 450_000, cacheReadTokens: 2_850_000, outputTokens: 200_000, cacheHitPct: 86.4 },
    trendSeries,
    quotaEfficiency,
    sourcesBreakdown: [],
    topConversations: [],
    topWorkspaces: [],
  };
  recordConsumptionSliceToCache(consPayload, [], { usageRevision: 7 });
  const cached = getConsumptionRangeCacheEntry('7d');
  assert.deepEqual(cached.quotaEfficiency, quotaEfficiency);
  const restored = applyCachedConsumptionSlice({ consumption: { revision: 1 } }, cached, 7);
  assert.deepEqual(restored.consumption.quotaEfficiency, quotaEfficiency);

  // 3. CustomDashboardView integrates UsageTrendCard cleanly
  uiStore.setState({ activeView: 'dashboard', monitorVisible: true }, { sync: true });
  telemetryStore.setState({
    selectedTimeRange: '7d',
    selectedCyclePool: 'all',
    customStartMs: nowMs - 7 * dayMs,
    customEndMs: nowMs,
    telemetry: {
      account: { status: 'signedIn', email: 'alice@example.com' },
      quotas: { pools: [{ poolKey: 'Gemini', poolLabel: 'Gemini', remainingPct: 80, weeklyRemainingPct: 95, weeklyResetTime: new Date(nowMs + 5 * dayMs).toISOString() }] },
      runningConversations: [],
      conversations: [],
      modelBreakdown: [],
      consumption: {
        ...consPayload,
        presets: { '7d': { label: '近 7 天', account: consPayload.account, session: consPayload.session } },
      },
      settings: {},
    },
  }, { sync: true });
  dashView = CustomDashboardView();
  document.body.appendChild(dashView.el);
  assert.match(dashView.el.textContent, /每 1% 折合费用/);
  assert.match(dashView.el.textContent, /\$1\.40/);
  assert.match(dashView.el.textContent, /每 1% 用掉 Token/);
  assert.match(dashView.el.textContent, /700\.0k/);

  // 4. CustomDashboardView renders unified UsageTrendCard (only 1 card, no duplicate CumulativeQuotaCard)
  const cumSvgs = dashView.el.querySelectorAll('.cons-cum-svg');
  assert.equal(cumSvgs.length, 1);
  const cumSvg = cumSvgs[0];
  const cumBars = cumSvg.querySelectorAll('.cons-cum-bar');
  assert.equal(cumBars.length, 2);
  const cumBarLabels = cumSvg.querySelectorAll('.trend-point-label.is-ratio').map((el) => el.textContent);
  assert.deepEqual(cumBarLabels, ['1.00M', '500.0k']);
  const cumLegText = dashView.el.querySelector('.cons-cum-legend')?.textContent || '';
  assert.match(cumLegText, /3\.50M/);
  assert.match(cumLegText, /5\.0%/);
  assert.match(cumLegText, /700\.0k/);

  // Hovering tick 2 on unified chart shows slot values + cumulative ratio tooltip
  const cumTicks = dashView.el.querySelectorAll('.cons-cum-tooltip');
  assert.equal(cumTicks.length, 1);
  const dashEmbedEl = dashView.el.querySelector('.cons-cum-embedded');
  const cumXTick = dashEmbedEl.querySelectorAll('.trend-x-tick')[1];
  cumXTick.onclick();
  assert.equal(cumTicks[0].hasAttribute('hidden'), false);
  assert.match(cumTicks[0].textContent, /1\.50M/);
  assert.match(cumTicks[0].textContent, /3\.0%/);
  assert.match(cumTicks[0].textContent, /700\.0k\/1%/);

  // Switch unified chart to 累计 mode -> bar labels show 1.00M, 700.0k
  const dashModeBtns = Array.from(dashView.el.querySelectorAll('.cons-trend-head-right .seg-btn')).filter(
    (b) => b.textContent === '当期' || b.textContent === '累计'
  );
  assert.equal(dashModeBtns.length, 2);
  dashModeBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  const cumRatioLabels = cumSvg.querySelectorAll('.trend-point-label.is-ratio').map((el) => el.textContent);
  assert.deepEqual(cumRatioLabels, ['1.00M', '700.0k']);

  // 5. Reconcile per-slot drift against whole-range activeWinObj so both cards agree
  const driftCard = createCumulativeQuotaCard({ initialRangeBadgeText: '近7天' });
  document.body.appendChild(driftCard.el);
  const driftSeries = [
    {
      ...trendSeries[0],
      quotaEfficiency: {
        pools: {
          Gemini: {
            tokens: 2_000_000,
            costUsd: 4.0,
            winWeekly: { consumedPct: 2.1, usdPerPct: 1.9, tokensPerPct: 952_381 },
          },
        },
      },
    },
    {
      ...trendSeries[1],
      quotaEfficiency: {
        pools: {
          Gemini: {
            tokens: 1_500_000,
            costUsd: 3.0,
            winWeekly: { consumedPct: 3.2, usdPerPct: 0.94, tokensPerPct: 468_750 },
          },
        },
      },
    },
  ];
  driftCard.update({
    rangeBadgeText: '近7天',
    rawTrendSeries: driftSeries,
    quotaEfficiency,
  });
  const driftLeg = driftCard.el.querySelector('.cons-cum-legend')?.textContent || '';
  assert.match(driftLeg, /3\.50M/);
  assert.match(driftLeg, /5\.0%/);
  assert.match(driftLeg, /700\.0k/);
  driftCard.destroy();

  // Standalone createCumulativeQuotaCard handles empty history gracefully
  const emptyCum = createCumulativeQuotaCard({ initialRangeBadgeText: '近7天' });
  emptyCum.update({ rangeBadgeText: '近7天', rawTrendSeries: [], quotaEfficiency: null });
  assert.equal(emptyCum.el.hasAttribute('hidden'), true);
  emptyCum.destroy();
});
