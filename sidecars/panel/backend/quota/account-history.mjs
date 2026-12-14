/**
 * @fileoverview Compact, collinear-compressed per-account quota history store
 * (`quota/account-history.mjs`).
 *
 * Records 5-hour and weekly remaining-percentage trajectories across quota pools
 * for the active host account (from live telemetry) and saved backup accounts
 * (from scheduled OAuth refreshes). Bootstraps initial history from existing
 * `quota_reservation_state.json` observations when available.
 */


import { parseIsoMs } from '../metrics/measurement.mjs';
import {
  ACCOUNT_QUOTA_HISTORY_FILE,
  QUOTA_RESERVATION_STATE_FILE,
  lsRuntimeEndpoint,
} from '../core/environment.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';

const AQH_SCHEMA_VERSION = 1;
const AQH_MAX_ACCOUNTS = 32;
const AQH_MAX_POOLS_PER_ACCOUNT = 8;
const AQH_MAX_POINTS_PER_POOL = 1600;
const AQH_PERSIST_MIN_INTERVAL_MS = 5000;
const AQH_RESET_DRIFT_PERSIST_MS = 30 * 60_000;
const AQH_CHANGE_EPSILON_PCT = 0.05;
const AQH_MAX_FLAT_MERGE_GAP_MS = 6 * 3600 * 1000;
const AQH_LEGACY_POOL_RECENCY_MS = 24 * 3600 * 1000;
const AQH_POOL_SORT_ORDER = Object.freeze({ Gemini: 0, Argon: 1, Carbon: 2, 'Claude & GPT': 3 });

function aqhNormStr(raw, maxLen = 80) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : '';
}

function aqhNormalizeResetIso(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(Math.floor(raw)).toISOString();
  }
  const ms = parseIsoMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : '';
}

function aqhNormalizeTierMeta(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const tierId = aqhNormStr(raw.tierId, 64);
  const tierName = aqhNormStr(raw.tierName, 80);
  const tierMultiplier = aqhNormStr(raw.tierMultiplier, 16);
  const planName = aqhNormStr(raw.planName, 80);
  return {
    ...(tierId ? { tierId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(tierMultiplier ? { tierMultiplier } : {}),
    ...(planName ? { planName } : {}),
  };
}

function aqhNormalizeSnapshotPools(rawPools) {
  if (!Array.isArray(rawPools) || rawPools.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawPools.length && out.length < AQH_MAX_POOLS_PER_ACCOUNT; i++) {
    const p = rawPools[i];
    const pk = aqhNormStr(p?.poolKey || p?.family || p?.poolLabel || '', 64);
    if (!pk || pk === 'Unknown' || seen.has(pk)) continue;
    const r5h = aqhClampPct(p?.remainingPct ?? p?.remaining5hPct);
    const rWk = aqhClampPct(p?.weeklyRemainingPct ?? p?.remainingWeeklyPct);
    if (r5h === null && rWk === null) continue;
    seen.add(pk);
    const resetTime = aqhNormalizeResetIso(p?.resetTime || p?.reset5h);
    const weeklyResetTime = aqhNormalizeResetIso(p?.weeklyResetTime || p?.resetWeekly);
    out.push({
      poolKey: pk,
      poolLabel: aqhNormStr(p?.poolLabel || pk, 80) || pk,
      ...(r5h !== null ? { remainingPct: r5h } : {}),
      ...(rWk !== null ? { weeklyRemainingPct: rWk } : {}),
      ...(resetTime ? { resetTime } : {}),
      ...(weeklyResetTime ? { weeklyResetTime } : {}),
    });
  }
  return out;
}

function aqhNormalizePersistedSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pools = aqhNormalizeSnapshotPools(raw.pools);
  const tierMeta = aqhNormalizeTierMeta(raw);
  const hasTier = Object.keys(tierMeta).length > 0;
  if (pools.length === 0 && !hasTier) return null;
  const fetchedAt = Number.isFinite(Number(raw.fetchedAt)) && Number(raw.fetchedAt) > 0
    ? Math.floor(Number(raw.fetchedAt))
    : 0;
  return {
    pools,
    fetchedAt,
    ...tierMeta,
  };
}

function aqhSnapshotsMateriallyEqual(prev, next) {
  if (!prev || !next) return false;
  if (
    (prev.tierId || '') !== (next.tierId || '') ||
    (prev.tierName || '') !== (next.tierName || '') ||
    (prev.tierMultiplier || '') !== (next.tierMultiplier || '') ||
    (prev.planName || '') !== (next.planName || '')
  ) {
    return false;
  }
  const prevPools = Array.isArray(prev.pools) ? prev.pools : [];
  const nextPools = Array.isArray(next.pools) ? next.pools : [];
  if (prevPools.length !== nextPools.length) return false;
  for (let i = 0; i < nextPools.length; i++) {
    const a = prevPools[i];
    const b = nextPools[i];
    if (a.poolKey !== b.poolKey || a.poolLabel !== b.poolLabel) return false;
    const a5 = a.remainingPct ?? null;
    const b5 = b.remainingPct ?? null;
    const aw = a.weeklyRemainingPct ?? null;
    const bw = b.weeklyRemainingPct ?? null;
    if (!aqhSameVal(a5, b5) || !aqhSameVal(aw, bw)) return false;
    const aR5 = parseIsoMs(a.resetTime);
    const bR5 = parseIsoMs(b.resetTime);
    if (Boolean(aR5) !== Boolean(bR5) || Math.abs(aR5 - bR5) > AQH_RESET_DRIFT_PERSIST_MS) {
      return false;
    }
    const aRw = parseIsoMs(a.weeklyResetTime);
    const bRw = parseIsoMs(b.weeklyResetTime);
    if (Boolean(aRw) !== Boolean(bRw) || Math.abs(aRw - bRw) > AQH_RESET_DRIFT_PERSIST_MS) {
      return false;
    }
  }
  return true;
}

function aqhSynthesizeLegacySnapshot(acc) {
  if (!acc || !(acc.pools instanceof Map) || acc.pools.size === 0) return null;
  let maxLastTs = 0;
  const candidates = [];
  for (const [pk, pVal] of acc.pools.entries()) {
    const pts = pVal?.points;
    if (!Array.isArray(pts) || pts.length === 0) continue;
    const last = pts[pts.length - 1];
    const lastTs = Number(last?.[0]) || 0;
    if (lastTs <= 0) continue;
    if (lastTs > maxLastTs) maxLastTs = lastTs;
    candidates.push({ pk, pVal, last, lastTs });
  }
  if (candidates.length === 0 || maxLastTs <= 0) return null;
  const pools = [];
  for (const { pk, pVal, last, lastTs } of candidates) {
    if (maxLastTs - lastTs > AQH_LEGACY_POOL_RECENCY_MS) continue;
    const r5h = aqhClampPct(last[1]);
    const rWk = aqhClampPct(last[2]);
    if (r5h === null && rWk === null) continue;
    const resetTime = pVal.reset5hMs > 0 ? new Date(pVal.reset5hMs).toISOString() : '';
    const weeklyResetTime = pVal.resetWeeklyMs > 0 ? new Date(pVal.resetWeeklyMs).toISOString() : '';
    pools.push({
      poolKey: pk,
      poolLabel: String(pVal.label || pk),
      ...(r5h !== null ? { remainingPct: r5h } : {}),
      ...(rWk !== null ? { weeklyRemainingPct: rWk } : {}),
      ...(resetTime ? { resetTime } : {}),
      ...(weeklyResetTime ? { weeklyResetTime } : {}),
    });
  }
  if (pools.length === 0) return null;
  pools.sort(
    (a, b) =>
      (AQH_POOL_SORT_ORDER[a.poolKey] ?? 99) - (AQH_POOL_SORT_ORDER[b.poolKey] ?? 99) ||
      a.poolKey.localeCompare(b.poolKey)
  );
  return {
    pools,
    fetchedAt: maxLastTs,
  };
}

function aqhClampPct(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.round(Math.max(0, Math.min(100, num)) * 10) / 10;
}

function aqhNormEmail(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function aqhSameVal(a, b) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) < AQH_CHANGE_EPSILON_PCT;
}

const AQH_IMPULSE_MAX_SPAN_MS = 20 * 60_000;
const AQH_IMPULSE_MIN_JUMP_PCT = 3;
const AQH_IMPULSE_MAX_NEIGHBOR_DIFF_PCT = 1.2;

function aqhIsIsolatedUpwardImpulse(prevVal, curVal, nextVal) {
  if (prevVal === null || curVal === null || nextVal === null) return false;
  return (
    curVal - prevVal >= AQH_IMPULSE_MIN_JUMP_PCT &&
    curVal - nextVal >= AQH_IMPULSE_MIN_JUMP_PCT &&
    Math.abs(nextVal - prevVal) <= AQH_IMPULSE_MAX_NEIGHBOR_DIFF_PCT
  );
}

/**
 * Removes isolated single-sample upward spikes (e.g. cross-account `init` seed events
 * where remaining % momentarily jumps `94.8 -> 100 -> 94.7` within minutes and snaps
 * right back to the pre-spike trajectory).
 */
export function sanitizeQuotaHistoryPoints(points) {
  if (!Array.isArray(points) || points.length < 3) return false;
  let removed = false;
  let i = 1;
  while (i < points.length - 1) {
    const prev = points[i - 1];
    const cur = points[i];
    const next = points[i + 1];
    const spanMs = next[0] - prev[0];
    if (
      spanMs >= 0 &&
      spanMs <= AQH_IMPULSE_MAX_SPAN_MS &&
      (aqhIsIsolatedUpwardImpulse(prev[1], cur[1], next[1]) ||
        aqhIsIsolatedUpwardImpulse(prev[2], cur[2], next[2]))
    ) {
      points.splice(i, 1);
      removed = true;
      if (i > 1) i -= 1;
      continue;
    }
    i += 1;
  }
  return removed;
}

function aqhDownsamplePoints(points, targetLen) {
  if (points.length <= targetLen) return points;
  const keepRecent = Math.floor(targetLen * 0.65);
  const oldEnd = points.length - keepRecent;
  // Keep the oldest sample plus up to four extrema per chronological bucket.
  const buckets = Math.floor((targetLen - keepRecent - 1) / 4);
  const stride = Math.ceil((oldEnd - 1) / buckets);
  const compacted = [points[0]];
  for (let start = 1; start < oldEnd; start += stride) {
    const end = Math.min(oldEnd, start + stride);
    const indices = new Set();
    for (const column of [1, 2]) {
      let min = -1;
      let max = -1;
      for (let i = start; i < end; i++) {
        const value = points[i][column];
        if (value == null) continue;
        if (min < 0 || value < points[min][column]) min = i;
        if (max < 0 || value > points[max][column]) max = i;
      }
      if (min >= 0) {
        indices.add(min);
        indices.add(max);
      }
    }
    for (const i of [...indices].sort((a, b) => a - b)) compacted.push(points[i]);
  }
  for (let i = oldEnd; i < points.length; i++) {
    compacted.push(points[i]);
  }
  return compacted;
}

function aqhAppendPoint(points, tsMs, r5h, rWk) {
  const len = points.length;
  if (len === 0) {
    points.push([tsMs, r5h, rWk]);
    return true;
  }
  const last = points[len - 1];
  if (tsMs < last[0]) {
    return false;
  }
  const resolved5h = r5h !== null ? r5h : last[1];
  const resolvedWk = rWk !== null ? rWk : last[2];
  if (tsMs === last[0]) {
    if (!aqhSameVal(last[1], resolved5h) || !aqhSameVal(last[2], resolvedWk)) {
      last[1] = resolved5h;
      last[2] = resolvedWk;
      return true;
    }
    return false;
  }
  const unchanged = aqhSameVal(last[1], resolved5h) && aqhSameVal(last[2], resolvedWk);
  if (unchanged && len >= 2) {
    const prev = points[len - 2];
    const prevSame = aqhSameVal(prev[1], resolved5h) && aqhSameVal(prev[2], resolvedWk);
    if (prevSame && tsMs - prev[0] <= AQH_MAX_FLAT_MERGE_GAP_MS) {
      // Collinear flat segment: advance trailing endpoint timestamp in place
      if (tsMs - last[0] < 60_000) return false;
      last[0] = tsMs;
      return true;
    }
  }
  if (unchanged && tsMs - last[0] < 10 * 60_000) {
    return false;
  }
  points.push([tsMs, resolved5h, resolvedWk]);
  if (points.length > AQH_MAX_POINTS_PER_POOL) {
    const trimmed = aqhDownsamplePoints(points, Math.floor(AQH_MAX_POINTS_PER_POOL * 0.8));
    points.length = 0;
    for (let i = 0; i < trimmed.length; i++) points.push(trimmed[i]);
  }
  return true;
}

export function createAccountQuotaHistoryTracker({
  loadState = () => null,
  saveState = () => {},
  loadSeedEvents = () => null,
} = {}) {
  const accountsMap = new Map();
  let latestHostEmail = '';
  let hydrated = false;
  let seededFromQr = false;
  let lastPersistMs = 0;
  let dirty = false;
  let snapshotTouched = false;
  let historyRevision = 1;

  function ensureAccountEntry(email, nowMs) {
    let acc = accountsMap.get(email);
    if (acc) {
      acc.updatedAtMs = nowMs;
      return acc;
    }
    if (accountsMap.size >= AQH_MAX_ACCOUNTS) {
      let oldestEmail = null;
      let oldestTs = Infinity;
      for (const [k, v] of accountsMap.entries()) {
        if ((v.updatedAtMs || 0) < oldestTs) {
          oldestTs = v.updatedAtMs || 0;
          oldestEmail = k;
        }
      }
      if (oldestEmail) accountsMap.delete(oldestEmail);
    }
    acc = { updatedAtMs: nowMs, pools: new Map(), latestSnapshot: null };
    accountsMap.set(email, acc);
    return acc;
  }

  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = loadState();
      if (raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object') {
        seededFromQr = Boolean(raw.seededFromQr);
        for (const [rawEmail, accVal] of Object.entries(raw.accounts)) {
          const email = aqhNormEmail(rawEmail);
          if (!email || !accVal || typeof accVal !== 'object') continue;
          const poolsMap = new Map();
          for (const [pk, pVal] of Object.entries(accVal.pools || {})) {
            if (!pk || !pVal || !Array.isArray(pVal.points)) continue;
            const cleanPts = [];
            for (let i = 0; i < pVal.points.length; i++) {
              const pt = pVal.points[i];
              if (!Array.isArray(pt) || !(Number(pt[0]) > 0)) continue;
              const r5 = aqhClampPct(pt[1]);
              const rw = aqhClampPct(pt[2]);
              if (r5 === null && rw === null) continue;
              cleanPts.push([Math.floor(Number(pt[0])), r5, rw]);
            }
            if (cleanPts.length > 0) {
              if (sanitizeQuotaHistoryPoints(cleanPts)) {
                dirty = true;
              }
              poolsMap.set(pk, {
                label: String(pVal.label || pk),
                reset5hMs: Number(pVal.reset5hMs) > 0 ? Math.floor(Number(pVal.reset5hMs)) : 0,
                resetWeeklyMs:
                  Number(pVal.resetWeeklyMs) > 0 ? Math.floor(Number(pVal.resetWeeklyMs)) : 0,
                points: aqhDownsamplePoints(cleanPts, AQH_MAX_POINTS_PER_POOL),
              });
            }
          }
          const latestSnapshot = aqhNormalizePersistedSnapshot(accVal.latestSnapshot);
            if (poolsMap.size > 0 || latestSnapshot) {
            accountsMap.set(email, {
              updatedAtMs: Number(accVal.updatedAtMs) || Date.now(),
              pools: poolsMap,
              latestSnapshot,
            });
            historyRevision += 1;
          }
        }
      }
    } catch {
      // Ignore corrupt history file and start fresh
    }
  }

  function seedFromReservationEventsIfEmpty(activeEmail) {
    if (seededFromQr || !activeEmail) return;
    const existing = accountsMap.get(activeEmail);
    if (existing && existing.pools.size > 0) {
      seededFromQr = true;
      return;
    }
    seededFromQr = true;
    try {
      const qr = loadSeedEvents();
      const events = Array.isArray(qr?.events) ? qr.events : [];
      if (events.length === 0) return;
      const acc = ensureAccountEntry(activeEmail, Date.now());
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const pk = String(ev?.pool || '').trim();
        const win = String(ev?.win || '').trim();
        const tsMs = parseIsoMs(ev?.ts);
        const used = Number(ev?.usedPct);
        if (!pk || !(tsMs > 0) || !Number.isFinite(used)) continue;
        const rem = aqhClampPct(100 - used);
        if (rem === null) continue;
        let poolEntry = acc.pools.get(pk);
        if (!poolEntry) {
          if (acc.pools.size >= AQH_MAX_POOLS_PER_ACCOUNT) continue;
          poolEntry = { label: pk, reset5hMs: 0, resetWeeklyMs: 0, points: [] };
          acc.pools.set(pk, poolEntry);
        }
        if (ev?.event === 'init' && poolEntry.points.length > 0) {
          const lastPt = poolEntry.points[poolEntry.points.length - 1];
          const prevVal = win === 'weekly' ? lastPt[2] : lastPt[1];
          if (prevVal !== null && rem - prevVal >= AQH_IMPULSE_MIN_JUMP_PCT) {
            continue;
          }
        }
        aqhAppendPoint(
          poolEntry.points,
          tsMs,
          win === '5h' ? rem : null,
          win === 'weekly' ? rem : null
        );
        dirty = true;
      }
      for (const poolEntry of acc.pools.values()) {
        sanitizeQuotaHistoryPoints(poolEntry.points);
      }
    } catch {
      // Optional seed is best-effort
    }
  }

  function persistIfNeeded(nowMs, force = false) {
    if (!dirty && !(force && snapshotTouched)) return;
    if (!force && lastPersistMs > 0 && nowMs - lastPersistMs < AQH_PERSIST_MIN_INTERVAL_MS) {
      return;
    }
    lastPersistMs = nowMs;
    dirty = false;
    snapshotTouched = false;
    const serializedAccounts = {};
    for (const [email, acc] of accountsMap.entries()) {
      const poolsObj = {};
      for (const [pk, pVal] of acc.pools.entries()) {
        if (!pVal.points.length) continue;
        poolsObj[pk] = {
          label: pVal.label,
          ...(pVal.reset5hMs > 0 ? { reset5hMs: pVal.reset5hMs } : {}),
          ...(pVal.resetWeeklyMs > 0 ? { resetWeeklyMs: pVal.resetWeeklyMs } : {}),
          points: pVal.points,
        };
      }
      if (Object.keys(poolsObj).length > 0 || acc.latestSnapshot) {
        serializedAccounts[email] = {
          updatedAtMs: acc.updatedAtMs,
          pools: poolsObj,
          ...(acc.latestSnapshot ? { latestSnapshot: acc.latestSnapshot } : {}),
        };
      }
    }
    try {
      saveState({
        schemaVersion: AQH_SCHEMA_VERSION,
        seededFromQr,
        updatedAt: new Date(nowMs).toISOString(),
        accounts: serializedAccounts,
      });
    } catch {
      // Best-effort persistence
    }
  }

  function recordSnapshot(rawEmail, pools, nowMs = Date.now(), opts = {}) {
    const { isActiveHost = false } = opts || {};
    const email = aqhNormEmail(rawEmail);
    const normalizedPools = aqhNormalizeSnapshotPools(pools);
    const incomingTier = aqhNormalizeTierMeta(opts);
    const hasIncomingTier = Object.keys(incomingTier).length > 0;
    if (!email || (normalizedPools.length === 0 && !hasIncomingTier)) return;
    hydrate();
    if (isActiveHost) {
      latestHostEmail = email;
      seedFromReservationEventsIfEmpty(email);
    }
    const tsMs = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
    const acc = ensureAccountEntry(email, tsMs);
    let anyChanged = false;

    for (let i = 0; i < normalizedPools.length; i++) {
      const p = normalizedPools[i];
      const pk = p.poolKey;
      const r5h = p.remainingPct ?? null;
      const rWk = p.weeklyRemainingPct ?? null;

      let poolEntry = acc.pools.get(pk);
      if (!poolEntry) {
        if (acc.pools.size >= AQH_MAX_POOLS_PER_ACCOUNT) continue;
        poolEntry = {
          label: p.poolLabel,
          reset5hMs: 0,
          resetWeeklyMs: 0,
          points: [],
        };
        acc.pools.set(pk, poolEntry);
      }
      if (p.poolLabel) poolEntry.label = p.poolLabel;
      const nextReset5h = parseIsoMs(p.resetTime);
      const nextResetWk = parseIsoMs(p.weeklyResetTime);
      // Unused pools slide resetTime forward on every poll; defer small drifts until the next sample or flush.
      if (nextReset5h > 0 && nextReset5h !== poolEntry.reset5hMs) {
        if (Math.abs(nextReset5h - poolEntry.reset5hMs) > AQH_RESET_DRIFT_PERSIST_MS) anyChanged = true;
        else dirty = true;
        poolEntry.reset5hMs = nextReset5h;
      }
      if (nextResetWk > 0 && nextResetWk !== poolEntry.resetWeeklyMs) {
        if (Math.abs(nextResetWk - poolEntry.resetWeeklyMs) > AQH_RESET_DRIFT_PERSIST_MS) anyChanged = true;
        else dirty = true;
        poolEntry.resetWeeklyMs = nextResetWk;
      }
      if (aqhAppendPoint(poolEntry.points, tsMs, r5h, rWk)) {
        anyChanged = true;
      }
    }

    const prevSnap = acc.latestSnapshot;
    const prevTier = aqhNormalizeTierMeta(prevSnap);
    const mergedTier =
      incomingTier.tierId || incomingTier.tierName
        ? incomingTier
        : { ...prevTier, ...incomingTier };
    const nextPools =
      normalizedPools.length > 0
        ? normalizedPools
        : Array.isArray(prevSnap?.pools)
          ? prevSnap.pools
          : [];
    const nextSnapshot = {
      pools: nextPools,
      fetchedAt: Math.max(tsMs, Number(prevSnap?.fetchedAt) || 0),
      ...mergedTier,
    };
    if (!aqhSnapshotsMateriallyEqual(prevSnap, nextSnapshot)) {
      anyChanged = true;
    } else if (tsMs > (Number(prevSnap?.fetchedAt) || 0)) {
      snapshotTouched = true;
    }
    acc.latestSnapshot = nextSnapshot;

    if (anyChanged) {
      historyRevision += 1;
      dirty = true;
      persistIfNeeded(tsMs, false);
    }
  }

  function removeAccount(rawEmail, nowMs = Date.now()) {
    const email = aqhNormEmail(rawEmail);
    if (!email) return;
    hydrate();
    if (accountsMap.delete(email)) {
      historyRevision += 1;
      dirty = true;
      persistIfNeeded(nowMs, true);
    }
  }

  function getHistoryPayload({ allowedEmails = null } = {}) {
    hydrate();
    const allowSet = Array.isArray(allowedEmails)
      ? new Set(allowedEmails.map(aqhNormEmail).filter(Boolean))
      : null;
    const out = {};
    for (const [email, acc] of accountsMap.entries()) {
      if (allowSet && !allowSet.has(email)) continue;
      const poolsObj = {};
      for (const [pk, pVal] of acc.pools.entries()) {
        if (!pVal.points.length) continue;
        poolsObj[pk] = {
          label: pVal.label,
          ...(pVal.reset5hMs > 0 ? { reset5hMs: pVal.reset5hMs } : {}),
          ...(pVal.resetWeeklyMs > 0 ? { resetWeeklyMs: pVal.resetWeeklyMs } : {}),
          points: pVal.points,
        };
      }
      if (Object.keys(poolsObj).length > 0) {
        out[email] = { pools: poolsObj };
      }
    }
    return out;
  }

  function getLatestSnapshots({ allowedEmails = null } = {}) {
    hydrate();
    const allowSet = Array.isArray(allowedEmails)
      ? new Set(allowedEmails.map(aqhNormEmail).filter(Boolean))
      : null;
    const out = {};
    for (const [email, acc] of accountsMap.entries()) {
      if (allowSet && !allowSet.has(email)) continue;
      const snap = acc.latestSnapshot || aqhSynthesizeLegacySnapshot(acc);
      if (!snap) continue;
      out[email] = {
        pools: Array.isArray(snap.pools) ? snap.pools.map((p) => ({ ...p })) : [],
        fetchedAt: Number(snap.fetchedAt) || 0,
        ...(snap.tierId ? { tierId: snap.tierId } : {}),
        ...(snap.tierName ? { tierName: snap.tierName } : {}),
        ...(snap.tierMultiplier ? { tierMultiplier: snap.tierMultiplier } : {}),
        ...(snap.planName ? { planName: snap.planName } : {}),
      };
    }
    return out;
  }

  function getAccountEntry(rawEmail) {
    hydrate();
    const email = aqhNormEmail(rawEmail);
    if (!email) return null;
    const acc = accountsMap.get(email);
    if (!acc) return null;
    const poolsObj = {};
    for (const [pk, pVal] of acc.pools.entries()) {
      if (!pVal.points.length) continue;
      poolsObj[pk] = {
        label: pVal.label,
        ...(pVal.reset5hMs > 0 ? { reset5hMs: pVal.reset5hMs } : {}),
        ...(pVal.resetWeeklyMs > 0 ? { resetWeeklyMs: pVal.resetWeeklyMs } : {}),
        points: pVal.points,
      };
    }
    return Object.keys(poolsObj).length > 0 ? { pools: poolsObj } : null;
  }

  function reset() {
    accountsMap.clear();
    latestHostEmail = '';
    hydrated = true;
    seededFromQr = false;
    lastPersistMs = 0;
    dirty = false;
    snapshotTouched = false;
    historyRevision += 1;
  }

  return {
    recordSnapshot,
    removeAccount,
    getHistoryPayload,
    getAccountEntry,
    getHistoryRevision: () => historyRevision,
    getLatestSnapshots,
    getLatestHostEmail: () => latestHostEmail,
    flush: (nowMs = Date.now()) => persistIfNeeded(nowMs, true),
    reset,
  };
}

const AQH_EFF_MIN_CONSUMED_PCT = 0.2;
const AQH_EFF_RESET_JUMP_PCT = 3.5;
const AQH_EFF_MAX_INTERP_GAP_MS = 6 * 3600 * 1000;
const AQH_EFF_SLOT_PROXIMITY_MS = 30 * 60 * 1000;

function aqhIsResetJump(prevVal, curVal, winCol) {
  const delta = curVal - prevVal;
  if (delta >= AQH_EFF_RESET_JUMP_PCT) return true;
  if (curVal >= 99.9 && prevVal <= 98.0 && delta >= 1.9) return true;
  if (winCol === 2 && delta >= 2.0 && curVal >= 99.5) return true;
  return false;
}

/**
 * Computes net consumed quota percentage within `[startMs, endMs]` from a chronological
 * `[[tsMs, r5h, rWk], ...]` point series, segmenting cleanly across cycle resets and
 * ignoring minor same-cycle lease bounces.
 */
export function aqhComputeConsumedPctInRange(
  points,
  winCol,
  startMs,
  endMs,
  { requireLocalCoverage = false } = {}
) {
  const empty = { consumedPct: 0, startTs: 0, endTs: 0, sampleCount: 0, resetCount: 0 };
  if (!Array.isArray(points) || points.length === 0) return empty;
  const valid = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const ts = Number(pt?.[0]) || 0;
    const val = aqhClampPct(pt?.[winCol]);
    if (ts > 0 && val !== null) valid.push({ ts, val });
  }
  if (valid.length < 2) return empty;

  const effStart = Number(startMs) > 0 ? Number(startMs) : valid[0].ts;
  const effEnd = Number(endMs) > 0 && Number.isFinite(Number(endMs)) ? Number(endMs) : valid[valid.length - 1].ts;
  if (effEnd <= effStart) return empty;

  let lastBefore = null;
  const inRange = [];
  let firstAfter = null;
  let hasNearSample = false;

  for (let i = 0; i < valid.length; i++) {
    const p = valid[i];
    if (p.ts >= effStart - AQH_EFF_SLOT_PROXIMITY_MS && p.ts <= effEnd + AQH_EFF_SLOT_PROXIMITY_MS) {
      hasNearSample = true;
    }
    if (p.ts <= effStart) {
      lastBefore = p;
    } else if (p.ts < effEnd) {
      inRange.push(p);
    } else {
      firstAfter = p;
      break;
    }
  }

  if (requireLocalCoverage && !hasNearSample) {
    const canBridgeFlatOrClose =
      lastBefore &&
      firstAfter &&
      firstAfter.ts - lastBefore.ts <= AQH_EFF_MAX_INTERP_GAP_MS &&
      !aqhIsResetJump(lastBefore.val, firstAfter.val, winCol);
    if (!canBridgeFlatOrClose) return empty;
  }

  const series = [];
  if (lastBefore) {
    const nextAfter = inRange[0] || firstAfter;
    if (lastBefore.ts === effStart) {
      series.push({ ts: effStart, val: lastBefore.val });
    } else if (
      nextAfter &&
      nextAfter.ts - lastBefore.ts <= AQH_EFF_MAX_INTERP_GAP_MS &&
      !aqhIsResetJump(lastBefore.val, nextAfter.val, winCol)
    ) {
      if (nextAfter.val > lastBefore.val) {
        series.push({ ts: effStart, val: lastBefore.val });
      } else {
        const ratio = (effStart - lastBefore.ts) / Math.max(1, nextAfter.ts - lastBefore.ts);
        const interp = lastBefore.val + (nextAfter.val - lastBefore.val) * ratio;
        series.push({ ts: effStart, val: Math.round(interp * 100) / 100 });
      }
    } else if (inRange.length > 0) {
      series.push(inRange[0]);
    } else {
      return empty;
    }
  } else if (inRange.length >= 2 || (inRange.length === 1 && firstAfter)) {
    series.push(inRange[0]);
  } else {
    return empty;
  }

  for (let i = 0; i < inRange.length; i++) {
    const p = inRange[i];
    if (p.ts > series[series.length - 1].ts) {
      series.push(p);
    }
  }

  if (firstAfter && series.length > 0) {
    const prevEnd = series[series.length - 1];
    if (firstAfter.ts === effEnd) {
      if (firstAfter.ts > prevEnd.ts) series.push({ ts: effEnd, val: firstAfter.val });
    } else if (
      firstAfter.ts - prevEnd.ts <= AQH_EFF_MAX_INTERP_GAP_MS &&
      !aqhIsResetJump(prevEnd.val, firstAfter.val, winCol) &&
      firstAfter.val <= prevEnd.val
    ) {
      const ratio = (effEnd - prevEnd.ts) / Math.max(1, firstAfter.ts - prevEnd.ts);
      const interp = prevEnd.val + (firstAfter.val - prevEnd.val) * ratio;
      series.push({ ts: effEnd, val: Math.round(interp * 100) / 100 });
    }
  }

  if (series.length < 2) {
    return { consumedPct: 0, startTs: 0, endTs: 0, sampleCount: series.length, resetCount: 0 };
  }

  let segAnchor = series[0].val;
  let segLast = series[0].val;
  let consumed = 0;
  let resetCount = 0;

  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1].val;
    const cur = series[i].val;
    if (aqhIsResetJump(prev, cur, winCol)) {
      consumed += Math.max(0, segAnchor - segLast);
      segAnchor = cur;
      segLast = cur;
      resetCount += 1;
    } else {
      if (cur > segAnchor && segLast === segAnchor) {
        segAnchor = cur;
      }
      segLast = cur;
    }
  }
  consumed += Math.max(0, segAnchor - segLast);

  return {
    consumedPct: +consumed.toFixed(3),
    startTs: series[0].ts,
    endTs: series[series.length - 1].ts,
    sampleCount: series.length,
    resetCount,
  };
}

function aqhMatchStepsInWindow(poolSteps, startTs, endTs) {
  let tokens = 0;
  let costUsd = 0;
  let calls = 0;
  let cacheRead = 0;
  let prompt = 0;
  for (let i = 0; i < poolSteps.length; i++) {
    const st = poolSteps[i];
    const ts = st.qMs > 0 ? st.qMs : st.tMs;
    if (ts < startTs || ts > endTs) continue;
    tokens += st.tokens;
    costUsd += st.costUsd;
    calls += 1;
    cacheRead += st.cacheReadTokens || 0;
    prompt += (st.inputTokens || 0) + (st.cacheReadTokens || 0);
  }
  return { tokens, costUsd, calls, cacheRead, prompt };
}

function aqhBuildWindowEfficiency(poolSteps, points, winCol, startMs, endMs, totalCostUsd, totalTokens, minConsumedPct) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const res = aqhComputeConsumedPctInRange(points, winCol, startMs, endMs);
  if (res.sampleCount < 2) return null;

  const matched = aqhMatchStepsInWindow(poolSteps, res.startTs, res.endTs);
  const matchedTokens = matched.tokens;
  const matchedCostUsd = matched.costUsd;
  const matchedCalls = matched.calls;
  const matchedCacheRead = matched.cacheRead;
  const matchedPrompt = matched.prompt;

  const hasEnough =
    res.consumedPct >= minConsumedPct &&
    matchedCalls > 0 &&
    (matchedCostUsd > 0 || matchedTokens > 0);
  const usdPerPct =
    hasEnough && matchedCostUsd > 0 ? +(matchedCostUsd / res.consumedPct).toFixed(4) : null;
  const tokensPerPct =
    hasEnough && matchedTokens > 0 ? Math.round(matchedTokens / res.consumedPct) : null;
  const coverageRatio =
    totalCostUsd > 0
      ? Math.min(1, +(matchedCostUsd / totalCostUsd).toFixed(3))
      : totalTokens > 0
        ? Math.min(1, +(matchedTokens / totalTokens).toFixed(3))
        : 0;

  return {
    consumedPct: +res.consumedPct.toFixed(1),
    usdPerPct,
    tokensPerPct,
    eqFullUsd: usdPerPct !== null ? +(usdPerPct * 100).toFixed(1) : null,
    eqFullTokens: tokensPerPct !== null ? Math.round(tokensPerPct * 100) : null,
    matchedCostUsd: +matchedCostUsd.toFixed(4),
    matchedTokens,
    matchedCalls,
    cacheHitPct:
      matchedPrompt > 0 ? +((matchedCacheRead / matchedPrompt) * 100).toFixed(1) : null,
    coverageRatio,
    startTs: res.startTs,
    endTs: res.endTs,
    resetCount: res.resetCount,
  };
}

function aqhHasValidWinEff(win) {
  return Boolean(win && (win.usdPerPct !== null || win.tokensPerPct !== null));
}

/**
 * Aligns selected-window LLM steps and `trendSeries` slots against persisted
 * per-account quota trajectories to derive empirical `USD / 1%` and `Tokens / 1%` metrics.
 */
export function summarizeAccountQuotaEfficiency({
  historyEntry = null,
  steps = [],
  trendSeries = [],
  startMs = 0,
  endMs = Date.now(),
  rangeKey = 'all',
  poolFilter = 'all',
  nowMs = Date.now(),
  minConsumedPct = AQH_EFF_MIN_CONSUMED_PCT,
} = {}) {
  const effEndMs =
    Number(endMs) > 0 && Number.isFinite(Number(endMs)) ? Number(endMs) : nowMs;
  const effStartMs = Number(startMs) > 0 ? Number(startMs) : 0;
  const histPools = historyEntry?.pools && typeof historyEntry.pools === 'object'
    ? historyEntry.pools
    : {};

  const stepsByPool = new Map();
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const pk = st?.poolKey;
    if (!pk) continue;
    if (poolFilter && poolFilter !== 'all' && pk !== poolFilter) continue;
    let list = stepsByPool.get(pk);
    if (!list) {
      list = [];
      stepsByPool.set(pk, list);
    }
    list.push(st);
  }

  const candidatePools = new Set([
    ...Object.keys(histPools),
    ...stepsByPool.keys(),
  ]);
  const poolSummaries = [];

  for (const pk of candidatePools) {
    if (poolFilter && poolFilter !== 'all' && pk !== poolFilter) continue;
    const histPool = histPools[pk] || null;
    const poolSteps = stepsByPool.get(pk) || [];
    let totalTokens = 0;
    let totalCostUsd = 0;
    const totalCalls = poolSteps.length;
    for (let i = 0; i < poolSteps.length; i++) {
      totalTokens += poolSteps[i].tokens;
      totalCostUsd += poolSteps[i].costUsd;
    }
    const points = Array.isArray(histPool?.points) ? histPool.points : [];
    const win5h = aqhBuildWindowEfficiency(
      poolSteps,
      points,
      1,
      effStartMs,
      effEndMs,
      totalCostUsd,
      totalTokens,
      minConsumedPct
    );
    const winWeekly = aqhBuildWindowEfficiency(
      poolSteps,
      points,
      2,
      effStartMs,
      effEndMs,
      totalCostUsd,
      totalTokens,
      minConsumedPct
    );
    if (totalCalls === 0 && !win5h && !winWeekly) continue;
    poolSummaries.push({
      poolKey: pk,
      poolLabel: String(histPool?.label || pk),
      totalTokens,
      totalCostUsd: +totalCostUsd.toFixed(4),
      totalCalls,
      ...(win5h ? { win5h } : {}),
      ...(winWeekly ? { winWeekly } : {}),
    });
  }

  poolSummaries.sort((a, b) => {
    const aValid = aqhHasValidWinEff(a.winWeekly) || aqhHasValidWinEff(a.win5h) ? 1 : 0;
    const bValid = aqhHasValidWinEff(b.winWeekly) || aqhHasValidWinEff(b.win5h) ? 1 : 0;
    if (aValid !== bValid) return bValid - aValid;
    if (a.totalCostUsd !== b.totalCostUsd) return b.totalCostUsd - a.totalCostUsd;
    if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
    return (
      (AQH_POOL_SORT_ORDER[a.poolKey] ?? 99) - (AQH_POOL_SORT_ORDER[b.poolKey] ?? 99) ||
      a.poolKey.localeCompare(b.poolKey)
    );
  });

  const primaryPool = poolSummaries[0] || null;
  const spanMs = effEndMs > effStartMs && effStartMs > 0 ? effEndMs - effStartMs : 0;
  const prefer5h =
    rangeKey === '5h' ||
    rangeKey === 'today' ||
    (spanMs > 0 && spanMs <= 12 * 3600 * 1000);
  let defaultWindow = prefer5h ? '5h' : 'weekly';
  if (primaryPool) {
    const has5h = aqhHasValidWinEff(primaryPool.win5h);
    const hasWk = aqhHasValidWinEff(primaryPool.winWeekly);
    if (prefer5h && !has5h && hasWk) defaultWindow = 'weekly';
    else if (!prefer5h && !hasWk && has5h) defaultWindow = '5h';
  }

  if (Array.isArray(trendSeries) && trendSeries.length > 0) {
    for (let i = 0; i < trendSeries.length; i++) {
      const slot = trendSeries[i];
      const rawPoolStats = slot?._poolStats;
      if (rawPoolStats instanceof Map && rawPoolStats.size > 0) {
        const slotPools = {};
        for (const [pk, sp] of rawPoolStats.entries()) {
          if (poolFilter && poolFilter !== 'all' && pk !== poolFilter) continue;
          if (!sp || sp.calls <= 0 || (sp.costUsd <= 0 && sp.tokens <= 0)) continue;
          const histPool = histPools[pk];
          const points = Array.isArray(histPool?.points) ? histPool.points : [];
          if (points.length < 2) continue;
          const slotEffStart = effStartMs > 0 ? Math.max(slot.startMs, effStartMs) : slot.startMs;
          const slotEffEnd = Math.min(slot.endMs, effEndMs);
          if (!(slotEffEnd > slotEffStart)) continue;
          const s5 = aqhComputeConsumedPctInRange(points, 1, slotEffStart, slotEffEnd, {
            requireLocalCoverage: true,
          });
          const sw = aqhComputeConsumedPctInRange(points, 2, slotEffStart, slotEffEnd, {
            requireLocalCoverage: true,
          });
          const poolSteps = stepsByPool.get(pk) || [];
          const resolveSlotMatched = (winRes) => {
            if (poolSteps.length > 0 && (winRes.startTs > slotEffStart || winRes.endTs < slotEffEnd)) {
              const effA = Math.max(slotEffStart, winRes.startTs);
              const effB = Math.min(slotEffEnd, winRes.endTs);
              return aqhMatchStepsInWindow(poolSteps, effA, effB);
            }
            return { tokens: sp.tokens, costUsd: sp.costUsd, calls: sp.calls };
          };
          const buildSlotWin = (winRes) => {
            if (winRes.sampleCount < 2) return null;
            const m = resolveSlotMatched(winRes);
            if (m.calls <= 0 || (m.costUsd <= 0 && m.tokens <= 0)) return null;
            const hasEnough = winRes.consumedPct >= minConsumedPct;
            return {
              consumedPct: +winRes.consumedPct.toFixed(2),
              matchedTokens: m.tokens,
              matchedCostUsd: +m.costUsd.toFixed(4),
              usdPerPct:
                hasEnough && m.costUsd > 0 ? +(m.costUsd / winRes.consumedPct).toFixed(4) : null,
              tokensPerPct:
                hasEnough && m.tokens > 0 ? Math.round(m.tokens / winRes.consumedPct) : null,
            };
          };
          const w5 = buildSlotWin(s5);
          const ww = buildSlotWin(sw);
          if (w5 || ww) {
            slotPools[pk] = {
              tokens: sp.tokens,
              costUsd: +sp.costUsd.toFixed(4),
              ...(w5 ? { win5h: w5 } : {}),
              ...(ww ? { winWeekly: ww } : {}),
            };
          }
        }
        if (Object.keys(slotPools).length > 0) {
          slot.quotaEfficiency = { pools: slotPools };
        }
      }
      if (slot && '_poolStats' in slot) {
        delete slot._poolStats;
      }
    }
  }

  return {
    defaultPool: primaryPool?.poolKey || '',
    defaultWindow,
    pools: poolSummaries,
  };
}

function aqhIsTestRuntime() {
  return (
    lsRuntimeEndpoint?.addr === 'test.invalid' ||
    String(process?.env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === 'test.invalid'
  );
}

const defaultAccountQuotaHistoryTracker = createAccountQuotaHistoryTracker({
  loadState: () => (aqhIsTestRuntime() ? null : loadJson(ACCOUNT_QUOTA_HISTORY_FILE, null)),
  saveState: (payload) => {
    if (!aqhIsTestRuntime()) saveJson(ACCOUNT_QUOTA_HISTORY_FILE, payload);
  },
  loadSeedEvents: () => (aqhIsTestRuntime() ? null : loadJson(QUOTA_RESERVATION_STATE_FILE, null)),
});

export function recordAccountQuotaSnapshot(email, pools, nowMs = Date.now(), opts = {}) {
  defaultAccountQuotaHistoryTracker.recordSnapshot(email, pools, nowMs, opts);
}

export function removeAccountQuotaHistory(email, nowMs = Date.now()) {
  defaultAccountQuotaHistoryTracker.removeAccount(email, nowMs);
}

export function getAccountQuotaHistoryPayload(opts = {}) {
  return defaultAccountQuotaHistoryTracker.getHistoryPayload(opts);
}

export function getAccountQuotaHistoryEntry(email) {
  return defaultAccountQuotaHistoryTracker.getAccountEntry(email);
}

export function getAccountQuotaHistoryRevision() {
  return defaultAccountQuotaHistoryTracker.getHistoryRevision();
}

export function createAccountQuotaEfficiencyProvider(email) {
  return {
    getQuotaHistory: () => ({
      revision: getAccountQuotaHistoryRevision(),
      historyEntry: getAccountQuotaHistoryEntry(email),
    }),
    summarizeQuotaEfficiency: summarizeAccountQuotaEfficiency,
  };
}

export function getAccountLatestQuotaSnapshots(opts = {}) {
  return defaultAccountQuotaHistoryTracker.getLatestSnapshots(opts);
}

export function getLatestRecordedHostEmail() {
  return defaultAccountQuotaHistoryTracker.getLatestHostEmail();
}

export function flushAccountQuotaHistoryNow(nowMs = Date.now()) {
  defaultAccountQuotaHistoryTracker.flush(nowMs);
}

export function resetAccountQuotaHistoryState() {
  defaultAccountQuotaHistoryTracker.reset();
}
