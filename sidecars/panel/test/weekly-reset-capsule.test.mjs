import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_TOPBAR_SLOTS,
  TOPBAR_SLOT_KEYS,
} from '../shared/settings-normalization.mjs';
import {
  formatCompactWeeklyCountdown,
  resolveWeeklyResetIsoTime,
} from '../shared/telemetry-display-rules.mjs';
import {
  RING_CIRCUMFERENCE,
} from '../src/components/widgets/CapsuleBarWidget.js';
import { resolveCapsuleMetricPresentation } from '../src/registries/metricRegistry.js';
import { formatCliPreviewSlot } from '../src/features/settings/cliStatuslinePreview.js';
import { formatCliStatusLineCapsule } from '../backend/cli/render.mjs';

test('weekly_reset slot is registered and placed at the far right of DEFAULT_TOPBAR_SLOTS', () => {
  assert.equal(TOPBAR_SLOT_KEYS.includes('weekly_reset'), true);
  assert.equal(DEFAULT_TOPBAR_SLOTS[DEFAULT_TOPBAR_SLOTS.length - 1], 'weekly_reset');
});

test('resolveWeeklyResetIsoTime prioritizes activePool, then weekly, then Gemini/earliest pool', () => {
  const isoActive = '2026-12-15T12:00:00.000Z';
  const isoWeekly = '2026-12-16T12:00:00.000Z';
  const isoGemini = '2026-12-17T12:00:00.000Z';
  const isoClaude = '2026-12-14T12:00:00.000Z';

  assert.equal(
    resolveWeeklyResetIsoTime({
      activePool: { weeklyResetTime: isoActive },
      weekly: { resetTime: isoWeekly },
      pools: [{ poolKey: 'Gemini', weeklyResetTime: isoGemini }],
    }),
    isoActive
  );

  assert.equal(
    resolveWeeklyResetIsoTime({
      activePool: {},
      weekly: { resetTime: isoWeekly },
      pools: [{ poolKey: 'Gemini', weeklyResetTime: isoGemini }],
    }),
    isoWeekly
  );

  assert.equal(
    resolveWeeklyResetIsoTime({
      pools: [
        { poolKey: 'Claude & GPT', weeklyResetTime: isoClaude },
        { poolKey: 'Gemini', weeklyResetTime: isoGemini },
      ],
    }),
    isoGemini
  );

  assert.equal(
    resolveWeeklyResetIsoTime({
      pools: [{ poolKey: 'Claude & GPT', weeklyResetTime: isoClaude }],
    }),
    isoClaude
  );

  assert.equal(resolveWeeklyResetIsoTime(null), null);
});

test('formatCompactWeeklyCountdown formats days, hours, minutes, <1m, 0m, and invalid inputs', () => {
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');

  const d4h3 = new Date(nowMs + (4 * 24 + 3) * 3600_000 + 25 * 60_000).toISOString();
  assert.deepEqual(formatCompactWeeklyCountdown(d4h3, nowMs), {
    text: '4d 3h',
    remainingMs: (4 * 24 + 3) * 3600_000 + 25 * 60_000,
    isImminent: false,
  });
  assert.equal(formatCompactWeeklyCountdown(d4h3, nowMs, { compact: true }).text, '4d3h');

  const h5m24 = new Date(nowMs + 5 * 3600_000 + 24 * 60_000).toISOString();
  assert.equal(formatCompactWeeklyCountdown(h5m24, nowMs).text, '5h 24m');
  assert.equal(formatCompactWeeklyCountdown(h5m24, nowMs, { compact: true }).text, '5h24m');

  const m42 = new Date(nowMs + 42 * 60_000).toISOString();
  assert.deepEqual(formatCompactWeeklyCountdown(m42, nowMs), {
    text: '42m',
    remainingMs: 42 * 60_000,
    isImminent: true,
  });

  const s30 = new Date(nowMs + 30_000).toISOString();
  assert.equal(formatCompactWeeklyCountdown(s30, nowMs).text, '<1m');
  assert.equal(formatCompactWeeklyCountdown(s30, nowMs).isImminent, true);

  const past = new Date(nowMs - 10_000).toISOString();
  assert.equal(formatCompactWeeklyCountdown(past, nowMs).text, '0m');
  assert.equal(formatCompactWeeklyCountdown(null, nowMs).text, '--');
});

test('resolveCapsuleMetricPresentation renders weekly_reset with clock icon in full mode and compact text in compact mode', () => {
  const futureIso = new Date(Date.now() + (3 * 24 + 5) * 3600_000).toISOString();
  const fullPres = resolveCapsuleMetricPresentation(
    'weekly_reset',
    {
      hasTelemetry: true,
      quotas: { activePool: { weeklyResetTime: futureIso } },
      settings: {},
    },
    RING_CIRCUMFERENCE
  );
  assert.equal(fullPres.hidden, false);
  assert.equal(fullPres.metric, 'weekly_reset');
  assert.equal(fullPres.segClass, 'wm-cap-slot wm-seg-weekly-reset');
  assert.equal(fullPres.textClass, 'wm-slot-text wm-weekly-reset-text');
  assert.equal(fullPres.icon, 'clock');
  assert.match(fullPres.text, /^\d+d \d+h$/);

  const compactPres = resolveCapsuleMetricPresentation(
    'weekly_reset',
    {
      hasTelemetry: true,
      quotas: { activePool: { weeklyResetTime: futureIso } },
      settings: { capsuleSlotConfigs: { weekly_reset: { density: 'compact', graphic: 'text' } } },
    },
    RING_CIRCUMFERENCE
  );
  assert.equal(compactPres.icon, '');
  assert.match(compactPres.text, /^\d+d\d+h$/);

  const emptyPres = resolveCapsuleMetricPresentation(
    'weekly_reset',
    { hasTelemetry: false, settings: {} },
    RING_CIRCUMFERENCE
  );
  assert.equal(emptyPres.text, '--');
});

test('CLI preview and backend CLI statusline render weekly_reset cleanly', () => {
  const futureIso = new Date(Date.now() + (2 * 24 + 6) * 3600_000).toISOString();
  const preview = formatCliPreviewSlot('weekly_reset', {
    quotas: { activePool: { weeklyResetTime: futureIso } },
    settings: {},
  });
  assert.match(preview.text, /^\d+d \d+h$/);

  const cliOut = formatCliStatusLineCapsule(
    {
      hasTelemetry: true,
      quotas: { activePool: { weeklyResetTime: futureIso } },
      settings: { cliStatusLineSlots: ['context', 'weekly_reset'] },
    },
    { useColor: false, width: 120, locale: 'zh-CN' }
  );
  assert.match(cliOut, /\d+d \d+h/);
});
