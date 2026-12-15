/**
 * @fileoverview Shared Usage Trend panel (`UsageTrendCard.js`) combining the interactive
 * SVG trend/heatmap chart, metric mode toggle (`Token` / `USD/1%` / `Tok/1%`), and the
 * time-aligned quota efficiency extension strip (`USD per 1%` & `Tokens per 1%`).
 */

import { h, patchAttr, patchText } from '../../core/domPatch.js';
import {
  formatPctNumber,
  formatQuotaPoolLabel,
  formatSecondaryCostApprox,
  formatTokensPrecise,
  formatUsd,
} from '../../core/formatters.js';
import { t } from '../../i18n/index.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import { createTrendAreaChart, HEATMAP_DAYS_THRESHOLD } from '../charts/TrendAreaChart.js';
import { createCumulativeQuotaCard } from './CumulativeQuotaCard.js';

function getHeatmapModeOptions(includeAll = true) {
  const opts = [
    { value: 'day', label: t('cons.hmModeDay') },
    { value: 'week', label: t('cons.hmModeWeek') },
    { value: 'month', label: t('cons.hmModeMonth') },
  ];
  if (includeAll) {
    opts.push({ value: 'all', label: t('cons.hmModeAll') });
  }
  return opts;
}

function getMetricModeOptions() {
  return [
    { value: 'tokens', label: t('cons.trendMetricTokens') },
    { value: 'usdPerPct', label: t('cons.trendMetricUsdPerPct') },
    { value: 'tokensPerPct', label: t('cons.trendMetricTokPerPct') },
  ];
}

function getEfficiencyWindowOptions() {
  return [
    { value: 'weekly', label: t('settings.account.winWeekly') },
    { value: '5h', label: t('settings.account.win5h') },
  ];
}

function hasValidWinEfficiency(win) {
  return Boolean(win && (win.usdPerPct != null || win.tokensPerPct != null));
}

function checkHasSlotEfficiency(slots, poolKey, winKey) {
  if (!Array.isArray(slots) || slots.length === 0) return false;
  for (let i = 0; i < slots.length; i++) {
    const pools = slots[i]?.quotaEfficiency?.pools;
    if (!pools || typeof pools !== 'object') continue;
    const pObj = poolKey && pools[poolKey] ? pools[poolKey] : pools[Object.keys(pools)[0]];
    if (!pObj) continue;
    const wObj = winKey === '5h' ? pObj.win5h || pObj.winWeekly : pObj.winWeekly || pObj.win5h;
    if (wObj && (wObj.usdPerPct != null || wObj.tokensPerPct != null)) {
      return true;
    }
  }
  return false;
}

export function createUsageTrendCard({
  initialRangeBadgeText = '',
  initialHintText = '',
  includeHeatmapAll = true,
  onSelectSlot = null,
  onSelectionChange = null,
} = {}) {
  let heatmapViewMode = 'day';
  let valueMode = 'tokens';
  let selectedEffPoolKey = '';
  let selectedEffWindow = '';
  let userSelectedEffWindow = false;
  let lastRenderState = null;

  const trendTitleSpan = h('span', { text: t('cons.trendTitle') });
  const trendRangeBadge = h('span', { className: 'cons-badge', text: initialRangeBadgeText });
  const trendGranularityHint = h('span', {
    className: 'cons-trend-hint text-muted text-mono cons-hover-hint',
    text: initialHintText,
  });

  const metricSwitch = SegmentedControl({
    ariaLabel: t('cons.trendMetricAria'),
    modelValue: valueMode,
    options: getMetricModeOptions(),
    onUpdateModelValue: (nextMode) => {
      if (!['tokens', 'usdPerPct', 'tokensPerPct'].includes(nextMode)) return;
      valueMode = nextMode;
      metricSwitch.setValue(nextMode);
      if (lastRenderState) {
        syncChartAndEfficiency(lastRenderState);
      }
    },
  });
  metricSwitch.el.classList.add('cons-trend-metric-switch');
  patchAttr(metricSwitch.el, 'hidden', true);

  const heatmapModeSwitch = SegmentedControl({
    ariaLabel: t('cons.hmModeAria'),
    modelValue: heatmapViewMode,
    options: getHeatmapModeOptions(includeHeatmapAll),
    onUpdateModelValue: (nextMode) => {
      if (!['day', 'week', 'month', 'all'].includes(nextMode)) return;
      heatmapViewMode = nextMode;
      heatmapModeSwitch.setValue(nextMode);
      trendChart.setHeatmapMode(nextMode);
    },
  });
  heatmapModeSwitch.el.classList.add('cons-hm-mode-switch');
  patchAttr(heatmapModeSwitch.el, 'hidden', true);

  const trendChart = createTrendAreaChart({ onSelectSlot });
  const overlayChart = createCumulativeQuotaCard({
    initialRangeBadgeText,
    embedded: true,
  });
  patchAttr(overlayChart.modeSwitchEl, 'hidden', true);
  patchAttr(overlayChart.ratioToggleBtn, 'hidden', true);

  // --- Quota Efficiency Extension Strip ---
  const effTitleEl = h('span', {
    className: 'cons-quota-eff-title',
    text: t('cons.quotaEffTitle'),
  });
  const effMetaBadge = h('span', {
    className: 'cons-badge text-mono',
    text: '',
    hidden: true,
  });

  const effPoolSelect = CustomSelect({
    className: 'cons-cycle-pool-select cons-quota-eff-pool-select',
    modelValue: '',
    options: [],
    onUpdateModelValue: (val) => {
      selectedEffPoolKey = String(val || '');
      onSelectionChange?.({ poolKey: selectedEffPoolKey, winKey: selectedEffWindow });
      if (lastRenderState) {
        syncChartAndEfficiency(lastRenderState);
      }
    },
  });
  patchAttr(effPoolSelect.el, 'hidden', true);

  const effWinSwitch = SegmentedControl({
    ariaLabel: t('settings.account.trendWinAria'),
    modelValue: 'weekly',
    options: getEfficiencyWindowOptions(),
    onUpdateModelValue: (val) => {
      selectedEffWindow = val === '5h' ? '5h' : 'weekly';
      userSelectedEffWindow = true;
      effWinSwitch.setValue(selectedEffWindow);
      onSelectionChange?.({ poolKey: selectedEffPoolKey, winKey: selectedEffWindow });
      if (lastRenderState) {
        syncChartAndEfficiency(lastRenderState);
      }
    },
  });
  effWinSwitch.el.classList.add('cons-hm-mode-switch');

  const usdLabelEl = h('span', {
    className: 'text-muted cons-matrix-text',
    text: t('cons.quotaEffUsdPerPct'),
  });
  const usdHeroEl = h('strong', { className: 'cons-hero-num text-mono', text: '--' });
  const usdSecEl = h('span', { className: 'text-muted text-mono cons-matrix-text', text: '', hidden: true });
  const usdSubEl = h('span', { className: 'text-muted text-mono cons-quota-eff-sub', text: '' });

  const tokLabelEl = h('span', {
    className: 'text-muted cons-matrix-text',
    text: t('cons.quotaEffTokPerPct'),
  });
  const tokHeroEl = h('strong', { className: 'cons-hero-num text-mono', text: '--' });
  const tokSubEl = h('span', { className: 'text-muted text-mono cons-quota-eff-sub', text: '' });

  const effSectionEl = h('div', { className: 'cons-quota-eff-section', hidden: true }, [
    h('div', { className: 'cons-quota-eff-head' }, [
      h('div', { className: 'cons-quota-eff-head-left' }, [effTitleEl, effMetaBadge]),
      h('div', { className: 'cons-quota-eff-head-right' }, [effPoolSelect.el, effWinSwitch.el]),
    ]),
    h('div', { className: 'cons-quota-eff-grid' }, [
      h('div', { className: 'cons-col' }, [
        usdLabelEl,
        h('div', { className: 'cons-baseline' }, [usdHeroEl, usdSecEl]),
        usdSubEl,
      ]),
      h('div', { className: 'cons-col' }, [
        tokLabelEl,
        h('div', { className: 'cons-baseline' }, [tokHeroEl]),
        tokSubEl,
      ]),
    ]),
  ]);

  const panelEl = h('section', { className: 'panel' }, [
    h('div', { className: 'panel-header cons-trend-head' }, [
      h('span', { className: 'panel-title' }, [trendTitleSpan, trendRangeBadge]),
      h('div', { className: 'cons-trend-head-right' }, [
        overlayChart.modeSwitchEl,
        overlayChart.ratioToggleBtn,
        metricSwitch.el,
        trendGranularityHint,
        heatmapModeSwitch.el,
      ]),
    ]),
    overlayChart.el,
    trendChart.el,
    effSectionEl,
  ]);

  function syncChartAndEfficiency(state) {
    const {
      enrichedTrendSeries,
      rawTrendSeries,
      buildTrendModelSegments,
      quotaEfficiency,
      displayCurrency,
      fxStatus,
      locale,
      hasUsage,
    } = state;

    const firstTrendSlot = rawTrendSeries[0] || null;
    const isMinuteTrend = firstTrendSlot?.granularity === 'minute';
    const isHourlyTrend =
      !isMinuteTrend &&
      (firstTrendSlot?.granularity === 'hour' ||
        (firstTrendSlot?.label || '').includes(':'));
    const isHeatmapTrend =
      !isMinuteTrend && !isHourlyTrend && rawTrendSeries.length > HEATMAP_DAYS_THRESHOLD;

    const pools = Array.isArray(quotaEfficiency?.pools) ? quotaEfficiency.pools : [];
    const showEffSection = pools.length > 0 || Boolean(hasUsage);
    patchAttr(effSectionEl, 'hidden', !showEffSection);

    if (pools.length > 0) {
      const matchedPool =
        pools.find((p) => p.poolKey === selectedEffPoolKey) ||
        pools.find((p) => p.poolKey === quotaEfficiency?.defaultPool) ||
        pools[0];
      selectedEffPoolKey = matchedPool?.poolKey || '';

      const showPoolSelect = pools.length > 1;
      if (showPoolSelect) {
        effPoolSelect.setProps({
          modelValue: selectedEffPoolKey,
          options: pools.map((p) => ({
            value: p.poolKey,
            label: formatQuotaPoolLabel(p.poolLabel || p.poolKey),
          })),
        });
        patchAttr(effPoolSelect.el, 'hidden', false);
      } else {
        effPoolSelect.close?.();
        patchAttr(effPoolSelect.el, 'hidden', true);
      }

      const has5h = Boolean(matchedPool?.win5h);
      const hasWk = Boolean(matchedPool?.winWeekly);
      if (!userSelectedEffWindow || (selectedEffWindow === '5h' && !has5h && hasWk) || (selectedEffWindow === 'weekly' && !hasWk && has5h)) {
        const preferred =
          quotaEfficiency?.defaultWindow === '5h' || quotaEfficiency?.defaultWindow === 'weekly'
            ? quotaEfficiency.defaultWindow
            : 'weekly';
        if (preferred === '5h' && (has5h || !hasWk)) selectedEffWindow = '5h';
        else if (preferred === 'weekly' && (hasWk || !has5h)) selectedEffWindow = 'weekly';
        else selectedEffWindow = hasWk ? 'weekly' : '5h';
      }
      effWinSwitch.setProps({
        modelValue: selectedEffWindow,
        options: getEfficiencyWindowOptions(),
      });
      patchAttr(effWinSwitch.el, 'hidden', !has5h && !hasWk);

      const activeWinObj =
        selectedEffWindow === '5h'
          ? matchedPool?.win5h || null
          : matchedPool?.winWeekly || null;
      const winValid = hasValidWinEfficiency(activeWinObj);
      const winLabel = t(
        selectedEffWindow === '5h' ? 'settings.account.win5h' : 'settings.account.winWeekly'
      );

      if (activeWinObj && Number(activeWinObj.consumedPct) > 0) {
        const baseMeta = t('cons.quotaEffConsumedMeta', {
          win: winLabel,
          pct: formatPctNumber(activeWinObj.consumedPct, { withSymbol: true }),
        });
        const covPct = Math.round(Number(activeWinObj.coverageRatio || 0) * 100);
        const fullMeta =
          covPct > 0 && covPct < 98
            ? `${baseMeta} · ${t('cons.quotaEffCoverageMeta', { pct: `${covPct}%` })}`
            : baseMeta;
        patchText(effMetaBadge, fullMeta);
        patchAttr(effMetaBadge, 'hidden', false);
      } else {
        patchAttr(effMetaBadge, 'hidden', true);
      }

      if (winValid && activeWinObj.usdPerPct != null) {
        patchText(
          usdHeroEl,
          formatUsd(activeWinObj.usdPerPct, { precise: activeWinObj.usdPerPct < 1 })
        );
        const secUsd = formatSecondaryCostApprox(activeWinObj.usdPerPct, {
          displayCurrency,
          locale,
          fxStatus,
        });
        patchText(usdSecEl, secUsd);
        patchAttr(usdSecEl, 'hidden', !secUsd);
        const fullUsdStr =
          activeWinObj.eqFullUsd != null ? formatUsd(activeWinObj.eqFullUsd) : '--';
        const matchedUsdStr = formatUsd(activeWinObj.matchedCostUsd, {
          precise: activeWinObj.matchedCostUsd > 0 && activeWinObj.matchedCostUsd < 0.1,
        });
        patchText(
          usdSubEl,
          t('cons.quotaEffUsdSub', { full: fullUsdStr, cost: matchedUsdStr })
        );
      } else {
        patchText(usdHeroEl, '--');
        patchAttr(usdSecEl, 'hidden', true);
        patchText(usdSubEl, t('cons.quotaEffInsufficient'));
      }

      if (winValid && activeWinObj.tokensPerPct != null) {
        patchText(tokHeroEl, formatTokensPrecise(activeWinObj.tokensPerPct));
        const fullTokStr =
          activeWinObj.eqFullTokens != null
            ? formatTokensPrecise(activeWinObj.eqFullTokens)
            : '--';
        patchText(
          tokSubEl,
          t('cons.quotaEffTokSub', { full: fullTokStr })
        );
      } else {
        patchText(tokHeroEl, '--');
        patchText(tokSubEl, t('cons.quotaEffInsufficient'));
      }
    } else if (showEffSection) {
      selectedEffPoolKey = '';
      selectedEffWindow = selectedEffWindow || 'weekly';
      effPoolSelect.close?.();
      patchAttr(effPoolSelect.el, 'hidden', true);
      patchAttr(effWinSwitch.el, 'hidden', true);
      patchAttr(effMetaBadge, 'hidden', true);
      patchText(usdHeroEl, '--');
      patchAttr(usdSecEl, 'hidden', true);
      patchText(usdSubEl, t('cons.quotaEffNoHistory'));
      patchText(tokHeroEl, '--');
      patchText(tokSubEl, t('cons.quotaEffNoHistory'));
    }

    const hasSlotEff =
      !isHeatmapTrend &&
      checkHasSlotEfficiency(rawTrendSeries, selectedEffPoolKey, selectedEffWindow);
    const useUnifiedOverlay = hasSlotEff && pools.length > 0;

    patchAttr(overlayChart.el, 'hidden', !useUnifiedOverlay);
    patchAttr(overlayChart.modeSwitchEl, 'hidden', !useUnifiedOverlay);
    patchAttr(overlayChart.ratioToggleBtn, 'hidden', !useUnifiedOverlay);
    patchAttr(trendChart.el, 'hidden', useUnifiedOverlay);
    patchAttr(metricSwitch.el, 'hidden', useUnifiedOverlay || !hasSlotEff);

    if (!hasSlotEff && valueMode !== 'tokens') {
      valueMode = 'tokens';
    }
    metricSwitch.setProps({
      modelValue: valueMode,
      options: getMetricModeOptions(),
    });

    if (useUnifiedOverlay) {
      overlayChart.setEfficiencySelection({
        poolKey: selectedEffPoolKey,
        winKey: selectedEffWindow,
      });
      overlayChart.update({
        rangeBadgeText: trendRangeBadge.textContent || '',
        rawTrendSeries,
        quotaEfficiency,
      });
    } else {
      trendChart.update(enrichedTrendSeries, {
        heatmapMode: heatmapViewMode,
        buildModelSegments: buildTrendModelSegments,
        valueMode: isHeatmapTrend ? 'tokens' : valueMode,
        efficiencyPoolKey: selectedEffPoolKey,
        efficiencyWindow: selectedEffWindow,
      });
    }
  }

  function update({
    rangeBadgeText = '',
    rawTrendSeries = [],
    enrichedTrendSeries = [],
    buildTrendModelSegments = null,
    quotaEfficiency = null,
    displayCurrency = 'auto',
    fxStatus = null,
    locale = 'zh-CN',
    hasUsage = false,
  } = {}) {
    patchText(trendRangeBadge, rangeBadgeText);

    const firstTrendSlot = rawTrendSeries[0] || null;
    const isMinuteTrend = firstTrendSlot?.granularity === 'minute';
    const isHourlyTrend =
      !isMinuteTrend &&
      (firstTrendSlot?.granularity === 'hour' ||
        (firstTrendSlot?.label || '').includes(':'));
    const isHeatmapTrend =
      !isMinuteTrend && !isHourlyTrend && rawTrendSeries.length > HEATMAP_DAYS_THRESHOLD;
    patchAttr(trendGranularityHint, 'hidden', isHeatmapTrend);
    patchAttr(heatmapModeSwitch.el, 'hidden', !isHeatmapTrend);
    if (!isHeatmapTrend) {
      patchText(
        trendGranularityHint,
        isMinuteTrend
          ? t('cons.trendPointsHintMinute', {
              minutes: Math.max(1, Number(firstTrendSlot?.stepMinutes) || 5),
              points: rawTrendSeries.length || 0,
            })
          : isHourlyTrend
            ? t('cons.trendPointsHintHourly', { points: rawTrendSeries.length || 0 })
            : t('cons.trendPointsHintDaily', { points: rawTrendSeries.length || 0 })
      );
    } else {
      heatmapModeSwitch.setValue(heatmapViewMode);
    }

    lastRenderState = {
      rawTrendSeries,
      enrichedTrendSeries,
      buildTrendModelSegments,
      quotaEfficiency,
      displayCurrency,
      fxStatus,
      locale,
      hasUsage,
    };
    syncChartAndEfficiency(lastRenderState);
  }

  function refreshLabels() {
    patchText(trendTitleSpan, t('cons.trendTitle'));
    patchText(effTitleEl, t('cons.quotaEffTitle'));
    patchText(usdLabelEl, t('cons.quotaEffUsdPerPct'));
    patchText(tokLabelEl, t('cons.quotaEffTokPerPct'));
    patchAttr(metricSwitch.el, 'aria-label', t('cons.trendMetricAria'));
    patchAttr(heatmapModeSwitch.el, 'aria-label', t('cons.hmModeAria'));
    patchAttr(effWinSwitch.el, 'aria-label', t('settings.account.trendWinAria'));
    heatmapModeSwitch.setProps({
      modelValue: heatmapViewMode,
      options: getHeatmapModeOptions(includeHeatmapAll),
    });
    metricSwitch.setProps({
      modelValue: valueMode,
      options: getMetricModeOptions(),
    });
    effWinSwitch.setProps({
      modelValue: selectedEffWindow || 'weekly',
      options: getEfficiencyWindowOptions(),
    });
    overlayChart.refreshLabels();
  }

  function destroy() {
    overlayChart.destroy();
    trendChart.destroy();
    metricSwitch.destroy?.();
    heatmapModeSwitch.destroy?.();
    effPoolSelect.destroy?.();
    effWinSwitch.destroy?.();
    lastRenderState = null;
  }

  function setEfficiencySelection({ poolKey, winKey } = {}) {
    let changed = false;
    if (poolKey && poolKey !== selectedEffPoolKey) {
      selectedEffPoolKey = poolKey;
      changed = true;
    }
    if (winKey && (winKey === '5h' || winKey === 'weekly') && winKey !== selectedEffWindow) {
      selectedEffWindow = winKey;
      userSelectedEffWindow = true;
      changed = true;
    }
    if (changed && lastRenderState) {
      syncChartAndEfficiency(lastRenderState);
    }
  }

  return {
    el: panelEl,
    trendChart,
    heatmapModeSwitch,
    update,
    setEfficiencySelection,
    refreshLabels,
    destroy,
  };
}
