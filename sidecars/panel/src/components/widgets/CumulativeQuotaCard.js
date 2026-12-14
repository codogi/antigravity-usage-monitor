/**
 * @fileoverview Cumulative Tokens vs. Cumulative Quota Used + Token/Quota Ratio combo chart (`CumulativeQuotaCard.js`).
 * Follows the active time filter (`trendSeries` + `quotaEfficiency`) in CustomDashboardView and ConsumptionView:
 * - Blue line + soft area: cumulative tokens used across quota-covered slots
 * - Amber line: cumulative quota percentage consumed (`5h` or `weekly`)
 * - Green bars + point labels: `Tokens / 1%` (`per-slot` or `cumulative` mode)
 */

import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import {
  formatPctNumber,
  formatQuotaPoolLabel,
  formatTokensPrecise,
  formatTrendSlotFullLabel,
  formatUsd,
} from '../../core/formatters.js';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import { createFloatingChartTooltipController } from '../charts/chartTooltip.js';

function getWindowOptions() {
  return [
    { value: 'weekly', label: t('settings.account.winWeekly') },
    { value: '5h', label: t('settings.account.win5h') },
  ];
}

function getRatioModeOptions() {
  return [
    { value: 'slot', label: t('cons.cumRatioSlot') },
    { value: 'cumulative', label: t('cons.cumRatioCumulative') },
  ];
}

function buildPolylinePath(points) {
  if (!points.length) return '';
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const cx1 = p0.x + (p1.x - p0.x) * 0.42;
    const cx2 = p1.x - (p1.x - p0.x) * 0.42;
    d += ` C ${cx1.toFixed(1)} ${p0.y.toFixed(1)}, ${cx2.toFixed(1)} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

function computeAxisTickIndices(slots) {
  const n = slots.length;
  if (n <= 1) return [0];
  const sampleLabel = String(slots[Math.floor(n / 2)]?.label || slots[0]?.label || '');
  const maxDirectTicks = sampleLabel.length > 6 ? 5 : 8;
  if (n <= maxDirectTicks) return Array.from({ length: n }, (_, i) => i);
  const maxTicks = sampleLabel.length > 6 ? 5 : 6;
  const set = new Set();
  for (let k = 0; k < maxTicks; k++) {
    set.add(Math.round((k / (maxTicks - 1)) * (n - 1)));
  }
  return Array.from(set).sort((a, b) => a - b);
}

export function createCumulativeQuotaCard({
  initialRangeBadgeText = '',
  onSelectionChange = null,
} = {}) {
  const DEFAULT_VIEW_W = 460;
  const VIEW_H = 184;
  const TOP_Y = 26;
  const BOTTOM_Y = 164;
  const SPAN_Y = BOTTOM_Y - TOP_Y;

  let viewW = DEFAULT_VIEW_W;
  let selectedPoolKey = '';
  let selectedWinKey = '';
  let userPickedWin = false;
  let ratioMode = 'slot'; // 'slot' | 'cumulative'
  let lastInputState = null;
  let lastRenderSig = '';
  let computedPoints = [];
  let hoveredIdx = -1;
  let lastPointer = null;
  let cachedSvgRect = null;
  let tickElsByIdx = new Map();

  const barPool = [];
  const barLabelPool = [];
  const tokDotPool = [];
  const quotaDotPool = [];
  const vGridPool = [];
  const xTickPool = [];

  const titleSpan = h('span', { text: t('cons.cumTitle') });
  const rangeBadgeEl = h('span', { className: 'cons-badge', text: initialRangeBadgeText });

  const poolSelect = CustomSelect({
    className: 'cons-cycle-pool-select cons-quota-eff-pool-select',
    modelValue: '',
    options: [],
    onUpdateModelValue: (val) => {
      selectedPoolKey = String(val || '');
      onSelectionChange?.({ poolKey: selectedPoolKey, winKey: selectedWinKey });
      if (lastInputState) renderFromState(lastInputState);
    },
  });
  patchAttr(poolSelect.el, 'hidden', true);

  const winSwitch = SegmentedControl({
    ariaLabel: t('settings.account.trendWinAria'),
    modelValue: 'weekly',
    options: getWindowOptions(),
    onUpdateModelValue: (val) => {
      selectedWinKey = val === '5h' ? '5h' : 'weekly';
      userPickedWin = true;
      winSwitch.setValue(selectedWinKey);
      onSelectionChange?.({ poolKey: selectedPoolKey, winKey: selectedWinKey });
      if (lastInputState) renderFromState(lastInputState);
    },
  });
  winSwitch.el.classList.add('cons-hm-mode-switch');

  const ratioModeSwitch = SegmentedControl({
    ariaLabel: t('cons.cumRatioModeAria'),
    modelValue: ratioMode,
    options: getRatioModeOptions(),
    onUpdateModelValue: (val) => {
      ratioMode = val === 'cumulative' ? 'cumulative' : 'slot';
      ratioModeSwitch.setValue(ratioMode);
      if (lastInputState) renderFromState(lastInputState);
    },
  });
  ratioModeSwitch.el.classList.add('cons-trend-metric-switch');

  // --- Legend row ---
  const legTokLabelEl = h('span', { className: 'cons-cum-leg-label', text: t('cons.cumLegTokens') });
  const legTokValEl = h('strong', { className: 'cons-cum-leg-val text-mono', text: '--' });
  const legQuotaLabelEl = h('span', { className: 'cons-cum-leg-label', text: t('cons.cumLegQuota') });
  const legQuotaValEl = h('strong', { className: 'cons-cum-leg-val text-mono', text: '--' });
  const legRatioLabelEl = h('span', { className: 'cons-cum-leg-label', text: t('cons.cumLegRatio') });
  const legRatioValEl = h('strong', { className: 'cons-cum-leg-val text-mono', text: '--' });

  const legendRow = h('div', { className: 'cons-cum-legend' }, [
    h('span', { className: 'cons-cum-leg-item' }, [
      h('span', { className: 'dot-swatch cons-cum-swatch is-tokens' }),
      legTokLabelEl,
      legTokValEl,
    ]),
    h('span', { className: 'cons-cum-leg-item' }, [
      h('span', { className: 'dot-swatch cons-cum-swatch is-quota' }),
      legQuotaLabelEl,
      legQuotaValEl,
    ]),
    h('span', { className: 'cons-cum-leg-item' }, [
      h('span', { className: 'dot-swatch cons-cum-swatch is-ratio' }),
      legRatioLabelEl,
      legRatioValEl,
    ]),
  ]);

  // --- SVG stage ---
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
  svg.setAttribute('class', 'trend-svg cons-cum-svg');
  svg.setAttribute('aria-hidden', 'true');

  const hGridGroup = document.createElementNS(SVG_NS, 'g');
  hGridGroup.setAttribute('class', 'trend-grid');
  const hGridLines = [];
  for (const y of [
    TOP_Y,
    Math.round(TOP_Y + SPAN_Y / 3),
    Math.round(TOP_Y + (SPAN_Y * 2) / 3),
    BOTTOM_Y,
  ]) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', '0');
    line.setAttribute('y1', String(y));
    line.setAttribute('x2', String(viewW));
    line.setAttribute('y2', String(y));
    hGridGroup.appendChild(line);
    hGridLines.push(line);
  }
  svg.appendChild(hGridGroup);

  const vGridGroup = document.createElementNS(SVG_NS, 'g');
  vGridGroup.setAttribute('class', 'trend-grid trend-v-grid');
  svg.appendChild(vGridGroup);

  const barsGroup = document.createElementNS(SVG_NS, 'g');
  barsGroup.setAttribute('class', 'cons-cum-bars');
  svg.appendChild(barsGroup);

  const barLabelsGroup = document.createElementNS(SVG_NS, 'g');
  barLabelsGroup.setAttribute('class', 'cons-cum-bar-labels');
  svg.appendChild(barLabelsGroup);

  const tokLinePath = document.createElementNS(SVG_NS, 'path');
  tokLinePath.setAttribute('class', 'cons-cum-line is-tokens');
  tokLinePath.setAttribute('fill', 'none');
  svg.appendChild(tokLinePath);

  const quotaLinePath = document.createElementNS(SVG_NS, 'path');
  quotaLinePath.setAttribute('class', 'cons-cum-line is-quota');
  quotaLinePath.setAttribute('fill', 'none');
  svg.appendChild(quotaLinePath);

  const tokDotsGroup = document.createElementNS(SVG_NS, 'g');
  svg.appendChild(tokDotsGroup);

  const quotaDotsGroup = document.createElementNS(SVG_NS, 'g');
  svg.appendChild(quotaDotsGroup);

  const endTokLabelEl = document.createElementNS(SVG_NS, 'text');
  endTokLabelEl.setAttribute('class', 'trend-point-label cons-cum-end-label is-tokens text-mono');
  endTokLabelEl.setAttribute('hidden', 'true');
  svg.appendChild(endTokLabelEl);

  const endQuotaLabelEl = document.createElementNS(SVG_NS, 'text');
  endQuotaLabelEl.setAttribute('class', 'trend-point-label cons-cum-end-label is-quota text-mono');
  endQuotaLabelEl.setAttribute('hidden', 'true');
  svg.appendChild(endQuotaLabelEl);

  const hoverLine = document.createElementNS(SVG_NS, 'line');
  hoverLine.setAttribute('class', 'trend-hover-line');
  hoverLine.setAttribute('y1', '12');
  hoverLine.setAttribute('y2', String(BOTTOM_Y));
  hoverLine.setAttribute('hidden', 'true');
  svg.appendChild(hoverLine);

  const hoverTokDot = document.createElementNS(SVG_NS, 'circle');
  hoverTokDot.setAttribute('r', '3.2');
  hoverTokDot.setAttribute('class', 'cons-cum-hover-dot is-tokens');
  hoverTokDot.setAttribute('hidden', 'true');
  svg.appendChild(hoverTokDot);

  const hoverQuotaDot = document.createElementNS(SVG_NS, 'circle');
  hoverQuotaDot.setAttribute('r', '3.2');
  hoverQuotaDot.setAttribute('class', 'cons-cum-hover-dot is-quota');
  hoverQuotaDot.setAttribute('hidden', 'true');
  svg.appendChild(hoverQuotaDot);

  // --- Tooltip ---
  const tipTitleEl = h('span', { className: 'trend-tip-time text-mono', text: '--' });
  const tipSlotMetaEl = h('span', { className: 'trend-tip-calls text-mono', text: '' });
  const tipTokK = h('span', { className: 'cons-cum-tip-k', text: t('cons.cumLegTokens') });
  const tipTokV = h('strong', { className: 'cons-cum-tip-v text-mono', text: '--' });
  const tipQuotaK = h('span', { className: 'cons-cum-tip-k', text: t('cons.cumLegQuota') });
  const tipQuotaV = h('strong', { className: 'cons-cum-tip-v text-mono', text: '--' });
  const tipCumRatioK = h('span', { className: 'cons-cum-tip-k', text: t('cons.cumTipCumRatio') });
  const tipCumRatioV = h('strong', { className: 'cons-cum-tip-v text-mono', text: '--' });
  const tipSlotRatioK = h('span', { className: 'cons-cum-tip-k', text: t('cons.cumTipSlotRatio') });
  const tipSlotRatioV = h('strong', { className: 'cons-cum-tip-v text-mono', text: '--' });
  const tipSlotRatioRow = h('div', { className: 'cons-cum-tip-row', hidden: true }, [
    h('span', { className: 'legend-left' }, [
      h('span', { className: 'dot-swatch cons-cum-swatch is-ratio' }),
      tipSlotRatioK,
    ]),
    tipSlotRatioV,
  ]);

  const tooltipEl = h('div', { className: 'trend-tooltip cons-cum-tooltip', hidden: true }, [
    h('div', { className: 'trend-tip-head cons-tip-head' }, [tipTitleEl, tipSlotMetaEl]),
    h('div', { className: 'cons-cum-tip-rows' }, [
      h('div', { className: 'cons-cum-tip-row' }, [
        h('span', { className: 'legend-left' }, [
          h('span', { className: 'dot-swatch cons-cum-swatch is-tokens' }),
          tipTokK,
        ]),
        tipTokV,
      ]),
      h('div', { className: 'cons-cum-tip-row' }, [
        h('span', { className: 'legend-left' }, [
          h('span', { className: 'dot-swatch cons-cum-swatch is-quota' }),
          tipQuotaK,
        ]),
        tipQuotaV,
      ]),
      h('div', { className: 'cons-cum-tip-row' }, [
        h('span', { className: 'legend-left' }, [
          h('span', { className: 'dot-swatch cons-cum-swatch is-ratio' }),
          tipCumRatioK,
        ]),
        tipCumRatioV,
      ]),
      tipSlotRatioRow,
    ]),
  ]);

  const xAxisEl = h('div', { className: 'trend-x-axis' });
  const plotStage = h('div', { className: 'trend-plot-stage' }, [svg]);
  const emptyEl = h('div', {
    className: 'cons-cum-empty text-muted',
    text: t('cons.quotaEffNoHistory'),
    hidden: true,
  });
  const chartWrap = h('div', { className: 'trend-chart-wrap' }, [
    plotStage,
    xAxisEl,
    emptyEl,
    tooltipEl,
  ]);

  const panelEl = h('section', { className: 'panel', hidden: true }, [
    h('div', { className: 'panel-header cons-trend-head' }, [
      h('span', { className: 'panel-title' }, [titleSpan, rangeBadgeEl]),
      h('div', { className: 'cons-trend-head-right' }, [
        poolSelect.el,
        winSwitch.el,
        ratioModeSwitch.el,
      ]),
    ]),
    legendRow,
    chartWrap,
  ]);

  const tooltipCtrl = createFloatingChartTooltipController({
    containerEl: chartWrap,
    tooltipEl,
    defaultTipWidth: 224,
    defaultTipHeight: 112,
    defaultViewWidth: DEFAULT_VIEW_W,
    defaultViewHeight: VIEW_H,
    useFloatingClass: false,
  });

  function syncViewWidth() {
    const measured = Math.round(Number(plotStage.clientWidth || chartWrap.clientWidth || 0));
    if (measured > 120 && Math.abs(measured - viewW) >= 2) {
      viewW = measured;
      svg.setAttribute('viewBox', `0 0 ${viewW} ${VIEW_H}`);
      for (const line of hGridLines) {
        line.setAttribute('x1', '0');
        line.setAttribute('x2', String(viewW));
      }
      return true;
    }
    return false;
  }

  function clearHover() {
    if (hoveredIdx >= 0 && tickElsByIdx.has(hoveredIdx)) {
      patchClasses(tickElsByIdx.get(hoveredIdx), { 'is-hovered': false });
    }
    hoveredIdx = -1;
    lastPointer = null;
    patchAttr(hoverLine, 'hidden', true);
    patchAttr(hoverTokDot, 'hidden', true);
    patchAttr(hoverQuotaDot, 'hidden', true);
    tooltipCtrl.hide();
  }

  function showHoverAtIndex(idx, pointer = null) {
    if (idx < 0 || idx >= computedPoints.length) {
      clearHover();
      return;
    }
    const item = computedPoints[idx];
    if (!item) {
      clearHover();
      return;
    }
    hoveredIdx = idx;
    if (pointer) lastPointer = pointer;

    patchAttr(hoverLine, 'hidden', false);
    patchAttr(hoverLine, 'x1', item.x.toFixed(1));
    patchAttr(hoverLine, 'x2', item.x.toFixed(1));

    if (item.hasCoverage && item.tokY != null) {
      patchAttr(hoverTokDot, 'hidden', false);
      patchAttr(hoverTokDot, 'cx', item.x.toFixed(1));
      patchAttr(hoverTokDot, 'cy', item.tokY.toFixed(1));
    } else {
      patchAttr(hoverTokDot, 'hidden', true);
    }

    if (item.hasCoverage && item.quotaY != null) {
      patchAttr(hoverQuotaDot, 'hidden', false);
      patchAttr(hoverQuotaDot, 'cx', item.x.toFixed(1));
      patchAttr(hoverQuotaDot, 'cy', item.quotaY.toFixed(1));
    } else {
      patchAttr(hoverQuotaDot, 'hidden', true);
    }

    for (const [tIdx, el] of tickElsByIdx.entries()) {
      patchClasses(el, { 'is-hovered': tIdx === idx });
    }

    patchText(tipTitleEl, formatTrendSlotFullLabel(item.slot) || item.slot.label || '--');
    patchText(
      tipSlotMetaEl,
      item.hasCoverage
        ? `+${formatTokensPrecise(item.slotTokens)} · +${formatPctNumber(item.slotQuotaPct, { withSymbol: true })}`
        : t('cons.cumSlotUncovered')
    );
    patchText(
      tipTokV,
      item.hasCoverage ? formatTokensPrecise(item.cumTokens) : '--'
    );
    patchText(
      tipQuotaV,
      item.hasCoverage ? formatPctNumber(item.cumQuotaPct, { withSymbol: true }) : '--'
    );
    const cumRatioParts = [];
    if (item.cumTokensPerPct != null) {
      cumRatioParts.push(`${formatTokensPrecise(item.cumTokensPerPct)}/1%`);
    }
    if (item.cumUsdPerPct != null) {
      cumRatioParts.push(`${formatUsd(item.cumUsdPerPct, { precise: item.cumUsdPerPct < 1 })}/1%`);
    }
    patchText(tipCumRatioV, cumRatioParts.length ? cumRatioParts.join(' · ') : '--');

    const hasSlotRatio = item.slotTokensPerPct != null || item.slotUsdPerPct != null;
    patchAttr(tipSlotRatioRow, 'hidden', !hasSlotRatio);
    if (hasSlotRatio) {
      const slotRatioParts = [];
      if (item.slotTokensPerPct != null) {
        slotRatioParts.push(`${formatTokensPrecise(item.slotTokensPerPct)}/1%`);
      }
      if (item.slotUsdPerPct != null) {
        slotRatioParts.push(`${formatUsd(item.slotUsdPerPct, { precise: item.slotUsdPerPct < 1 })}/1%`);
      }
      patchText(tipSlotRatioV, slotRatioParts.join(' · '));
    }

    const wrapRect = tooltipCtrl.getWrapRect();
    const wrapW =
      wrapRect && wrapRect.width > 0
        ? wrapRect.width
        : Number(chartWrap.clientWidth || viewW || DEFAULT_VIEW_W);
    const fallbackX = (item.x / Math.max(1, viewW)) * wrapW;
    const fallbackY = (item.tokY ?? item.quotaY ?? TOP_Y) + 8;
    tooltipCtrl.show({
      fallbackX,
      fallbackY,
      pointer: pointer || lastPointer,
      trackedDots: [hoverTokDot, hoverQuotaDot],
      viewWidth: viewW,
      viewHeight: VIEW_H,
    });
  }

  function handlePointerMove(e) {
    if (!computedPoints.length) return;
    if (!cachedSvgRect) cachedSvgRect = svg.getBoundingClientRect?.() || null;
    const rect = cachedSvgRect;
    if (!rect || !(rect.width > 0)) {
      cachedSvgRect = null;
      return;
    }
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    const leftX = 1;
    const spanX = Math.max(20, viewW - 2);
    const ratio = (relX - leftX) / spanX;
    const idx = Math.max(
      0,
      Math.min(computedPoints.length - 1, Math.round(ratio * (computedPoints.length - 1)))
    );
    const pointer =
      Number.isFinite(Number(e?.clientX)) && Number.isFinite(Number(e?.clientY))
        ? { clientX: Number(e.clientX), clientY: Number(e.clientY) }
        : null;
    showHoverAtIndex(idx, pointer);
  }

  plotStage.addEventListener('mousemove', handlePointerMove);
  plotStage.addEventListener('mouseleave', clearHover);

  let resizeObs = null;
  let onWinResize = null;
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => {
      cachedSvgRect = null;
      tooltipCtrl.invalidateRects();
      if (syncViewWidth() && lastInputState) {
        lastRenderSig = '';
        renderFromState(lastInputState);
      }
    });
    resizeObs.observe(plotStage);
  } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    onWinResize = () => {
      cachedSvgRect = null;
      tooltipCtrl.invalidateRects();
      if (syncViewWidth() && lastInputState) {
        lastRenderSig = '';
        renderFromState(lastInputState);
      }
    };
    window.addEventListener('resize', onWinResize);
  }

  function renderFromState(state) {
    const { rangeBadgeText = '', rawTrendSeries = [], quotaEfficiency = null } = state;
    patchText(rangeBadgeEl, rangeBadgeText);

    const slots = Array.isArray(rawTrendSeries) ? rawTrendSeries : [];
    const pools = Array.isArray(quotaEfficiency?.pools) ? quotaEfficiency.pools : [];
    const showCard = slots.length > 0 && pools.length > 0;
    patchAttr(panelEl, 'hidden', !showCard);
    if (!showCard) {
      computedPoints = [];
      clearHover();
      return;
    }

    const matchedPool =
      pools.find((p) => p.poolKey === selectedPoolKey) ||
      pools.find((p) => p.poolKey === quotaEfficiency?.defaultPool) ||
      pools[0];
    selectedPoolKey = matchedPool?.poolKey || '';

    if (pools.length > 1) {
      poolSelect.setProps({
        modelValue: selectedPoolKey,
        options: pools.map((p) => ({
          value: p.poolKey,
          label: formatQuotaPoolLabel(p.poolLabel || p.poolKey),
        })),
      });
      patchAttr(poolSelect.el, 'hidden', false);
    } else {
      poolSelect.close?.();
      patchAttr(poolSelect.el, 'hidden', true);
    }

    const has5h = Boolean(matchedPool?.win5h);
    const hasWk = Boolean(matchedPool?.winWeekly);
    if (
      !userPickedWin ||
      (selectedWinKey === '5h' && !has5h && hasWk) ||
      (selectedWinKey === 'weekly' && !hasWk && has5h)
    ) {
      const preferred =
        quotaEfficiency?.defaultWindow === '5h' || quotaEfficiency?.defaultWindow === 'weekly'
          ? quotaEfficiency.defaultWindow
          : 'weekly';
      if (preferred === '5h' && (has5h || !hasWk)) selectedWinKey = '5h';
      else if (preferred === 'weekly' && (hasWk || !has5h)) selectedWinKey = 'weekly';
      else selectedWinKey = hasWk ? 'weekly' : '5h';
    }
    winSwitch.setProps({
      modelValue: selectedWinKey,
      options: getWindowOptions(),
    });
    ratioModeSwitch.setProps({
      modelValue: ratioMode,
      options: getRatioModeOptions(),
    });

    // Build cumulative series across quota-covered slots for (selectedPoolKey, selectedWinKey)
    let runTokens = 0;
    let runCostUsd = 0;
    let runQuotaPct = 0;
    let coveredCount = 0;
    let maxCumTokens = 0;
    let maxCumQuotaPct = 0;
    let maxBarRatio = 0;

    const rawPoints = slots.map((slot) => {
      const pEntry = slot?.quotaEfficiency?.pools?.[selectedPoolKey] || null;
      const winObj =
        selectedWinKey === '5h'
          ? pEntry?.win5h || null
          : pEntry?.winWeekly || null;
      const hasCoverage = Boolean(winObj);
      if (!hasCoverage) {
        return {
          slot,
          hasCoverage: false,
          slotTokens: 0,
          slotQuotaPct: 0,
          cumTokens: runTokens,
          cumQuotaPct: runQuotaPct,
          cumTokensPerPct: null,
          cumUsdPerPct: null,
          slotTokensPerPct: null,
          slotUsdPerPct: null,
          barRatioVal: null,
        };
      }
      coveredCount += 1;
      const slotTokens = Math.max(0, Number(winObj.matchedTokens ?? pEntry?.tokens ?? 0));
      const slotCostUsd = Math.max(0, Number(winObj.matchedCostUsd ?? pEntry?.costUsd ?? 0));
      const slotQuotaPct = Math.max(0, Number(winObj.consumedPct || 0));
      runTokens += slotTokens;
      runCostUsd += slotCostUsd;
      runQuotaPct += slotQuotaPct;

      const cumTokensPerPct =
        runQuotaPct >= 0.2 && runTokens > 0 ? Math.round(runTokens / runQuotaPct) : null;
      const cumUsdPerPct =
        runQuotaPct >= 0.2 && runCostUsd > 0 ? +(runCostUsd / runQuotaPct).toFixed(4) : null;
      const slotTokensPerPct =
        winObj.tokensPerPct != null && Number(winObj.tokensPerPct) > 0
          ? Number(winObj.tokensPerPct)
          : null;
      const slotUsdPerPct =
        winObj.usdPerPct != null && Number(winObj.usdPerPct) > 0
          ? Number(winObj.usdPerPct)
          : null;
      const barRatioVal = ratioMode === 'cumulative' ? cumTokensPerPct : slotTokensPerPct;

      if (runTokens > maxCumTokens) maxCumTokens = runTokens;
      if (runQuotaPct > maxCumQuotaPct) maxCumQuotaPct = runQuotaPct;
      if (barRatioVal != null && barRatioVal > maxBarRatio) maxBarRatio = barRatioVal;

      return {
        slot,
        hasCoverage: true,
        slotTokens,
        slotQuotaPct,
        cumTokens: runTokens,
        cumQuotaPct: +runQuotaPct.toFixed(2),
        cumTokensPerPct,
        cumUsdPerPct,
        slotTokensPerPct,
        slotUsdPerPct,
        barRatioVal,
      };
    });

    const hasDrawable = coveredCount > 0 && (maxCumTokens > 0 || maxCumQuotaPct > 0);
    patchAttr(plotStage, 'hidden', !hasDrawable);
    patchAttr(xAxisEl, 'hidden', !hasDrawable);
    patchAttr(emptyEl, 'hidden', hasDrawable);

    patchText(legTokValEl, hasDrawable ? formatTokensPrecise(runTokens) : '--');
    patchText(
      legQuotaValEl,
      hasDrawable ? formatPctNumber(runQuotaPct, { withSymbol: true }) : '--'
    );
    const overallRatio =
      runQuotaPct >= 0.2 && runTokens > 0 ? Math.round(runTokens / runQuotaPct) : null;
    patchText(
      legRatioValEl,
      overallRatio != null ? `${formatTokensPrecise(overallRatio)}/1%` : '--'
    );

    if (!hasDrawable) {
      computedPoints = [];
      clearHover();
      return;
    }

    syncViewWidth();
    const locale = getEffectiveLocale();
    const sig = `${locale}|${viewW}|${selectedPoolKey}|${selectedWinKey}|${ratioMode}|${rawPoints
      .map(
        (p) =>
          `${p.slot.label || ''}:${p.hasCoverage ? 1 : 0}:${p.cumTokens}:${p.cumQuotaPct}:${p.barRatioVal ?? ''}`
      )
      .join('|')}`;

    const leftX = 1;
    const rightX = Math.max(leftX + 20, viewW - 1);
    const spanX = rightX - leftX;
    const isSingle = slots.length === 1;
    const tokDenom = Math.max(1, maxCumTokens);
    const quotaDenom = Math.max(0.01, maxCumQuotaPct);
    const barDenom = Math.max(1, maxBarRatio);

    computedPoints = rawPoints.map((p, idx) => {
      const x = isSingle
        ? (leftX + rightX) / 2
        : leftX + (idx / Math.max(1, slots.length - 1)) * spanX;
      const tokY = p.hasCoverage ? BOTTOM_Y - (p.cumTokens / tokDenom) * SPAN_Y : null;
      const quotaY = p.hasCoverage ? BOTTOM_Y - (p.cumQuotaPct / quotaDenom) * SPAN_Y : null;
      const barH =
        p.barRatioVal != null && maxBarRatio > 0
          ? Math.max(3, (p.barRatioVal / barDenom) * (SPAN_Y * 0.82))
          : 0;
      return { ...p, x, tokY, quotaY, barH };
    });

    if (sig !== lastRenderSig) {
      lastRenderSig = sig;
      const coveredPts = computedPoints.filter((p) => p.hasCoverage);
      const tokCoords = coveredPts.map((p) => ({ x: p.x, y: p.tokY }));
      const quotaCoords = coveredPts.map((p) => ({ x: p.x, y: p.quotaY }));

      patchAttr(tokLinePath, 'd', buildPolylinePath(tokCoords));
      patchAttr(quotaLinePath, 'd', buildPolylinePath(quotaCoords));

      // Bars for Token/1% + per-bar labels
      const slotStepW = slots.length > 1 ? spanX / (slots.length - 1) : 28;
      const barW = Math.max(5, Math.min(22, slotStepW * 0.42));
      let bCount = 0;
      let blCount = 0;
      const barPts = computedPoints.filter((p) => p.barH > 0 && p.barRatioVal != null);
      const showAllBarLabels = barPts.length <= 18;
      let lastBarLblX = -Infinity;

      for (let i = 0; i < computedPoints.length; i++) {
        const p = computedPoints[i];
        if (!(p.barH > 0) || p.barRatioVal == null) continue;
        let rectEl = barPool[bCount];
        if (!rectEl) {
          rectEl = document.createElementNS(SVG_NS, 'rect');
          rectEl.setAttribute('class', 'cons-cum-bar');
          rectEl.setAttribute('rx', '2');
          barPool.push(rectEl);
        }
        const bx = Math.max(leftX, Math.min(rightX - barW, p.x - barW / 2));
        const by = BOTTOM_Y - p.barH;
        patchAttr(rectEl, 'x', bx.toFixed(1));
        patchAttr(rectEl, 'y', by.toFixed(1));
        patchAttr(rectEl, 'width', barW.toFixed(1));
        patchAttr(rectEl, 'height', p.barH.toFixed(1));
        if (barsGroup.children[bCount] !== rectEl) {
          barsGroup.insertBefore(rectEl, barsGroup.children[bCount] || null);
        }
        bCount += 1;

        if (showAllBarLabels || p.x - lastBarLblX >= 34 || i === computedPoints.length - 1) {
          lastBarLblX = p.x;
          let lblEl = barLabelPool[blCount];
          if (!lblEl) {
            lblEl = document.createElementNS(SVG_NS, 'text');
            lblEl.setAttribute('class', 'trend-point-label is-ratio text-mono');
            barLabelPool.push(lblEl);
          }
          const anchor = p.x < leftX + 26 ? 'start' : p.x > rightX - 26 ? 'end' : 'middle';
          const ly = Math.max(12, by - 5);
          patchAttr(lblEl, 'x', p.x.toFixed(1));
          patchAttr(lblEl, 'y', ly.toFixed(1));
          patchAttr(lblEl, 'text-anchor', anchor);
          patchText(lblEl, formatTokensPrecise(p.barRatioVal));
          if (barLabelsGroup.children[blCount] !== lblEl) {
            barLabelsGroup.insertBefore(lblEl, barLabelsGroup.children[blCount] || null);
          }
          blCount += 1;
        }
      }
      while (barsGroup.children.length > bCount) barsGroup.removeChild(barsGroup.lastChild);
      while (barLabelsGroup.children.length > blCount) {
        barLabelsGroup.removeChild(barLabelsGroup.lastChild);
      }

      // Line dots for covered points
      let tdCount = 0;
      let qdCount = 0;
      for (let i = 0; i < coveredPts.length; i++) {
        const p = coveredPts[i];
        let td = tokDotPool[tdCount];
        if (!td) {
          td = document.createElementNS(SVG_NS, 'circle');
          td.setAttribute('class', 'cons-cum-dot is-tokens');
          td.setAttribute('r', '2.3');
          tokDotPool.push(td);
        }
        patchAttr(td, 'cx', p.x.toFixed(1));
        patchAttr(td, 'cy', p.tokY.toFixed(1));
        if (tokDotsGroup.children[tdCount] !== td) {
          tokDotsGroup.insertBefore(td, tokDotsGroup.children[tdCount] || null);
        }
        tdCount += 1;

        let qd = quotaDotPool[qdCount];
        if (!qd) {
          qd = document.createElementNS(SVG_NS, 'circle');
          qd.setAttribute('class', 'cons-cum-dot is-quota');
          qd.setAttribute('r', '2.3');
          quotaDotPool.push(qd);
        }
        patchAttr(qd, 'cx', p.x.toFixed(1));
        patchAttr(qd, 'cy', p.quotaY.toFixed(1));
        if (quotaDotsGroup.children[qdCount] !== qd) {
          quotaDotsGroup.insertBefore(qd, quotaDotsGroup.children[qdCount] || null);
        }
        qdCount += 1;
      }
      while (tokDotsGroup.children.length > tdCount) tokDotsGroup.removeChild(tokDotsGroup.lastChild);
      while (quotaDotsGroup.children.length > qdCount) {
        quotaDotsGroup.removeChild(quotaDotsGroup.lastChild);
      }

      // Endpoint cumulative total labels (placed at last covered point, staggered if close)
      const lastPt = coveredPts[coveredPts.length - 1];
      if (lastPt) {
        const anchor = lastPt.x > rightX - 44 ? 'end' : lastPt.x < leftX + 44 ? 'start' : 'middle';
        const tokLblY = Math.max(12, lastPt.tokY - 7);
        let qLblY = Math.max(12, lastPt.quotaY - 7);
        if (Math.abs(tokLblY - qLblY) < 12) {
          qLblY = Math.min(BOTTOM_Y - 6, tokLblY + 13);
        }
        patchAttr(endTokLabelEl, 'hidden', false);
        patchAttr(endTokLabelEl, 'x', lastPt.x.toFixed(1));
        patchAttr(endTokLabelEl, 'y', tokLblY.toFixed(1));
        patchAttr(endTokLabelEl, 'text-anchor', anchor);
        patchText(endTokLabelEl, formatTokensPrecise(lastPt.cumTokens));

        patchAttr(endQuotaLabelEl, 'hidden', false);
        patchAttr(endQuotaLabelEl, 'x', lastPt.x.toFixed(1));
        patchAttr(endQuotaLabelEl, 'y', qLblY.toFixed(1));
        patchAttr(endQuotaLabelEl, 'text-anchor', anchor);
        patchText(endQuotaLabelEl, formatPctNumber(lastPt.cumQuotaPct, { withSymbol: true }));
      } else {
        patchAttr(endTokLabelEl, 'hidden', true);
        patchAttr(endQuotaLabelEl, 'hidden', true);
      }

      // X-axis ticks & vertical grid
      const tickIndices = computeAxisTickIndices(slots);
      tickElsByIdx = new Map();
      let vCount = 0;
      let tCount = 0;
      for (let i = 0; i < tickIndices.length; i++) {
        const tIdx = tickIndices[i];
        const cp = computedPoints[tIdx];
        if (!cp) continue;
        if (i > 0 && i < tickIndices.length - 1) {
          let vLine = vGridPool[vCount];
          if (!vLine) {
            vLine = document.createElementNS(SVG_NS, 'line');
            vLine.setAttribute('y1', '16');
            vLine.setAttribute('y2', String(BOTTOM_Y));
            vGridPool.push(vLine);
          }
          patchAttr(vLine, 'x1', cp.x.toFixed(1));
          patchAttr(vLine, 'x2', cp.x.toFixed(1));
          if (vGridGroup.children[vCount] !== vLine) {
            vGridGroup.insertBefore(vLine, vGridGroup.children[vCount] || null);
          }
          vCount += 1;
        }
        const isFirst = !isSingle && i === 0;
        const isLast = !isSingle && i === tickIndices.length - 1;
        const pct = isFirst ? 0 : isLast ? 100 : (cp.x / viewW) * 100;
        let tickRec = xTickPool[tCount];
        if (!tickRec) {
          const el = h('span', { className: 'trend-x-tick text-mono' });
          const rec = { el, slotIdx: tIdx };
          el.onclick = () => {
            lastPointer = null;
            showHoverAtIndex(rec.slotIdx);
          };
          tickRec = rec;
          xTickPool.push(tickRec);
        }
        tickRec.slotIdx = tIdx;
        patchClasses(tickRec.el, {
          'is-start': isFirst,
          'is-end': isLast,
          'is-hovered': hoveredIdx === tIdx,
        });
        patchText(tickRec.el, cp.slot.label || '');
        patchAttr(tickRec.el, 'title', formatTrendSlotFullLabel(cp.slot) || cp.slot.label || '');
        patchStyleVar(tickRec.el, '--tick-x', `${pct.toFixed(2)}%`);
        if (xAxisEl.children[tCount] !== tickRec.el) {
          xAxisEl.insertBefore(tickRec.el, xAxisEl.children[tCount] || null);
        }
        tickElsByIdx.set(tIdx, tickRec.el);
        tCount += 1;
      }
      while (vGridGroup.children.length > vCount) vGridGroup.removeChild(vGridGroup.lastChild);
      while (xAxisEl.children.length > tCount) xAxisEl.removeChild(xAxisEl.lastChild);
    }

    if (hoveredIdx >= computedPoints.length) {
      clearHover();
    } else if (hoveredIdx >= 0) {
      showHoverAtIndex(hoveredIdx, lastPointer);
    }
  }

  function update(nextState = {}) {
    lastInputState = nextState;
    renderFromState(nextState);
  }

  function setEfficiencySelection({ poolKey, winKey } = {}) {
    let changed = false;
    if (poolKey && poolKey !== selectedPoolKey) {
      selectedPoolKey = poolKey;
      changed = true;
    }
    if (winKey && (winKey === '5h' || winKey === 'weekly') && winKey !== selectedWinKey) {
      selectedWinKey = winKey;
      userPickedWin = true;
      changed = true;
    }
    if (changed && lastInputState) {
      renderFromState(lastInputState);
    }
  }

  function refreshLabels() {
    patchText(titleSpan, t('cons.cumTitle'));
    patchText(legTokLabelEl, t('cons.cumLegTokens'));
    patchText(legQuotaLabelEl, t('cons.cumLegQuota'));
    patchText(legRatioLabelEl, t('cons.cumLegRatio'));
    patchText(tipTokK, t('cons.cumLegTokens'));
    patchText(tipQuotaK, t('cons.cumLegQuota'));
    patchText(tipCumRatioK, t('cons.cumTipCumRatio'));
    patchText(tipSlotRatioK, t('cons.cumTipSlotRatio'));
    patchText(emptyEl, t('cons.quotaEffNoHistory'));
    patchAttr(winSwitch.el, 'aria-label', t('settings.account.trendWinAria'));
    patchAttr(ratioModeSwitch.el, 'aria-label', t('cons.cumRatioModeAria'));
    winSwitch.setProps({ modelValue: selectedWinKey || 'weekly', options: getWindowOptions() });
    ratioModeSwitch.setProps({ modelValue: ratioMode, options: getRatioModeOptions() });
  }

  function destroy() {
    tooltipCtrl.destroy();
    plotStage.removeEventListener('mousemove', handlePointerMove);
    plotStage.removeEventListener('mouseleave', clearHover);
    resizeObs?.disconnect();
    resizeObs = null;
    if (onWinResize && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onWinResize);
      onWinResize = null;
    }
    poolSelect.destroy?.();
    winSwitch.destroy?.();
    ratioModeSwitch.destroy?.();
    lastInputState = null;
  }

  return {
    el: panelEl,
    update,
    setEfficiencySelection,
    refreshLabels,
    destroy,
  };
}
