/**
 * @fileoverview 跨 Backend / Frontend / CLI 共用的纯展示阈值、紧凑格式化、第三方配额分池与精确整数缩放规则。
 */

import {
  METRIC_STAGE_FAMILY_DEFS,
  normalizePromptCacheAlertEnabled,
  normalizePromptCacheMinContextPct,
  normalizePromptCacheWarnBeforeSec,
  resolveMetricStageRule,
  resolvePromptCacheTtlSec,
} from './settings-normalization.mjs';

export const THIRD_PARTY_POOL_RE =
  /3p|claude|anthropic|fable|gpt|openai|oss|sonnet|opus|haiku|third[-_\s]?party/i;

/**
 * 判断模型或配额桶文本是否归属第三方模型池（Claude & GPT / OSS / 3P）。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isThirdPartyPoolText(text) {
  return THIRD_PARTY_POOL_RE.test(String(text || ''));
}

function mapStageColorTokenToTier(colorToken) {
  if (colorToken === 'ok') return 'good';
  if (colorToken === 'info') return 'info';
  if (colorToken === 'warn') return 'warn';
  if (colorToken === 'danger') return 'danger';
  if (colorToken === 'accent') return 'accent';
  if (colorToken === 'violet') return 'violet';
  if (colorToken === 'rose') return 'rose';
  if (typeof colorToken === 'string' && colorToken.startsWith('#')) return 'custom';
  return '';
}

/**
 * 统一评估 6 大类指标（`speed` / `ttft` / `cost` / `cache` / `context` / `quota`）的当前阶段与着色语义。
 *
 * @param {'speed'|'ttft'|'cost'|'cache'|'context'|'quota'} family
 * @param {number|null|undefined} rawValue
 * @param {object|null|undefined} [settings]
 * @param {{ promptTokens?: number|null, isRemainingPct?: boolean }} [options]
 * @returns {{ stageIndex: number, tier: string, colorToken: string, customHex: string, toneClass: string }}
 */
export function evaluateMetricStage(family, rawValue, settings = null, options = {}) {
  const def = METRIC_STAGE_FAMILY_DEFS[family];
  const empty = { stageIndex: -1, tier: 'muted', colorToken: 'none', customHex: '', toneClass: 'tone-muted' };
  if (!def) return empty;
  if (rawValue == null || !Number.isFinite(Number(rawValue))) {
    if (family === 'cost') {
      return { stageIndex: -1, tier: '', colorToken: 'none', customHex: '', toneClass: '' };
    }
    return empty;
  }
  let v = Number(rawValue);
  if (family === 'speed' && v <= 0) return empty;
  if (family === 'ttft' && v < 0) return empty;
  if (family === 'cache' && options.promptTokens != null && Number(options.promptTokens) <= 0 && v <= 0) {
    return empty;
  }
  if (family === 'quota' && options.isRemainingPct) {
    v = Math.max(0, Math.min(100, 100 - v));
  }

  const rule = resolveMetricStageRule(family, settings);
  const thresholds = rule.thresholds;
  let stageIndex = rule.colors.length - 1;
  if (def.direction === 'asc') {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (v >= thresholds[i]) {
        stageIndex = i;
        break;
      }
    }
  } else {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (v < thresholds[i]) {
        stageIndex = i;
        break;
      }
    }
  }

  const colorToken = rule.colors[stageIndex] || 'none';
  const customHex = colorToken.startsWith('#') ? colorToken : '';
  const tier = mapStageColorTokenToTier(colorToken);
  const toneClass = tier ? `tone-${tier}` : '';
  return { stageIndex, tier, colorToken, customHex, toneClass };
}

/**
 * 输出速度语义色阶分类（支持用户全局 3/4 档自定义规则，默认 4 档）。
 */
export function classifySpeedTier(tokPerSec, settings = null) {
  return evaluateMetricStage('speed', tokPerSec, settings).tier;
}

/**
 * 缓存命中率语义色阶分类（支持用户全局 3/4 档自定义规则，默认 4 档）。
 */
export function classifyCacheTier(cacheHitPct, promptTokens = null, settings = null) {
  return evaluateMetricStage('cache', cacheHitPct, settings, { promptTokens }).tier;
}

/**
 * 单步/会话费用语义色阶分类（支持用户全局 3/4 档自定义规则，默认 3 档）。
 */
export function classifyStepCostTier(costUsd, settings = null) {
  return evaluateMetricStage('cost', costUsd, settings).tier;
}

/**
 * 首字延迟语义色阶分类（支持用户全局 3/4 档自定义规则，默认 3 档）。
 */
export function classifyTtftTier(ttftSec, settings = null) {
  return evaluateMetricStage('ttft', ttftSec, settings).tier;
}

export function formatCompactTokens(num) {
  const n = Number(num || 0);
  // 阈值取四舍五入后恰好进位的临界点，避免出现 "1000.0k" / "1000.0M"
  if (n >= 999_950_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactCapsuleCost(costUsd, { stripCurrency = false } = {}) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '--';
  const val = Math.max(0, Number(costUsd));
  const prefix = stripCurrency ? '' : '$';
  if (val === 0) return `${prefix}0.00`;
  if (val < 0.001) return `<${prefix}0.001`;
  if (val < 0.9995) return `${prefix}${val.toFixed(3)}`;
  if (val < 99.995) return `${prefix}${val.toFixed(2)}`;
  return `${prefix}${Math.round(val)}`;
}

export function formatCompactCapsuleTtft(ttftSec, { stripUnit = false } = {}) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) {
    return stripUnit ? '--' : '--s';
  }
  const val = Number(ttftSec);
  const unit = stripUnit ? '' : 's';
  if (val < 0.995) return `${val.toFixed(2)}${unit}`;
  if (val < 99.95) return `${val.toFixed(1)}${unit}`;
  return `${Math.round(val)}${unit}`;
}

/**
 * 格式化百分比数值文本：常规值保留 1 位小数，将边界值 `0.0` / `100.0` 收口为整数 `0` / `100`。
 *
 * @param {number|string|null|undefined} value
 * @param {{ withSymbol?: boolean }} [options]
 * @returns {string}
 */
export function formatPctNumber(value, { withSymbol = false } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return withSymbol ? '0%' : '0';
  const rounded = Math.round(num * 10) / 10;
  const str =
    Math.abs(rounded) < 1e-9
      ? '0'
      : Math.abs(rounded - 100) < 1e-9
        ? '100'
        : rounded.toFixed(1);
  return withSymbol ? `${str}%` : str;
}

export function stripMetricUnitText(rawText) {
  const str = String(rawText ?? '').trim();
  if (!str) return '';
  return str
    .replace(/^\$/u, '')
    .replace(/^<\$/u, '<')
    .replace(/\s*(?:tok\/s|t\/s|ms|s|%|tok)$/i, '')
    .trim();
}

function readPool5hRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.remainingPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function readPoolWeeklyRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function isArgonPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Argon' || pool.family === 'Argon') return true;
  return /\bargon\b/i.test(String(pool.poolKey || pool.poolLabel || pool.family || ''));
}

function isClaudePoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Claude & GPT' || pool.family === 'Claude & GPT') return true;
  return isThirdPartyPoolText(pool.poolKey || pool.poolLabel || pool.family || '');
}

function hasPoolQuotaNumbers(pool) {
  if (!pool || typeof pool !== 'object' || pool.isAvailable === false) return false;
  return readPool5hRemainingPct(pool) != null || readPoolWeeklyRemainingPct(pool) != null;
}

/**
 * 判断当前配额摘要中是否至少存在一个返回了真实数值配额的可用配额池。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasAnyAvailableQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some(hasPoolQuotaNumbers)) return true;
  if (hasPoolQuotaNumbers(quotas.activePool)) return true;
  if (readPool5hRemainingPct(quotas.weekly) != null) return true;
  return false;
}

/**
 * 判断当前配额摘要中是否存在可用的 Claude & GPT 配额池。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasClaudeQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some((p) => isClaudePoolObject(p) && hasPoolQuotaNumbers(p))) {
    return true;
  }
  if (isClaudePoolObject(quotas.activePool) && hasPoolQuotaNumbers(quotas.activePool)) {
    return true;
  }
  return false;
}

/**
 * 判断当前配额摘要中是否存在独立的 Argon 周限配额池（如 Google AI Pro 账号）。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasArgonWeeklyQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const argonPool = pools.find(isArgonPoolObject);
  if (argonPool && readPoolWeeklyRemainingPct(argonPool) != null) {
    return true;
  }
  const activePool = quotas.activePool;
  if (activePool && isArgonPoolObject(activePool) && readPoolWeeklyRemainingPct(activePool) != null) {
    return true;
  }
  return false;
}

/**
 * 解析胶囊指定配额槽位（`quota_auto` / `gemini_5h` / `gemini_weekly` / `argon_weekly` / `claude_5h` / `claude_weekly`）的整数剩余百分比。
 *
 * @param {object|null|undefined} quotas
 * @param {string} slotKey
 * @returns {number|null}
 */
export function resolveCapsuleQuotaSlotPct(quotas, slotKey) {
  if (!quotas || typeof quotas !== 'object') return null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;
  const weekly = quotas.weekly || null;

  if (slotKey === 'quota_auto') {
    const candidates = [];
    const active5h = readPool5hRemainingPct(activePool);
    if (active5h != null) {
      candidates.push(active5h);
    }
    const activeWk = readPoolWeeklyRemainingPct(activePool);
    if (activeWk != null) {
      candidates.push(activeWk);
    }
    const legacyWeekly = readPool5hRemainingPct(weekly);
    if (!candidates.length && legacyWeekly != null) {
      candidates.push(legacyWeekly);
    }
    if (!candidates.length && pools.length > 0) {
      for (const p of pools) {
        const p5h = readPool5hRemainingPct(p);
        if (p5h != null) candidates.push(p5h);
        const pWk = readPoolWeeklyRemainingPct(p);
        if (pWk != null) candidates.push(pWk);
      }
    }
    if (!candidates.length) return null;
    return Math.max(0, Math.min(100, Math.round(Math.min(...candidates))));
  }

  if (slotKey === 'argon_weekly') {
    const argonPool = pools.find(isArgonPoolObject);
    let argonPct = readPoolWeeklyRemainingPct(argonPool);
    if (argonPct == null && isArgonPoolObject(activePool)) {
      argonPct = readPoolWeeklyRemainingPct(activePool);
    }
    if (argonPct == null || !Number.isFinite(argonPct)) return null;
    return Math.max(0, Math.min(100, Math.round(argonPct)));
  }

  const isClaude = slotKey.startsWith('claude_');
  const isWeekly = slotKey.endsWith('_weekly');
  let rawPct = null;

  if (isClaude) {
    const claudePool =
      pools.find((p) => p?.poolKey === 'Claude & GPT') ||
      pools.find((p) => isThirdPartyPoolText(p?.poolKey || p?.poolLabel || ''));
    const cand = isWeekly ? readPoolWeeklyRemainingPct(claudePool) : claudePool?.remainingPct;
    if (cand != null && Number.isFinite(Number(cand))) {
      rawPct = Number(cand);
    } else if (activePool && isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')) {
      const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
      if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
    }
  } else {
    const stdGemini =
      pools.find((p) => p?.poolKey === 'Gemini') ||
      pools.find(
        (p) =>
          /gemini/i.test(String(p?.poolKey || p?.poolLabel || '')) &&
          !/carbon|argon/i.test(String(p?.poolKey || ''))
      );
    const geminiFamilyPools = pools.filter((p) =>
      /gemini|carbon|argon/i.test(String(p?.poolKey || p?.poolLabel || ''))
    );
    const primaryCand = isWeekly ? readPoolWeeklyRemainingPct(stdGemini) : stdGemini?.remainingPct;
    if (primaryCand != null && Number.isFinite(Number(primaryCand))) {
      rawPct = Number(primaryCand);
    } else {
      const familyVals = geminiFamilyPools
        .map((p) => (isWeekly ? readPoolWeeklyRemainingPct(p) : p?.remainingPct))
        .filter((v) => v != null && Number.isFinite(Number(v)))
        .map(Number);
      if (familyVals.length > 0) {
        rawPct = Math.min(...familyVals);
      } else if (
        activePool &&
        !isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')
      ) {
        const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
        if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
      }
      if (
        rawPct == null &&
        isWeekly &&
        weekly &&
        !isThirdPartyPoolText(weekly.poolFamily || '') &&
        weekly.remainingPct != null &&
        Number.isFinite(Number(weekly.remainingPct))
      ) {
        rawPct = Number(weekly.remainingPct);
      }
    }
  }

  if (rawPct == null || !Number.isFinite(rawPct)) return null;
  return Math.max(0, Math.min(100, Math.round(rawPct)));
}

/**
 * 解析当前配额快照中的周额度重置 ISO 时间戳（优先当前活跃池，其次全局 weekly，其次 Gemini/任意可用池）。
 *
 * @param {object|null|undefined} quotas
 * @returns {string|null}
 */
export function resolveWeeklyResetIsoTime(quotas) {
  if (!quotas || typeof quotas !== 'object') return null;
  const isValidIso = (val) => {
    if (typeof val !== 'string' || !val.trim()) return false;
    const ms = Date.parse(val);
    return Number.isFinite(ms) && ms > 0;
  };
  const activePool = quotas.activePool;
  if (activePool && isValidIso(activePool.weeklyResetTime)) {
    return activePool.weeklyResetTime;
  }
  const weekly = quotas.weekly;
  if (weekly && isValidIso(weekly.resetTime)) {
    return weekly.resetTime;
  }
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const geminiPool = pools.find(
    (p) =>
      isValidIso(p?.weeklyResetTime) &&
      /gemini|carbon|argon/i.test(String(p?.poolKey || p?.poolLabel || ''))
  );
  if (geminiPool) return geminiPool.weeklyResetTime;
  let earliestIso = null;
  let earliestMs = Infinity;
  for (const p of pools) {
    if (!isValidIso(p?.weeklyResetTime)) continue;
    const ms = Date.parse(p.weeklyResetTime);
    if (ms < earliestMs) {
      earliestMs = ms;
      earliestIso = p.weeklyResetTime;
    }
  }
  return earliestIso;
}

/**
 * 格式化适用于胶囊槽位与 CLI 状态栏的紧凑周额度重置倒计时（如 `4d 3h` / `5h 24m` / `42m` / `<1m`）。
 *
 * @param {string|null|undefined} isoTime
 * @param {number} [nowMs=Date.now()]
 * @param {{ compact?: boolean }} [options]
 * @returns {{ text: string, remainingMs: number|null, isImminent: boolean }}
 */
export function formatCompactWeeklyCountdown(
  isoTime,
  nowMs = Date.now(),
  { compact = false } = {}
) {
  if (!isoTime) {
    return { text: '--', remainingMs: null, isImminent: false };
  }
  const targetMs = Date.parse(isoTime);
  if (!Number.isFinite(targetMs) || targetMs <= 0) {
    return { text: '--', remainingMs: null, isImminent: false };
  }
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return { text: '0m', remainingMs: 0, isImminent: true };
  }
  if (diffMs < 60_000) {
    return { text: '<1m', remainingMs: diffMs, isImminent: true };
  }
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const isImminent = diffMs <= 3_600_000;

  if (days > 0) {
    return {
      text: compact ? `${days}d${hours}h` : `${days}d ${hours}h`,
      remainingMs: diffMs,
      isImminent,
    };
  }
  if (hours > 0) {
    return {
      text: compact ? `${hours}h${minutes}m` : `${hours}h ${minutes}m`,
      remainingMs: diffMs,
      isImminent,
    };
  }
  return {
    text: `${minutes}m`,
    remainingMs: diffMs,
    isImminent,
  };
}

/**
 * 使用最大余数法（Hamilton 方法）将各非零分桶等比缩放至目标整数总和，
 * 保证 0 值通道绝不被凭空分配余数，且缩放后各分桶之和精确等于 `targetTotal`。
 *
 * @param {Record<string, number>} buckets
 * @param {readonly string[]} keys
 * @param {number} targetTotal
 * @returns {Record<string, number>}
 */
export function scaleBucketsExact(buckets, keys, targetTotal) {
  const safeTarget = Math.max(0, Math.round(Number(targetTotal || 0)));
  const out = {};
  let currentSum = 0;
  for (const k of keys) {
    const val = Math.max(0, Number(buckets[k] || 0));
    out[k] = val;
    currentSum += val;
  }
  if (safeTarget === 0 || currentSum <= 0) {
    for (const k of keys) out[k] = 0;
    return out;
  }
  if (currentSum === safeTarget) {
    for (const k of keys) out[k] = Math.round(out[k]);
    return out;
  }
  const remainders = [];
  let assigned = 0;
  for (const k of keys) {
    const rawVal = out[k];
    if (rawVal <= 0) {
      out[k] = 0;
      continue;
    }
    const exact = (rawVal * safeTarget) / currentSum;
    const floored = Math.floor(exact);
    out[k] = floored;
    assigned += floored;
    remainders.push({ key: k, rem: exact - floored, orig: rawVal });
  }
  const diff = safeTarget - assigned;
  if (diff > 0 && remainders.length > 0) {
    remainders.sort((a, b) => b.rem - a.rem || b.orig - a.orig);
    for (let i = 0; i < diff; i++) {
      out[remainders[i % remainders.length].key] += 1;
    }
  }
  return out;
}

/**
 * 将剩余缓存秒数格式化为紧凑倒计时文本（如 `4m12s`、`45s`、`1h05m`）。
 *
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatPromptCacheCountdown(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m${String(remSec).padStart(2, '0')}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}h${String(remMin).padStart(2, '0')}m` : `${hrs}h`;
}

export function formatPromptCacheContextSummary(contextPct, contextTokens = 0) {
  const pctNum = Number(contextPct);
  const tokNum = Math.max(0, Number(contextTokens || 0));
  const hasPct = Number.isFinite(pctNum) && pctNum > 0;
  const pctStr = hasPct ? `${Math.round(pctNum)}%` : '';
  const tokStr = tokNum > 0 ? formatCompactTokens(tokNum) : '';
  if (pctStr && tokStr) return `${pctStr} (${tokStr})`;
  return pctStr || tokStr || '0%';
}

/**
 * 统一评估主会话 Prompt Cache 参考状态与临期触发条件（跨后端通知调度、胶囊槽位、上下文徽章与浮层提醒共用）。
 *
 * @param {Record<string, any> | null | undefined} promptCache
 * @param {Record<string, any> | null | undefined} settings
 * @param {number} [nowMs=Date.now()]
 */
export function evaluatePromptCacheStatus(promptCache, settings = null, nowMs = Date.now()) {
  const enabled = normalizePromptCacheAlertEnabled(settings?.promptCacheAlertEnabled);
  const minContextPct = normalizePromptCacheMinContextPct(settings?.promptCacheMinContextPct);
  const configuredWarnSec = normalizePromptCacheWarnBeforeSec(settings?.promptCacheWarnBeforeSec);
  const contextTokens = Math.max(0, Number(promptCache?.contextTokens || 0));
  const contextLimitTokens = Math.max(0, Number(promptCache?.contextLimitTokens || 0));
  const rawPct = Number(promptCache?.contextPct);
  const contextPct =
    Number.isFinite(rawPct) && rawPct > 0
      ? Math.round(rawPct * 10) / 10
      : contextLimitTokens > 0 && contextTokens > 0
        ? Math.round((contextTokens / contextLimitTokens) * 1000) / 10
        : 0;
  const base = {
    enabled,
    state: 'disabled', // 'disabled' | 'idle_empty' | 'model_disabled' | 'running' | 'compacted' | 'below_threshold' | 'warm' | 'expiring' | 'expired'
    toneClass: '',
    tier: 'muted',
    ttlSec: 0,
    ttlSource: 'disabled',
    warnBeforeSec: configuredWarnSec,
    minContextPct,
    elapsedSec: 0,
    remainingSec: 0,
    shouldAlert: false,
    cycleKey: '',
    lastTouchMs: 0,
    cascadeId: String(promptCache?.cascadeId || ''),
    title: String(promptCache?.title || ''),
    hasRunningSubagents: Boolean(promptCache?.hasRunningSubagents),
    waitingApproval: Boolean(promptCache?.waitingApproval),
    contextTokens,
    contextPct,
    modelLabel: String(promptCache?.modelLabel || ''),
    modelFamily: String(promptCache?.modelFamily || 'Other'),
    modelGroupId: String(promptCache?.modelGroupId || ''),
  };

  if (!enabled) return base;
  if (!promptCache || typeof promptCache !== 'object') {
    return { ...base, state: 'idle_empty' };
  }

  const lastTouchMs = Number(promptCache.lastTouchMs || 0);
  const resolvedTtl = resolvePromptCacheTtlSec(promptCache, settings);
  const ttlSec = resolvedTtl.ttlSec;
  const effectiveWarnSec = ttlSec > 0 ? Math.min(configuredWarnSec, Math.max(15, ttlSec - 10)) : configuredWarnSec;
  const common = {
    ...base,
    ttlSec,
    ttlSource: resolvedTtl.source,
    warnBeforeSec: effectiveWarnSec,
    lastTouchMs: lastTouchMs > 0 ? Math.floor(lastTouchMs) : 0,
    modelFamily: resolvedTtl.family,
    cycleKey:
      promptCache.cascadeId && lastTouchMs > 0
        ? `${String(promptCache.cascadeId).toLowerCase()}:${Math.floor(lastTouchMs)}`
        : '',
  };

  if (ttlSec <= 0) {
    return { ...common, state: 'model_disabled' };
  }
  if (promptCache.isMainRunning === true) {
    return { ...common, state: 'running', toneClass: 'tone-info', tier: 'info' };
  }
  if (!(lastTouchMs > 0)) {
    return { ...common, state: 'idle_empty' };
  }
  if (promptCache.lastStepIsCompaction === true) {
    return { ...common, state: 'compacted' };
  }
  if (minContextPct > 0 && common.contextPct < minContextPct) {
    return { ...common, state: 'below_threshold' };
  }

  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsedSec = Math.max(0, Math.floor((safeNow - lastTouchMs) / 1000));
  const remainingSec = ttlSec - elapsedSec;

  if (remainingSec <= 0) {
    return {
      ...common,
      state: 'expired',
      toneClass: 'tone-danger',
      tier: 'danger',
      elapsedSec,
      remainingSec: 0,
      shouldAlert: false,
    };
  }

  if (remainingSec <= effectiveWarnSec) {
    return {
      ...common,
      state: 'expiring',
      toneClass: 'tone-warn',
      tier: 'warn',
      elapsedSec,
      remainingSec,
      shouldAlert: !common.hasRunningSubagents && !common.waitingApproval,
    };
  }

  return {
    ...common,
    state: 'warm',
    toneClass: 'tone-good',
    tier: 'good',
    elapsedSec,
    remainingSec,
    shouldAlert: false,
  };
}
