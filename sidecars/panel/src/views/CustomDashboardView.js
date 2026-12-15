/**
 * @fileoverview Default Custom Dashboard View (自定义工作台).
 * Combines:
 * 1. Top: Live configured capsule bar (matching the user's topbarCapsuleSlots & running badge).
 * 2. Middle: Consumption overview matrix + 4-segment bar + Usage Trend chart, defaulting to
 *    Custom range pre-filled with the current weekly billing cycle derived from the capsule's
 *    weekly reset timestamp.
 * 3. Bottom: Multi-task concurrent tiled step details — running tasks show start-to-now usage
 *    stats + latest 5 step rows (expandable to 10/page pagination); resting/idle tasks show
 *    name + start-to-now usage stats (collapsed by default, expandable to 10/page pagination).
 */

import {
  buildCyclePoolSelectOptions,
  ceilToEndOfMinuteMs,
  createConsumptionViewModel,
  floorToStartOfMinuteMs,
  formatCycleMinuteSpanTip,
} from '../features/consumption/consumptionViewModel.js';
import { normalizeClientFontScale } from '../core/appearance.js';
import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../core/domPatch.js';
import {
  formatDateSpanBadge,
  formatFxRateCaption,
  formatPctNumber,
  formatQuotaPoolLabel,
  formatSecondaryCostApprox,
  formatTokensPrecise,
  formatUsd,
} from '../core/formatters.js';
import {
  copyTextWithFeedback,
  exportBinaryFileWithFeedback,
} from '../core/fileExportClient.js';
import {
  buildConsumptionExportBaseName,
  buildConsumptionMarkdownReport,
  buildConsumptionXlsx,
} from '../reports/consumptionReport.js';
import { sanitizeExportFilename } from '../reports/exportCommon.js';
import { normalizeDisplayCurrency } from '../../shared/currency-catalog.mjs';
import {
  isTopbarMultiSessionVisible as isClientTopbarMultiSessionVisible,
  normalizeModelDisplayMode,
  normalizeStepTableColumns as normalizeClientStepColumns,
  normalizeStepTokenComboFormat as normalizeClientStepTokenComboFormat,
  normalizeTopbarCapsuleSlots as normalizeClientTopbarSlots,
  normalizeTopbarMultiSessionMode as normalizeClientTopbarMultiSessionMode,
} from '../../shared/settings-normalization.mjs';
import {
  resolveWeeklyResetIsoTime,
  scaleBucketsExact,
} from '../../shared/telemetry-display-rules.mjs';
import { getEffectiveLocale, i18nStore, t } from '../i18n/index.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import {
  resolveOverlayCtxInspectorAgentId,
  resolveScopedConversation,
} from '../domain/telemetrySelectors.js';
import {
  fetchTaskStepsSnapshot,
  fetchTelemetry,
  prefetchConsumptionPresets,
  selectConsumptionCyclePool,
  selectConsumptionTimeRange,
  selectConversation,
  switchHostConversation,
} from '../store/telemetryActions.js';
import { telemetryStore } from '../store/telemetryState.js';
import { getViewTabs, getVisibleMonitorView, showUiToast, uiStore } from '../store/uiStore.js';
import { ActionMenu } from '../components/ui/ActionMenu.js';
import { CustomDateTimePicker } from '../components/ui/CustomDateTimePicker.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../components/ui/CustomSelect.js';
import { createFourSegmentBar } from '../components/ui/FourSegmentBar.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';
import { TopLongPillNav } from '../components/ui/TopLongPillNav.js';
import { createUsageTrendCard } from '../components/widgets/UsageTrendCard.js';
import {
  buildCapsuleSlotContext,
  createCapsuleSlotNode,
  patchCapsuleOdometerText,
  resolveMultiSessionCapsuleState,
  syncCapsuleSlotNodes,
} from '../components/widgets/CapsuleBarWidget.js';
import { partitionModelSegments } from '../components/widgets/ConsumptionBreakdownRows.js';
import { StepTableWidget } from '../components/widgets/StepTableWidget.js';

const WEEK_MS = 7 * 24 * 3600 * 1000;
const RUNNING_PREVIEW_LIMIT = 5;
const TASK_PAGE_SIZE = 10;
const INITIAL_IDLE_TASK_LIMIT = 15;
const TASK_STEPS_REFRESH_MS = 2500;

function getLocalWeekStartMs(nowMs) {
  const d = new Date(nowMs);
  const day = d.getDay();
  const diffToMon = (day + 6) % 7;
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - diffToMon);
  return d.getTime();
}

/**
 * Derive the current weekly billing cycle `[startMs, endMs]` from the weekly reset
 * timestamp detected in the capsule (`resolveWeeklyResetIsoTime(quotas)`).
 * Falls back to Monday 00:00 of the current calendar week when no official reset is available.
 *
 * @param {object|null|undefined} quotas
 * @param {number} [nowMs=Date.now()]
 * @returns {{ startMs: number, endMs: number, resetMs: number, isOfficialReset: boolean }}
 */
export function resolveWeeklyBillingCycleRange(quotas, nowMs = Date.now()) {
  const safeNow = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
  const endMs = ceilToEndOfMinuteMs(safeNow);
  const iso = resolveWeeklyResetIsoTime(quotas);
  const parsedResetMs = iso ? Date.parse(iso) : NaN;
  if (Number.isFinite(parsedResetMs) && parsedResetMs > safeNow) {
    let startMs = floorToStartOfMinuteMs(parsedResetMs - WEEK_MS);
    if (startMs >= endMs) {
      startMs = floorToStartOfMinuteMs(safeNow - 24 * 3600 * 1000);
    }
    return { startMs, endMs, resetMs: parsedResetMs, isOfficialReset: true };
  }
  const fallbackStart = floorToStartOfMinuteMs(getLocalWeekStartMs(safeNow));
  return {
    startMs: fallbackStart < endMs ? fallbackStart : floorToStartOfMinuteMs(safeNow - 24 * 3600 * 1000),
    endMs,
    resetMs: 0,
    isOfficialReset: false,
  };
}

/**
 * Slice a task's step list either for the running 5-row preview or 10-per-page pagination.
 *
 * @param {object[]} steps
 * @param {{ isRunning?: boolean, expanded?: boolean, page?: number, previewLimit?: number, pageSize?: number }} [opts]
 */
export function paginateTaskSteps(
  steps,
  {
    isRunning = false,
    expanded = false,
    page = 1,
    previewLimit = RUNNING_PREVIEW_LIMIT,
    pageSize = TASK_PAGE_SIZE,
  } = {}
) {
  const list = Array.isArray(steps) ? steps : [];
  const totalCount = list.length;
  if (!expanded) {
    if (!isRunning) {
      return {
        visibleSteps: [],
        totalCount,
        page: 1,
        totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
        isPreview: false,
        hasMore: totalCount > 0,
      };
    }
    const visibleSteps = list.slice(0, previewLimit);
    return {
      visibleSteps,
      totalCount,
      page: 1,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      isPreview: true,
      hasMore: totalCount > previewLimit,
    };
  }
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(Number(page) || 1)));
  const start = (safePage - 1) * pageSize;
  return {
    visibleSteps: list.slice(start, start + pageSize),
    totalCount,
    page: safePage,
    totalPages,
    isPreview: false,
    hasMore: totalCount > previewLimit,
  };
}

function getDashboardTimeRangeOptions() {
  return [
    { value: 'cycle', label: t('cons.rangeCycle') },
    { value: 'today', label: t('cons.rangeToday') },
    { value: '24h', label: t('cons.range24h') },
    { value: '7d', label: t('cons.range7d') },
    { value: '14d', label: t('cons.range14d') },
    { value: '30d', label: t('cons.range30d') },
    { value: 'all', label: t('cons.rangeAll') },
    { value: 'custom', label: t('cons.rangeCustom') },
  ];
}

function extractConversationStepsAndStats(activeConv) {
  if (!activeConv || typeof activeConv !== 'object') {
    return { steps: [], hasSubagents: false, stats: null };
  }
  const scoped = resolveScopedConversation({ activeConversation: activeConv }, 'all', 'auto', true);
  const source = scoped.hasSubagents ? scoped.aggregated : scoped.scopedConv || activeConv;
  const rawSteps = Array.isArray(source?.recentSteps)
    ? source.recentSteps
    : Array.isArray(activeConv.recentSteps)
      ? activeConv.recentSteps
      : [];
  const inTok = Math.max(0, Number(source?.inputTokens ?? activeConv.inputTokens ?? 0));
  const cacheTok = Math.max(0, Number(source?.cacheReadTokens ?? activeConv.cacheReadTokens ?? 0));
  const outTok = Math.max(0, Number(source?.outputTokens ?? activeConv.outputTokens ?? 0));
  const totalTokens = Math.max(
    0,
    Number(source?.totalTokens ?? activeConv.totalTokens ?? inTok + cacheTok + outTok)
  );
  const promptTok = inTok + cacheTok;
  const cacheHitPct =
    source?.sessionCacheHitPct != null
      ? Number(source.sessionCacheHitPct)
      : promptTok > 0
        ? +((cacheTok / promptTok) * 100).toFixed(1)
        : 0;
  const stepCalls = Math.max(
    0,
    Number(source?.stepCount ?? activeConv.totalStepsAllAgents ?? activeConv.stepCount ?? rawSteps.length)
  );
  const sessionCostUsd =
    source?.sessionCostUsd != null
      ? Number(source.sessionCostUsd)
      : activeConv.sessionCostUsd != null
        ? Number(activeConv.sessionCostUsd)
        : null;
  return {
    steps: rawSteps,
    hasSubagents: Boolean(scoped.hasSubagents),
    stats: {
      totalTokens,
      inputTokens: inTok,
      cacheReadTokens: cacheTok,
      outputTokens: outTok,
      cacheHitPct,
      stepCalls,
      sessionCostUsd,
    },
  };
}

export const CustomDashboardView = defineComponent({
  name: 'CustomDashboardView',
  setup({ onCleanup }) {
    // =========================================================================
    // 1. Top Section: Live Configured Capsule Bar
    // =========================================================================
    const multiDot = h('span', { className: 'wm-multi-dot' });
    const multiLabel = h('span', {
      className: 'wm-multi-label',
      text: t('capsule.multiZero'),
    });
    const multiBtn = h(
      'button',
      {
        type: 'button',
        className: 'wm-multi-btn dash-capsule-multi-btn',
        'aria-label': t('capsule.ariaMulti'),
        onClick: () => {
          tasksSectionEl?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        },
      },
      [multiDot, multiLabel]
    );

    const capsuleSlots = [
      createCapsuleSlotNode(0, 'tps'),
      createCapsuleSlotNode(1, 'ttft'),
      createCapsuleSlotNode(2, 'context'),
      createCapsuleSlotNode(3, 'none'),
      createCapsuleSlotNode(4, 'none'),
      createCapsuleSlotNode(5, 'none'),
      createCapsuleSlotNode(6, 'none'),
      createCapsuleSlotNode(7, 'none'),
    ];
    const capsuleSeps = [
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '2' }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '3' }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
      h('span', { className: 'wm-sep', 'data-sep-for-rank': '', hidden: true }),
    ];

    const capsuleSlotsStrip = h('div', { className: 'dash-capsule-slots' }, [
      capsuleSlots[0].el,
      capsuleSeps[0],
      capsuleSlots[1].el,
      capsuleSeps[1],
      capsuleSlots[2].el,
      capsuleSeps[2],
      capsuleSlots[3].el,
      capsuleSeps[3],
      capsuleSlots[4].el,
      capsuleSeps[4],
      capsuleSlots[5].el,
      capsuleSeps[5],
      capsuleSlots[6].el,
      capsuleSeps[6],
      capsuleSlots[7].el,
    ]);

    const capsulePanel = h('section', { className: 'panel dash-capsule-panel' }, [
      h('div', { className: 'dash-capsule-row' }, [multiBtn, capsuleSlotsStrip]),
    ]);

    // =========================================================================
    // 1.5. Recent 5 Tasks Switcher (Replaces top dropdown; syncs left host pane)
    // =========================================================================
    function resolveRecentTaskStatus(conv) {
      const rawStatus = String(conv?.status || '').toUpperCase();
      if (conv?.isRunning || rawStatus === 'CASCADE_RUN_STATUS_RUNNING') {
        return { key: 'running', label: t('dash.recentStatusRunning') };
      }
      if (rawStatus.includes('WAITING')) {
        return { key: 'waiting', label: t('dash.recentStatusWaiting') };
      }
      if (rawStatus.includes('ERROR') || rawStatus.includes('FAILED')) {
        return { key: 'error', label: t('dash.recentStatusError') };
      }
      if (rawStatus.includes('CANCEL')) {
        return { key: 'cancelled', label: t('dash.recentStatusCancelled') };
      }
      return { key: 'idle', label: t('dash.recentStatusIdle') };
    }

    const recentTasksTitleEl = h('span', {
      className: 'panel-title',
      text: t('dash.recentTasksTitle'),
    });
    const recentTasksMetaEl = h('span', {
      className: 'panel-meta',
      text: t('dash.recentTasksMeta'),
    });
    const recentSshBadge = h('span', {
      className: 'endpoint-ssh-badge',
      hidden: true,
      text: 'SSH',
    });
    const recentRefreshBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': t('header.ariaRefresh'),
        onClick: () => fetchTelemetry({ force: true }),
      },
      [createSvgIcon('refresh', { size: 13 })]
    );
    const recentTasksEmptyEl = h('div', {
      className: 'dash-recent-empty text-muted',
      text: t('dash.recentTasksEmpty'),
      hidden: true,
    });
    const recentTasksListEl = h('div', { className: 'dash-recent-list' });
    const recentTasksPanel = h('section', { className: 'panel dash-recent-panel' }, [
      h('div', { className: 'panel-header dash-recent-head' }, [
        h('div', { className: 'dash-recent-head-left' }, [recentTasksTitleEl, recentTasksMetaEl]),
        h('div', { className: 'dash-recent-head-right' }, [recentSshBadge, recentRefreshBtn]),
      ]),
      recentTasksEmptyEl,
      recentTasksListEl,
    ]);

    function renderRecentTasksSection(telemetry) {
      const telSt = telemetryStore.getState();
      const ep = telemetry?.endpoint;
      const isRemoteEndpoint = Boolean(ep?.isRemote);
      patchAttr(recentSshBadge, 'hidden', !isRemoteEndpoint);
      if (isRemoteEndpoint) {
        const epLabel = String(ep?.label || 'SSH').trim();
        patchAttr(recentSshBadge, 'title', epLabel && epLabel !== 'SSH' ? `SSH · ${epLabel}` : 'SSH');
      }
      const isSyncing = telSt.syncState === 'syncing';
      patchClasses(recentRefreshBtn, { 'is-spinning': isSyncing });
      patchAttr(recentRefreshBtn, 'disabled', isSyncing);

      const convs = Array.isArray(telemetry?.conversations) ? telemetry.conversations : [];
      const sorted = [...convs]
        .filter((c) => c && c.cascadeId)
        .sort((a, b) => {
          const tA = Number(a.lastModifiedMs || Date.parse(a.lastModifiedTime || '') || 0);
          const tB = Number(b.lastModifiedMs || Date.parse(b.lastModifiedTime || '') || 0);
          return tB - tA;
        })
        .slice(0, 5);

      patchAttr(recentTasksEmptyEl, 'hidden', sorted.length > 0);
      recentTasksListEl.textContent = '';

      const activeCidKey = String(
        telSt.selectedConversationId ||
          telemetry?.activeConversation?.cascadeId ||
          ''
      )
        .trim()
        .toLowerCase();

      for (const conv of sorted) {
        const cid = String(conv.cascadeId || '').trim();
        const cidLower = cid.toLowerCase();
        const isActive = Boolean(activeCidKey && cidLower === activeCidKey);
        const statusInfo = resolveRecentTaskStatus(conv);
        const title = String(conv.title || cid.slice(0, 8) || '—').trim();

        const totalTokens = Math.max(0, Number(conv.totalTokens ?? 0));
        const stepCalls = Math.max(
          0,
          Number(conv.stepCalls ?? conv.totalStepCount ?? conv.stepCount ?? 0)
        );
        const tokSpeed =
          conv.latestTokPerSec != null && Number(conv.latestTokPerSec) > 0
            ? t('dash.recentStatSpeed', { speed: Number(conv.latestTokPerSec).toFixed(1) })
            : '-- tok/s';
        const cachePct =
          conv.cacheHitPct != null
            ? formatPctNumber(conv.cacheHitPct, { withSymbol: true })
            : '--%';
        const costText =
          conv.sessionCostUsd != null ? formatUsd(conv.sessionCostUsd) : '--';

        const rowBtn = h(
          'button',
          {
            type: 'button',
            className: `dash-recent-row${isActive ? ' is-active' : ''}${
              statusInfo.key === 'running' ? ' is-running' : ''
            }`,
            'data-cascade-id': cid,
            title,
            onClick: () => {
              uiStore.setState({ selectedAgentScope: 'all', ctxInspectorAgentId: 'auto' });
              void selectConversation(cid);
              void switchHostConversation(cid).then((res) => {
                if (res && res.ok === false && res.reason === 'no_devtools_ports') {
                  showUiToast({
                    message: t('dash.hostSwitchNoDebugPort'),
                    tone: 'warn',
                    durationMs: 4200,
                  });
                }
              });
            },
          },
          [
            h('div', { className: 'dash-recent-row-top' }, [
              h('span', { className: `dash-recent-dot is-${statusInfo.key}` }),
              h('span', { className: 'dash-recent-title', text: title }),
              h('span', {
                className: `dash-recent-status is-${statusInfo.key}`,
                text: statusInfo.label,
              }),
            ]),
            h('div', { className: 'dash-recent-metrics text-mono' }, [
              h('span', {
                className: 'dash-recent-metric',
                text: t('dash.recentStatTokens', { tokens: formatTokensPrecise(totalTokens) }),
              }),
              h('span', {
                className: 'dash-recent-metric',
                text: t('dash.recentStatTurns', { calls: stepCalls }),
              }),
              h('span', {
                className: 'dash-recent-metric',
                text: tokSpeed,
              }),
              h('span', {
                className: 'dash-recent-metric',
                text: t('dash.recentStatCache', { pct: cachePct }),
              }),
              h('span', {
                className: 'dash-recent-metric is-cost',
                text: costText,
              }),
            ]),
          ]
        );
        recentTasksListEl.appendChild(rowBtn);
      }
    }

    // =========================================================================
    // 2. Middle Section: Consumption Overview + Usage Trend (Default: Custom Weekly Billing Cycle)
    // =========================================================================
    let draftStartMs = telemetryStore.getState().customStartMs;
    let draftEndMs = telemetryStore.getState().customEndMs;
    let hasUncommittedCustomDraft = false;
    let userManuallySelectedRange = false;
    let didInitBillingCycle = false;
    let didInitOfficialBillingCycle = false;

    function applyBillingCycleDefault(quotas, { markUserSelected = false } = {}) {
      const cycle = resolveWeeklyBillingCycleRange(quotas);
      draftStartMs = cycle.startMs;
      draftEndMs = cycle.endMs;
      hasUncommittedCustomDraft = false;
      didInitBillingCycle = true;
      if (cycle.isOfficialReset) didInitOfficialBillingCycle = true;
      if (markUserSelected) userManuallySelectedRange = true;
      syncRangePickers();
      selectConsumptionTimeRange('custom', {
        customStartMs: cycle.startMs,
        customEndMs: cycle.endMs,
      });
    }

    const timeFilterSwitch = SegmentedControl({
      ariaLabel: t('cons.rangeAria'),
      modelValue: telemetryStore.getState().selectedTimeRange,
      options: getDashboardTimeRangeOptions(),
      onUpdateModelValue: (nextRange) => {
        userManuallySelectedRange = true;
        if (nextRange === 'custom') {
          const st = telemetryStore.getState();
          if (st.selectedTimeRange !== 'custom') {
            applyBillingCycleDefault(st.telemetry?.quotas, { markUserSelected: true });
            return;
          }
          draftStartMs = st.customStartMs;
          draftEndMs = st.customEndMs;
          hasUncommittedCustomDraft = false;
          syncRangePickers();
        } else {
          hasUncommittedCustomDraft = false;
        }
        selectConsumptionTimeRange(nextRange);
      },
    });

    const startPicker = CustomDateTimePicker({
      modelValue: draftStartMs,
      rangeStartMs: draftStartMs,
      rangeEndMs: draftEndMs,
      rangeRole: 'start',
      onUpdateModelValue: (ms) => {
        draftStartMs = ms;
        hasUncommittedCustomDraft = true;
        userManuallySelectedRange = true;
        syncRangePickers();
      },
    });

    const endPicker = CustomDateTimePicker({
      modelValue: draftEndMs,
      rangeStartMs: draftStartMs,
      rangeEndMs: draftEndMs,
      rangeRole: 'end',
      onUpdateModelValue: (ms) => {
        draftEndMs = ms;
        hasUncommittedCustomDraft = true;
        userManuallySelectedRange = true;
        syncRangePickers();
      },
    });

    function syncRangePickers() {
      startPicker.setProps({
        modelValue: draftStartMs,
        rangeStartMs: draftStartMs,
        rangeEndMs: draftEndMs,
      });
      endPicker.setProps({
        modelValue: draftEndMs,
        rangeStartMs: draftStartMs,
        rangeEndMs: draftEndMs,
      });
    }

    const applyCustomBtnLabel = h('span', { text: t('cons.applyFilter') });
    const applyCustomBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary cons-apply-range',
        onClick: () => {
          const sMs = Number(draftStartMs || 0);
          const eMs = Number(draftEndMs || 0);
          const rawMinMs = sMs > 0 && eMs > 0 ? Math.min(sMs, eMs) : sMs;
          const rawMaxMs = sMs > 0 && eMs > 0 ? Math.max(sMs, eMs) : eMs;
          const minMs = floorToStartOfMinuteMs(rawMinMs);
          const maxMs = ceilToEndOfMinuteMs(rawMaxMs);
          draftStartMs = minMs;
          draftEndMs = maxMs;
          hasUncommittedCustomDraft = false;
          userManuallySelectedRange = true;
          syncRangePickers();
          selectConsumptionTimeRange('custom', {
            customStartMs: minMs,
            customEndMs: maxMs,
          });
        },
      },
      [createSvgIcon('check', { size: 12 }), applyCustomBtnLabel]
    );

    const billingCycleResetBtnLabel = h('span', { text: t('dash.billingCycleReset') });
    const billingCycleResetBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-ghost-sm dash-billing-cycle-btn',
        title: t('dash.billingCycleTip'),
        onClick: () => {
          applyBillingCycleDefault(telemetryStore.getState().telemetry?.quotas, {
            markUserSelected: true,
          });
        },
      },
      [createSvgIcon('calendar', { size: 11 }), billingCycleResetBtnLabel]
    );

    const rangeToSpan = h('span', { className: 'text-muted', text: t('cons.rangeTo') });
    const customRangeBar = h(
      'div',
      {
        className: 'cons-custom-range-bar dash-custom-range-bar',
        hidden: true,
      },
      [startPicker.el, rangeToSpan, endPicker.el, applyCustomBtn, billingCycleResetBtn]
    );

    const dateSpanBadge = h('span', { className: 'cons-badge text-mono', text: '-- ~ --' });
    const cyclePoolSelect = CustomSelect({
      className: 'cons-cycle-pool-select',
      modelValue: telemetryStore.getState().selectedCyclePool || 'all',
      options: buildCyclePoolSelectOptions([]),
      onUpdateModelValue: (nextPool) => {
        userManuallySelectedRange = true;
        selectConsumptionCyclePool(nextPool || 'all');
      },
    });
    patchAttr(cyclePoolSelect.el, 'hidden', true);
    cyclePoolSelect.setProps({ ariaLabel: t('cons.cyclePoolAria') });

    const heroTotalTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });
    const heroTotalCalls = h('span', {
      className: 'text-muted text-mono cons-matrix-text',
      text: t('cons.callsCount', { calls: 0 }),
    });
    const initialSecondaryCost = formatSecondaryCostApprox(0);
    const heroCostUsd = h('strong', { className: 'cons-hero-cost text-mono', text: '$0.00' });
    const heroCostCny = h('span', {
      className: 'text-muted text-mono cons-matrix-text',
      text: initialSecondaryCost,
      hidden: !initialSecondaryCost,
    });

    const cacheHitPctEl = h('strong', { className: 'cons-hero-cache text-mono', text: '0%' });
    const cacheTokensEl = h('span', {
      className: 'text-muted text-mono cons-matrix-text',
      text: t('cons.cacheHitTokens', { tokens: 0 }),
    });

    const inputSharePct = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '0%' });
    const inputMainTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });

    const cacheSharePct = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '0%' });
    const cacheMainTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });

    const outputSharePct = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '0%' });
    const outputMainTokens = h('strong', { className: 'cons-hero-num text-mono', text: '0' });

    const overviewSegBar = createFourSegmentBar();
    const consExportMenu = ActionMenu({
      ariaLabel: t('cons.exportMenuAria'),
      className: 'cons-export-menu',
      items: [
        {
          key: 'xlsx',
          icon: 'download',
          label: t('cons.exportXlsx'),
          title: t('cons.exportXlsxTip'),
          onSelect: () => {
            const cons = latestSlice?.telemetry?.consumption;
            if (!cons) return;
            const displaySettings = {
              modelDisplayMode: latestSlice?.modelDisplayMode,
              showUpstreamModel: latestSlice?.showUpstreamModel,
            };
            const bytes = buildConsumptionXlsx(cons, latestSlice?.telemetry?.modelBreakdown || [], {
              displaySettings,
            });
            const baseName = buildConsumptionExportBaseName(cons, latestSlice?.range || 'custom');
            void exportBinaryFileWithFeedback(sanitizeExportFilename(baseName, 'xlsx'), bytes);
          },
        },
        {
          key: 'md',
          icon: 'copy',
          label: t('cons.exportMd'),
          title: t('cons.exportMdTip'),
          onSelect: () => {
            const cons = latestSlice?.telemetry?.consumption;
            if (!cons) return;
            const displaySettings = {
              modelDisplayMode: latestSlice?.modelDisplayMode,
              showUpstreamModel: latestSlice?.showUpstreamModel,
            };
            const md = buildConsumptionMarkdownReport(
              cons,
              latestSlice?.telemetry?.modelBreakdown || [],
              { displaySettings }
            );
            void copyTextWithFeedback(md, t('cons.exportMdDone'));
          },
        },
      ],
    });
    consExportMenu.refs.setHidden(true);

    const totalTokensLabel = h('span', { className: 'text-muted cons-matrix-text', text: t('cons.totalTokens') });
    const estCostLabel = h('span', { className: 'text-muted cons-matrix-text', text: t('cons.estCost') });
    const cacheHitRateLabel = h('span', { text: t('cons.cacheHitRate') });
    const newInputLabel = h('span', { text: t('cons.newInput') });
    const cacheReadLabel = h('span', { text: t('cons.cacheRead') });
    const outputUsageLabel = h('span', { text: t('cons.outputUsage') });

    const unifiedMatrixEl = h('div', { className: 'cons-box cons-unified-matrix' }, [
      h('div', { className: 'cons-split-3' }, [
        h('div', { className: 'cons-col' }, [
          totalTokensLabel,
          h('div', { className: 'cons-baseline' }, [heroTotalTokens, heroTotalCalls]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          estCostLabel,
          h('div', { className: 'cons-baseline' }, [heroCostUsd, heroCostCny]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          h('span', { className: 'legend-left cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-cached' }),
            cacheHitRateLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [cacheHitPctEl, cacheTokensEl]),
        ]),
      ]),
      h('div', { className: 'cons-split-3 cons-matrix-bottom' }, [
        h('div', { className: 'cons-col' }, [
          h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-input' }),
            newInputLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [inputMainTokens, inputSharePct]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-cached' }),
            cacheReadLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [cacheMainTokens, cacheSharePct]),
        ]),
        h('div', { className: 'cons-col is-bordered-col' }, [
          h('span', { className: 'legend-left text-muted cons-matrix-text' }, [
            h('span', { className: 'dot-swatch seg-output' }),
            outputUsageLabel,
          ]),
          h('div', { className: 'cons-baseline' }, [outputMainTokens, outputSharePct]),
        ]),
      ]),
    ]);

    const overviewPanel = h('section', { className: 'panel' }, [
      h('div', { className: 'panel-header cons-overview-head' }, [
        h('span', { className: 'panel-title cons-overview-title' }, [
          dateSpanBadge,
          cyclePoolSelect.el,
        ]),
        h('div', { className: 'cons-overview-controls' }, [
          timeFilterSwitch.el,
          consExportMenu.el,
        ]),
      ]),
      customRangeBar,
      unifiedMatrixEl,
      overviewSegBar.el,
    ]);

    const usageTrendCard = createUsageTrendCard({
      initialRangeBadgeText: t('cons.rangeCustom'),
      initialHintText: t('cons.trendPointsHintDaily', { points: 0 }),
      includeHeatmapAll: true,
      onSelectSlot: (slot) => {
        if (slot && Number(slot.startMs) > 0 && Number(slot.endMs) > Number(slot.startMs)) {
          const minMs = floorToStartOfMinuteMs(slot.startMs);
          const maxMs = ceilToEndOfMinuteMs(slot.endMs);
          draftStartMs = minMs;
          draftEndMs = maxMs;
          hasUncommittedCustomDraft = false;
          userManuallySelectedRange = true;
          syncRangePickers();
          selectConsumptionTimeRange('custom', {
            customStartMs: minMs,
            customEndMs: maxMs,
          });
        }
      },
    });
    const trendPanel = usageTrendCard.el;
    const trendChart = usageTrendCard.trendChart;

    const consumptionViewModel = createConsumptionViewModel();

    // =========================================================================
    // 3. Bottom Section: Multi-Task Concurrent Tiled Step Details
    // =========================================================================
    const tasksSectionTitleEl = h('span', { className: 'panel-title', text: t('dash.tasksSectionTitle') });
    const tasksSectionMetaEl = h('span', { className: 'panel-meta text-mono', text: '' });
    const tasksEmptyEl = h('div', { className: 'dash-tasks-empty text-muted', text: t('dash.tasksEmpty'), hidden: true });
    const tasksListEl = h('div', { className: 'dash-tasks-list' });
    const idleShowMoreBtn = h('button', {
      type: 'button',
      className: 'btn-ghost-sm dash-idle-more-btn',
      hidden: true,
      onClick: () => {
        visibleIdleLimit += INITIAL_IDLE_TASK_LIMIT;
        if (latestSlice) renderTasksSection(latestSlice);
      },
    });

    const tasksSectionEl = h('section', { className: 'panel dash-tasks-section' }, [
      h('div', { className: 'panel-header dash-tasks-head' }, [
        tasksSectionTitleEl,
        tasksSectionMetaEl,
      ]),
      tasksEmptyEl,
      tasksListEl,
      idleShowMoreBtn,
    ]);

    let visibleIdleLimit = INITIAL_IDLE_TASK_LIMIT;
    /** @type {Map<string, { expanded: boolean, page: number }>} */
    const taskUiState = new Map();
    /** @type {Map<string, { steps: object[], hasSubagents: boolean, stats: object|null, fetchedAtMs: number, stepCountSig: number, loading: boolean }>} */
    const taskStepsCache = new Map();
    /** @type {Map<string, object>} */
    const taskCardInstances = new Map();
    let destroyed = false;

    function getTaskState(cidKey) {
      let st = taskUiState.get(cidKey);
      if (!st) {
        st = { expanded: false, page: 1 };
        taskUiState.set(cidKey, st);
      }
      return st;
    }

    function ensureTaskStepsLoaded(cid, { isRunning = false, stepCountSig = 0 } = {}) {
      const cidKey = String(cid || '').toLowerCase();
      if (!cidKey) return;
      const existing = taskStepsCache.get(cidKey);
      const now = Date.now();
      if (existing?.loading) return;
      if (existing && existing.fetchedAtMs > 0) {
        const countChanged = stepCountSig > 0 && existing.stepCountSig !== stepCountSig;
        if (!isRunning && !countChanged) return;
        if (isRunning && !countChanged && now - existing.fetchedAtMs < TASK_STEPS_REFRESH_MS) {
          return;
        }
      }
      const prevSteps = existing?.steps || [];
      taskStepsCache.set(cidKey, {
        steps: prevSteps,
        hasSubagents: existing?.hasSubagents || false,
        stats: existing?.stats || null,
        fetchedAtMs: existing?.fetchedAtMs || 0,
        stepCountSig,
        loading: true,
      });
      void fetchTaskStepsSnapshot(cid).then((activeConv) => {
        if (destroyed) return;
        if (activeConv) {
          const extracted = extractConversationStepsAndStats(activeConv);
          taskStepsCache.set(cidKey, {
            steps: extracted.steps,
            hasSubagents: extracted.hasSubagents,
            stats: extracted.stats,
            fetchedAtMs: Date.now(),
            stepCountSig: Math.max(stepCountSig, extracted.steps.length),
            loading: false,
          });
        } else {
          const cur = taskStepsCache.get(cidKey);
          if (cur) {
            cur.loading = false;
            cur.fetchedAtMs = Date.now();
          }
        }
        if (getVisibleMonitorView() === 'dashboard' && latestSlice) {
          renderTasksSection(latestSlice);
        }
      });
    }

    function createTaskCardInstance(cidKey, cascadeId) {
      const statusDotEl = h('span', { className: 'dash-task-dot' });
      const titleEl = h('span', { className: 'dash-task-title' });
      const statusBadgeEl = h('span', { className: 'dash-task-status-badge' });
      const toggleChevron = createSvgIcon('chevron-down', { size: 12 });
      const toggleLabelEl = h('span', { className: 'dash-task-toggle-label' });
      const toggleBtn = h(
        'button',
        {
          type: 'button',
          className: 'btn-ghost-sm dash-task-toggle-btn',
          onClick: (e) => {
            e?.stopPropagation?.();
            const st = getTaskState(cidKey);
            st.expanded = !st.expanded;
            if (st.expanded) st.page = 1;
            if (latestSlice) renderTasksSection(latestSlice);
          },
        },
        [toggleLabelEl, toggleChevron]
      );

      const statTokensEl = h('span', { className: 'dash-task-stat text-mono' });
      const statCallsEl = h('span', { className: 'dash-task-stat text-mono' });
      const statCacheEl = h('span', { className: 'dash-task-stat text-mono' });
      const statCostEl = h('span', { className: 'dash-task-stat is-cost text-mono' });

      const statsRowEl = h('div', { className: 'dash-task-stats-row' }, [
        statTokensEl,
        statCallsEl,
        statCacheEl,
        statCostEl,
      ]);

      const headerEl = h(
        'div',
        {
          className: 'dash-task-header',
          onClick: () => {
            const st = getTaskState(cidKey);
            st.expanded = !st.expanded;
            if (st.expanded) st.page = 1;
            if (latestSlice) renderTasksSection(latestSlice);
          },
        },
        [
          h('div', { className: 'dash-task-head-top' }, [
            h('div', { className: 'dash-task-title-group' }, [
              statusDotEl,
              titleEl,
              statusBadgeEl,
            ]),
            toggleBtn,
          ]),
          statsRowEl,
        ]
      );

      const stepTableWidget = StepTableWidget({
        standalone: true,
        interactiveBadges: false,
      });

      const emptyStepsHintEl = h('div', {
        className: 'dash-task-steps-hint text-muted',
        hidden: true,
      });

      const footerHintEl = h('span', { className: 'dash-task-footer-hint text-muted text-mono' });
      const expandMoreBtn = h('button', {
        type: 'button',
        className: 'btn-ghost-sm dash-task-more-btn',
        hidden: true,
        onClick: () => {
          const st = getTaskState(cidKey);
          st.expanded = true;
          st.page = 1;
          if (latestSlice) renderTasksSection(latestSlice);
        },
      });
      const prevPageBtn = h(
        'button',
        {
          type: 'button',
          className: 'btn-ghost-sm dash-page-btn',
          onClick: () => {
            const st = getTaskState(cidKey);
            if (st.page > 1) {
              st.page -= 1;
              if (latestSlice) renderTasksSection(latestSlice);
            }
          },
        },
        [createSvgIcon('chevron-left', { size: 11 }), h('span', { text: t('dash.pagePrev') })]
      );
      const pageIndicatorEl = h('span', { className: 'dash-page-indicator text-mono text-muted' });
      const nextPageBtn = h(
        'button',
        {
          type: 'button',
          className: 'btn-ghost-sm dash-page-btn',
          onClick: () => {
            const st = getTaskState(cidKey);
            st.page += 1;
            if (latestSlice) renderTasksSection(latestSlice);
          },
        },
        [h('span', { text: t('dash.pageNext') }), createSvgIcon('chevron-right', { size: 11 })]
      );
      const pagerEl = h('div', { className: 'dash-task-pager', hidden: true }, [
        prevPageBtn,
        pageIndicatorEl,
        nextPageBtn,
      ]);

      const footerEl = h('div', { className: 'dash-task-footer', hidden: true }, [
        footerHintEl,
        expandMoreBtn,
        pagerEl,
      ]);

      const bodyEl = h('div', { className: 'dash-task-body', hidden: true }, [
        emptyStepsHintEl,
        stepTableWidget.el,
        footerEl,
      ]);

      const cardEl = h('article', { className: 'dash-task-card', 'data-cascade-id': cascadeId }, [
        headerEl,
        bodyEl,
      ]);

      return {
        cidKey,
        cascadeId,
        el: cardEl,
        statusDotEl,
        titleEl,
        statusBadgeEl,
        toggleChevron,
        toggleLabelEl,
        toggleBtn,
        statTokensEl,
        statCallsEl,
        statCacheEl,
        statCostEl,
        stepTableWidget,
        emptyStepsHintEl,
        footerEl,
        footerHintEl,
        expandMoreBtn,
        pagerEl,
        prevPageBtn,
        pageIndicatorEl,
        nextPageBtn,
        bodyEl,
        destroy() {
          stepTableWidget.destroy();
          cardEl.remove();
        },
      };
    }

    function renderTasksSection(slice) {
      const telemetry = slice?.telemetry;
      const settings = telemetry?.settings || {};
      const locale = getEffectiveLocale();
      const activeConv = telemetry?.activeConversation || null;
      const activeCidKey = String(activeConv?.cascadeId || '').toLowerCase();

      // Seed active conversation's live steps into cache immediately
      if (activeCidKey && activeConv) {
        const extracted = extractConversationStepsAndStats(activeConv);
        if (extracted.steps.length > 0 || !taskStepsCache.has(activeCidKey)) {
          taskStepsCache.set(activeCidKey, {
            steps: extracted.steps,
            hasSubagents: extracted.hasSubagents,
            stats: extracted.stats,
            fetchedAtMs: Date.now(),
            stepCountSig: extracted.steps.length,
            loading: false,
          });
        }
      }

      const rawRunning = Array.isArray(telemetry?.runningConversations)
        ? telemetry.runningConversations
        : [];
      const rawConvs = Array.isArray(telemetry?.conversations) ? telemetry.conversations : [];

      const runningList = [];
      const seenIds = new Set();

      for (const item of rawRunning) {
        const cid = String(item?.cascadeId || '').trim();
        const key = cid.toLowerCase();
        if (!key || seenIds.has(key)) continue;
        seenIds.add(key);
        runningList.push({ ...item, cascadeId: cid, cidKey: key, isRunning: true });
      }
      for (const item of rawConvs) {
        const cid = String(item?.cascadeId || '').trim();
        const key = cid.toLowerCase();
        if (!key || seenIds.has(key)) continue;
        if (item.isRunning || item.status === 'CASCADE_RUN_STATUS_RUNNING') {
          seenIds.add(key);
          runningList.push({ ...item, cascadeId: cid, cidKey: key, isRunning: true });
        }
      }

      const idleList = [];
      for (const item of rawConvs) {
        const cid = String(item?.cascadeId || '').trim();
        const key = cid.toLowerCase();
        if (!key || seenIds.has(key)) continue;
        seenIds.add(key);
        idleList.push({ ...item, cascadeId: cid, cidKey: key, isRunning: false });
      }

      const metaParts = [];
      if (runningList.length > 0) {
        metaParts.push(t('dash.tasksRunningCount', { count: runningList.length }));
      }
      if (idleList.length > 0) {
        metaParts.push(t('dash.tasksIdleCount', { count: idleList.length }));
      }
      patchText(tasksSectionMetaEl, metaParts.join(' · '));

      const visibleIdle = idleList.slice(0, visibleIdleLimit);
      const remainingIdle = Math.max(0, idleList.length - visibleIdle.length);
      const displayTasks = [...runningList, ...visibleIdle];

      patchAttr(tasksEmptyEl, 'hidden', displayTasks.length > 0);
      patchAttr(idleShowMoreBtn, 'hidden', remainingIdle <= 0);
      if (remainingIdle > 0) {
        patchText(idleShowMoreBtn, t('dash.idleShowMore', { count: remainingIdle }));
      }

      const colKeys = normalizeClientStepColumns(settings.stepTableColumns);
      const displaySettings = {
        modelDisplayMode: normalizeModelDisplayMode(
          settings.modelDisplayMode,
          settings.showUpstreamModel
        ),
        showUpstreamModel: Boolean(settings.showUpstreamModel),
        metricStageRules: settings.metricStageRules,
        stepColumnConfigs: settings.stepColumnConfigs,
      };
      const fontScale = normalizeClientFontScale(settings.fontScale);

      const activeCardKeys = new Set();
      const orderedEls = [];

      for (const task of displayTasks) {
        const { cidKey, cascadeId, isRunning } = task;
        activeCardKeys.add(cidKey);
        let card = taskCardInstances.get(cidKey);
        if (!card) {
          card = createTaskCardInstance(cidKey, cascadeId);
          taskCardInstances.set(cidKey, card);
        }
        orderedEls.push(card.el);

        const uiState = getTaskState(cidKey);
        const expanded = uiState.expanded;
        const cached = taskStepsCache.get(cidKey) || null;
        const knownStepCount = Number(
          task.totalStepCount ?? task.stepCount ?? task.stepCalls ?? 0
        );

        // Fetch steps on demand for running tasks (always visible) or expanded idle tasks
        if ((isRunning || expanded) && cidKey !== activeCidKey) {
          ensureTaskStepsLoaded(cascadeId, {
            isRunning,
            stepCountSig: knownStepCount,
          });
        }

        const cachedAfter = taskStepsCache.get(cidKey) || cached;
        const steps = cachedAfter?.steps || [];
        const loadedStats = cachedAfter?.stats || null;

        // Start-to-now usage stats (prefer quickStats from backend; fall back to loaded snapshot)
        const totalTokens = Number(task.totalTokens ?? loadedStats?.totalTokens ?? 0);
        const stepCalls = Number(
          task.stepCalls ?? loadedStats?.stepCalls ?? task.totalStepCount ?? task.stepCount ?? steps.length
        );
        const cacheHitPct =
          task.cacheHitPct != null
            ? Number(task.cacheHitPct)
            : loadedStats?.cacheHitPct != null
              ? Number(loadedStats.cacheHitPct)
              : null;
        const sessionCostUsd =
          task.sessionCostUsd != null
            ? Number(task.sessionCostUsd)
            : loadedStats?.sessionCostUsd != null
              ? Number(loadedStats.sessionCostUsd)
              : null;

        patchClasses(card.el, {
          'is-running': isRunning,
          'is-idle': !isRunning,
          'is-expanded': expanded,
        });
        patchText(card.titleEl, task.title || cascadeId.slice(0, 8));
        patchAttr(card.titleEl, 'title', task.title || cascadeId);
        patchText(
          card.statusBadgeEl,
          isRunning ? t('dash.taskStatusRunning') : t('dash.taskStatusIdle')
        );
        patchClasses(card.statusBadgeEl, {
          'is-running': isRunning,
          'is-idle': !isRunning,
        });

        patchText(card.statTokensEl, t('dash.taskStatTokens', { tokens: formatTokensPrecise(totalTokens) }));
        patchText(card.statCallsEl, t('dash.taskStatCalls', { calls: stepCalls }));
        patchText(
          card.statCacheEl,
          t('dash.taskStatCache', {
            pct: cacheHitPct != null ? formatPctNumber(cacheHitPct, { withSymbol: true }) : '--%',
          })
        );
        patchText(
          card.statCostEl,
          sessionCostUsd != null ? formatUsd(sessionCostUsd) : '--'
        );

        const toggleText = isRunning
          ? expanded
            ? t('dash.taskCollapsePreview')
            : t('dash.taskExpandMore', { total: Math.max(stepCalls, steps.length) })
          : expanded
            ? t('dash.taskCollapse')
            : t('dash.taskExpandIdle');
        patchText(card.toggleLabelEl, toggleText);
        patchClasses(card.toggleBtn, { 'is-open': expanded });

        const showBody = isRunning || expanded;
        patchAttr(card.bodyEl, 'hidden', !showBody);

        if (showBody) {
          const isLoading = Boolean(cachedAfter?.loading && steps.length === 0);
          const pageResult = paginateTaskSteps(steps, {
            isRunning,
            expanded,
            page: uiState.page,
            previewLimit: RUNNING_PREVIEW_LIMIT,
            pageSize: TASK_PAGE_SIZE,
          });
          uiState.page = pageResult.page;

          if (isLoading) {
            patchAttr(card.emptyStepsHintEl, 'hidden', false);
            patchText(card.emptyStepsHintEl, t('dash.taskLoadingSteps'));
            patchAttr(card.stepTableWidget.el, 'hidden', true);
            patchAttr(card.footerEl, 'hidden', true);
          } else if (pageResult.visibleSteps.length === 0) {
            patchAttr(card.emptyStepsHintEl, 'hidden', false);
            patchText(card.emptyStepsHintEl, t('dash.taskNoSteps'));
            patchAttr(card.stepTableWidget.el, 'hidden', true);
            patchAttr(card.footerEl, 'hidden', true);
          } else {
            patchAttr(card.emptyStepsHintEl, 'hidden', true);
            patchAttr(card.stepTableWidget.el, 'hidden', false);

            card.stepTableWidget.refs.renderStepTable(
              pageResult.visibleSteps,
              cascadeId,
              colKeys,
              locale,
              {
                effectiveScopes: ['all'],
                hasSubagents: Boolean(cachedAfter?.hasSubagents || Number(task.subagentCount || 0) > 0),
                isMergedMultiAgents: Boolean(cachedAfter?.hasSubagents || Number(task.subagentCount || 0) > 0),
                showStepTurnRail: settings.showStepTurnRail === true,
                showStepAgentBadge: settings.showStepAgentBadge !== false,
                showStepSpeedColor: settings.showStepSpeedColor === true,
                showStepSafetyReview: settings.showStepSafetyReview === true,
                stepTokenComboFormat: normalizeClientStepTokenComboFormat(
                  settings.stepTokenComboFormat
                ),
                displaySettings,
                allConversationSteps: steps,
                allowNewRowFade: false,
                fontScale,
              }
            );

            if (pageResult.isPreview) {
              patchAttr(card.footerEl, 'hidden', !pageResult.hasMore && pageResult.totalCount <= RUNNING_PREVIEW_LIMIT);
              patchAttr(card.pagerEl, 'hidden', true);
              patchAttr(card.expandMoreBtn, 'hidden', !pageResult.hasMore);
              if (pageResult.hasMore) {
                patchText(
                  card.footerHintEl,
                  t('dash.runningPreviewHint', {
                    shown: pageResult.visibleSteps.length,
                    total: pageResult.totalCount,
                  })
                );
                patchText(
                  card.expandMoreBtn,
                  t('dash.taskExpandMore', { total: pageResult.totalCount })
                );
              }
            } else {
              const showPager = pageResult.totalPages > 1 || pageResult.totalCount > TASK_PAGE_SIZE;
              patchAttr(card.footerEl, 'hidden', !showPager);
              patchAttr(card.expandMoreBtn, 'hidden', true);
              patchAttr(card.pagerEl, 'hidden', !showPager);
              patchText(card.footerHintEl, '');
              if (showPager) {
                patchText(
                  card.pageIndicatorEl,
                  t('dash.pageIndicator', {
                    page: pageResult.page,
                    total: pageResult.totalPages,
                    count: pageResult.totalCount,
                  })
                );
                patchAttr(card.prevPageBtn, 'disabled', pageResult.page <= 1);
                patchAttr(card.nextPageBtn, 'disabled', pageResult.page >= pageResult.totalPages);
              }
            }
          }
        }
      }

      // Clean up removed task cards
      for (const [key, inst] of taskCardInstances.entries()) {
        if (!activeCardKeys.has(key)) {
          inst.destroy();
          taskCardInstances.delete(key);
        }
      }

      // Reconcile DOM order in-place without rebuilding existing cards
      for (let i = 0; i < orderedEls.length; i += 1) {
        const target = orderedEls[i];
        const current = tasksListEl.children[i] || null;
        if (current !== target) {
          tasksListEl.insertBefore(target, current);
        }
      }

      viewScrollbar.refresh();
    }

    const bottomPillNav = TopLongPillNav({
      modelValue: uiStore.getState().activeView,
      items: getViewTabs(),
      onUpdateModelValue: (nextView) => {
        uiStore.setState({ activeView: nextView });
      },
    });
    const bottomNavPanel = h('div', { className: 'dash-bottom-nav-wrap' }, [bottomPillNav.el]);

    function syncBottomNavTabs(telemetry) {
      const uiSt = uiStore.getState();
      const { scopedConv } = resolveScopedConversation(
        telemetry,
        'all',
        uiSt.ctxInspectorAgentId
      );
      const stepCount = scopedConv?.stepCount ?? 0;
      bottomPillNav.setProps({
        modelValue: uiSt.activeView,
        items: getViewTabs().map((tabItem) =>
          tabItem.value === 'steps'
            ? { ...tabItem, badge: stepCount > 0 ? stepCount : '' }
            : tabItem
        ),
      });
    }

    // =========================================================================
    // 4. Layout Assembly & Render Pipeline
    // =========================================================================
    const scrollInner = h('div', { className: 'dash-content-stack' }, [
      recentTasksPanel,
      overviewPanel,
      trendPanel,
      tasksSectionEl,
      bottomNavPanel,
    ]);

    const viewScrollbar = CustomScrollbar({
      contentEl: scrollInner,
      className: 'view-pane',
    });

    const rootEl = h('div', { className: 'dash-view-stage' }, [capsulePanel, viewScrollbar.el]);

    let latestSlice = null;
    let isDirty = false;
    let prefetchedOnCurrentVisit = false;

    function renderCapsuleSection(data) {
      const settings = data?.settings || {};
      const multiMode = normalizeClientTopbarMultiSessionMode(
        settings.topbarMultiSessionMode,
        settings.showTopbarMultiSession
      );
      const slotKeys = normalizeClientTopbarSlots(settings.topbarCapsuleSlots);

      if (!data) {
        const showMulti = isClientTopbarMultiSessionVisible(multiMode, 0);
        patchAttr(multiBtn, 'hidden', !showMulti);
        patchClasses(multiBtn, {
          'is-running': false,
          'is-waiting': false,
          'is-compact-count': false,
          'is-dot-only': false,
        });
        patchCapsuleOdometerText(multiLabel, t('capsule.multiZero'), { resetKey: 'multi' });
        syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, { hasTelemetry: false, settings });
        return;
      }

      const { agents, scopedConv, ctxAgent, aggregated } = resolveScopedConversation(
        data,
        'all',
        resolveOverlayCtxInspectorAgentId(data, 'auto')
      );
      const slotCtx = buildCapsuleSlotContext(data, { scopedConv, ctxAgent, aggregated });
      const { runningCount, hasWaiting, multiStyle, multiBtnText } = resolveMultiSessionCapsuleState(
        data,
        {
          agents,
          aggregated,
          contextUsedPct: slotCtx.usedPct,
        }
      );

      const showMulti = isClientTopbarMultiSessionVisible(multiMode, runningCount);
      patchAttr(multiBtn, 'hidden', !showMulti);
      patchClasses(multiBtn, {
        'is-running': runningCount > 0 && !hasWaiting,
        'is-waiting': runningCount > 0 && hasWaiting,
        'is-compact-count': multiStyle === 'compact_count',
        'is-dot-only': multiStyle === 'dot_only',
      });
      if (multiStyle !== 'dot_only') {
        patchCapsuleOdometerText(multiLabel, multiBtnText, { resetKey: `multi:${multiStyle}` });
      }
      syncCapsuleSlotNodes(capsuleSlots, capsuleSeps, slotKeys, slotCtx);
    }

    function renderConsumptionSection(slice) {
      const telemetry = slice.telemetry;
      const cons = telemetry?.consumption || {};
      const rangeInfo = cons.selectedRange || {};

      // Auto-initialize default range to Custom = current weekly billing cycle
      if (telemetry && !userManuallySelectedRange) {
        const hasOfficialReset = Boolean(resolveWeeklyResetIsoTime(telemetry.quotas));
        if (!didInitBillingCycle || (hasOfficialReset && !didInitOfficialBillingCycle)) {
          applyBillingCycleDefault(telemetry.quotas, { markUserSelected: false });
          return;
        }
      }

      timeFilterSwitch.setValue(slice.range);
      patchAttr(customRangeBar, 'hidden', slice.range !== 'custom');
      if (!hasUncommittedCustomDraft) {
        draftStartMs = slice.customStartMs;
        draftEndMs = slice.customEndMs;
        syncRangePickers();
      }

      const isCustomWeeklyMode =
        slice.weeklyLimitMode === 'custom_tokens' || slice.weeklyLimitMode === 'custom_cost';
      const cyclePoolOptions =
        slice.range === 'cycle'
          ? buildCyclePoolSelectOptions(telemetry?.quotas?.pools, isCustomWeeklyMode)
          : [];
      const activePoolFilter = slice.range === 'cycle' ? slice.cyclePool || 'all' : 'all';
      const showCyclePoolSelect = slice.range === 'cycle' && cyclePoolOptions.length > 2;
      if (!showCyclePoolSelect) {
        cyclePoolSelect.close?.();
        patchAttr(cyclePoolSelect.el, 'hidden', true);
      } else {
        cyclePoolSelect.setProps({
          modelValue: activePoolFilter,
          options: cyclePoolOptions,
        });
        patchAttr(cyclePoolSelect.el, 'hidden', false);
      }

      const payloadPool = rangeInfo.key === 'cycle' ? rangeInfo.pool || 'all' : 'all';
      if (
        (rangeInfo.key && slice.range && rangeInfo.key !== slice.range) ||
        (slice.range === 'cycle' && rangeInfo.pool && payloadPool !== activePoolFilter)
      ) {
        return;
      }

      const dateSpan = formatDateSpanBadge(rangeInfo.startMs, rangeInfo.endMs);
      const preset =
        slice.range !== 'custom' &&
        !(slice.range === 'cycle' && activePoolFilter !== 'all') &&
        cons.presets?.[slice.range]
          ? cons.presets[slice.range]
          : null;
      const acct = cons.account || preset?.account || {};

      patchText(dateSpanBadge, dateSpan);
      patchAttr(
        dateSpanBadge,
        'title',
        slice.range === 'cycle'
          ? formatCycleMinuteSpanTip(
              rangeInfo.startMs,
              rangeInfo.endMs,
              Boolean(rangeInfo.isFallbackWeek)
            )
          : null
      );

      const totalTokens = Number(acct.totalTokens || 0);
      const inputTokens = Number(acct.inputTokens || 0);
      const cacheTokens = Number(acct.cacheReadTokens || 0);
      const outputTokens = Number(acct.outputTokens || 0);
      const responseTokens = Number(acct.responseTokens || 0);
      const thinkingTokens = Number(acct.thinkingTokens || 0);
      const costUsd = Number(acct.costUsd || 0);

      patchText(heroTotalTokens, formatTokensPrecise(totalTokens));
      patchText(heroTotalCalls, t('cons.callsCount', { calls: acct.calls || 0 }));
      patchText(heroCostUsd, formatUsd(costUsd));
      const heroSecondaryCost = formatSecondaryCostApprox(costUsd, {
        displayCurrency: slice.displayCurrency,
        locale: i18nStore.getState().locale,
        fxStatus: telemetry?.fxStatus || null,
      });
      patchText(heroCostCny, heroSecondaryCost);
      patchAttr(heroCostCny, 'hidden', !heroSecondaryCost);
      patchAttr(
        heroCostCny,
        'title',
        heroSecondaryCost
          ? formatFxRateCaption({
              displayCurrency: slice.displayCurrency,
              locale: i18nStore.getState().locale,
              fxStatus: telemetry?.fxStatus || null,
            })
          : null
      );

      patchText(cacheHitPctEl, formatPctNumber(acct.cacheHitPct ?? 0, { withSymbol: true }));
      patchText(
        cacheTokensEl,
        t('cons.cacheHitTokens', { tokens: formatTokensPrecise(cacheTokens) })
      );

      let inPct = 0;
      let cachePct = 0;
      let outPct = 0;
      if (totalTokens > 0) {
        const scaled = scaleBucketsExact(
          { in: inputTokens, cache: cacheTokens, out: outputTokens },
          ['in', 'cache', 'out'],
          1000
        );
        inPct = +(scaled.in / 10).toFixed(1);
        cachePct = +(scaled.cache / 10).toFixed(1);
        outPct = +(scaled.out / 10).toFixed(1);
      }

      patchText(inputSharePct, `${inPct}%`);
      patchText(inputMainTokens, formatTokensPrecise(inputTokens));
      patchText(cacheSharePct, `${cachePct}%`);
      patchText(cacheMainTokens, formatTokensPrecise(cacheTokens));
      patchText(outputSharePct, `${outPct}%`);
      patchText(outputMainTokens, formatTokensPrecise(outputTokens));
      consExportMenu.refs.setHidden(!(totalTokens > 0 || Number(acct.calls || 0) > 0));

      overviewSegBar.update({
        inputTokens,
        cacheReadTokens: cacheTokens,
        responseTokens,
        thinkingTokens,
      });

      const model = consumptionViewModel.prepare(
        {
          modelBreakdown: telemetry?.modelBreakdown,
          modelDisplayMode: slice.modelDisplayMode,
          showUpstreamModel: slice.showUpstreamModel,
        },
        cons,
        'tokens',
        i18nStore.getState().locale
      );
      const { rawTrendSeries, trendMergedByIdx, modelColorMap } = model;

      const rangeBadgeText =
        slice.range === 'cycle'
          ? `${
              rangeInfo.isFallbackWeek || isCustomWeeklyMode
                ? t('cons.cycleFallbackWeek')
                : t('cons.currentCycle')
            }${
              activePoolFilter && activePoolFilter !== 'all'
                ? ` · ${formatQuotaPoolLabel(rangeInfo.poolLabel || activePoolFilter)}`
                : ''
            }`
          : getEffectiveLocale() !== 'zh-CN'
            ? getDashboardTimeRangeOptions().find((o) => o.value === slice.range)?.label ||
              t('cons.allTime')
            : preset?.label || rangeInfo.label || t('cons.allTime');

      const buildTrendModelSegments = (mergedSlotModels) =>
        partitionModelSegments(mergedSlotModels, modelColorMap, {
          maxMain: 5,
          minSharePct: 1.5,
        });
      const enrichedTrendSeries = rawTrendSeries.map((slot, idx) => {
        const mergedSlotModels = trendMergedByIdx[idx];
        if (!mergedSlotModels || mergedSlotModels.length === 0) return slot;
        return {
          ...slot,
          mergedModels: mergedSlotModels,
          modelSegments: buildTrendModelSegments(mergedSlotModels),
        };
      });
      usageTrendCard.update({
        rangeBadgeText,
        rawTrendSeries,
        enrichedTrendSeries,
        buildTrendModelSegments,
        quotaEfficiency: cons.quotaEfficiency || null,
        displayCurrency: slice.displayCurrency,
        fxStatus: telemetry?.fxStatus || null,
        locale: i18nStore.getState().locale,
        hasUsage: totalTokens > 0 || Number(acct.calls || 0) > 0,
      });
    }

    function renderAll(slice) {
      if (!slice) return;
      renderCapsuleSection(slice.telemetry);
      renderRecentTasksSection(slice.telemetry);
      renderConsumptionSection(slice);
      renderTasksSection(slice);
      syncBottomNavTabs(slice.telemetry);
      viewScrollbar.refresh();
    }

    const unsubTelemetry = telemetryStore.subscribe(
      (st) => ({
        telemetry: st.telemetry,
        range: st.selectedTimeRange,
        cyclePool: st.selectedCyclePool || 'all',
        customStartMs: st.customStartMs,
        customEndMs: st.customEndMs,
        weeklyLimitMode: st.telemetry?.settings?.weeklyLimitMode,
        modelDisplayMode: normalizeModelDisplayMode(
          st.telemetry?.settings?.modelDisplayMode,
          st.telemetry?.settings?.showUpstreamModel
        ),
        showUpstreamModel: Boolean(st.telemetry?.settings?.showUpstreamModel),
        displayCurrency: normalizeDisplayCurrency(st.telemetry?.settings?.displayCurrency),
      }),
      (slice) => {
        latestSlice = slice;
        if (getVisibleMonitorView() !== 'dashboard') {
          isDirty = true;
          return;
        }
        isDirty = false;
        renderAll(slice);
        if (!prefetchedOnCurrentVisit && Number(slice?.telemetry?.consumption?.revision || 0) > 0) {
          prefetchedOnCurrentVisit = true;
          void prefetchConsumptionPresets();
        }
      }
    );

    const unsubView = uiStore.subscribe(getVisibleMonitorView, (activeView) => {
      bottomPillNav.setValue(activeView);
      if (activeView !== 'dashboard') {
        prefetchedOnCurrentVisit = false;
        return;
      }
      if (isDirty && latestSlice) {
        isDirty = false;
        renderAll(latestSlice);
      } else if (latestSlice?.telemetry && !didInitBillingCycle && !userManuallySelectedRange) {
        renderAll(latestSlice);
      }
      if (!prefetchedOnCurrentVisit && Number(latestSlice?.telemetry?.consumption?.revision || 0) > 0) {
        prefetchedOnCurrentVisit = true;
        void prefetchConsumptionPresets();
      }
    });

    function syncStaticLocaleLabels() {
      timeFilterSwitch.setProps({
        ariaLabel: t('cons.rangeAria'),
        options: getDashboardTimeRangeOptions(),
      });
      cyclePoolSelect.setProps({ ariaLabel: t('cons.cyclePoolAria') });
      patchText(applyCustomBtnLabel, t('cons.applyFilter'));
      patchText(billingCycleResetBtnLabel, t('dash.billingCycleReset'));
      patchAttr(billingCycleResetBtn, 'title', t('dash.billingCycleTip'));
      patchText(rangeToSpan, t('cons.rangeTo'));
      patchText(totalTokensLabel, t('cons.totalTokens'));
      patchText(estCostLabel, t('cons.estCost'));
      patchText(cacheHitRateLabel, t('cons.cacheHitRate'));
      patchText(newInputLabel, t('cons.newInput'));
      patchText(cacheReadLabel, t('cons.cacheRead'));
      patchText(outputUsageLabel, t('cons.outputUsage'));
      consExportMenu.refs.setAriaLabel(t('cons.exportMenuAria'));
      consExportMenu.refs.updateItemLabels({
        xlsx: { label: t('cons.exportXlsx'), title: t('cons.exportXlsxTip') },
        md: { label: t('cons.exportMd'), title: t('cons.exportMdTip') },
      });
      usageTrendCard.refreshLabels();
      patchText(tasksSectionTitleEl, t('dash.tasksSectionTitle'));
      patchText(tasksEmptyEl, t('dash.tasksEmpty'));
      patchText(recentTasksTitleEl, t('dash.recentTasksTitle'));
      patchText(recentTasksMetaEl, t('dash.recentTasksMeta'));
      patchText(recentTasksEmptyEl, t('dash.recentTasksEmpty'));
      patchAttr(recentRefreshBtn, 'aria-label', t('header.ariaRefresh'));
      syncBottomNavTabs(latestSlice?.telemetry || telemetryStore.getState().telemetry);
    }

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        syncStaticLocaleLabels();
        if (getVisibleMonitorView() === 'dashboard' && latestSlice) {
          isDirty = false;
          renderAll(latestSlice);
        } else {
          isDirty = true;
        }
      }
    );

    // Initial render if telemetry is already present at mount time
    if (getVisibleMonitorView() === 'dashboard') {
      const st = telemetryStore.getState();
      if (st.telemetry) {
        latestSlice = {
          telemetry: st.telemetry,
          range: st.selectedTimeRange,
          cyclePool: st.selectedCyclePool || 'all',
          customStartMs: st.customStartMs,
          customEndMs: st.customEndMs,
          weeklyLimitMode: st.telemetry?.settings?.weeklyLimitMode,
          modelDisplayMode: normalizeModelDisplayMode(
            st.telemetry?.settings?.modelDisplayMode,
            st.telemetry?.settings?.showUpstreamModel
          ),
          showUpstreamModel: Boolean(st.telemetry?.settings?.showUpstreamModel),
          displayCurrency: normalizeDisplayCurrency(st.telemetry?.settings?.displayCurrency),
        };
        renderAll(latestSlice);
      }
    }

    onCleanup(() => {
      destroyed = true;
      unsubTelemetry();
      unsubView();
      unsubI18n();
      for (const inst of taskCardInstances.values()) {
        inst.destroy();
      }
      taskCardInstances.clear();
      consExportMenu.destroy();
      cyclePoolSelect.destroy();
      usageTrendCard.destroy();
      bottomPillNav.destroy();
      timeFilterSwitch.destroy();
      startPicker.destroy();
      endPicker.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        viewScrollbar,
        capsulePanel,
        multiBtn,
        capsuleSlots,
        capsuleSeps,
        timeFilterSwitch,
        trendChart,
        tasksSectionEl,
        tasksListEl,
        taskCardInstances,
      },
    };
  },
});
