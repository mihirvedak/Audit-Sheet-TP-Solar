// IOsense data client (browser-side) + SEC computation.
//
// Calls the real IOsense data API at connector.iosense.io. Auth = the token
// (sent as the `Authorization` header) + the `organisation` header. The token
// is read from localStorage (SDK convention) or NEXT_PUBLIC_IOSENSE_TOKEN.
//
// Consumption logic (matches the proven IOsense SDK):
//   - energy/consumption sensor → cumulative meter → (last − first) over window
//   - production divisor         → sum of all readings over the window
//   - SEC = Σ(consumption) / production

import type { CardItem } from "./dashboardData";
import type { ChillerTerm } from "./cardConfigs";

export interface SensorPoint {
  devID: string;
  sensor: string;
  data: Record<string, number>;
}

const key = (devID: string, sensor: string) => `${devID}:${sensor}`;

// SSO token the portal hands the dashboard. Portals vary wildly: the token may
// be in the URL query OR hash, under any param name, in the referrer (parent
// launchpad URL), or delivered async via window.postMessage from the embedding
// frame. We capture it from ALL of these. A value counts as a token if it's long
// (≥40 chars) or a JWT (three dot-separated parts). Passed to the server, which
// exchanges it (SSO token) or uses it directly (Bearer).
const SSO_PARAM_NAMES = [
  "ssoToken", "token", "loginToken", "authToken", "accessToken",
  "access_token", "sso", "jwt", "auth", "iosense_auth_token", "tkn",
];
const looksLikeToken = (v?: string | null): v is string =>
  !!v && (v.length >= 40 || v.split(".").length === 3);

// Token received via postMessage from the parent frame (eneruni/portal), if any.
let messageToken: string | undefined;
// Diagnostics from the last readSsoToken(), surfaced on-screen when auth fails so
// we can see exactly what the embedding portal provided.
export interface SsoDiag {
  search: string;
  hash: string;
  referrer: string;
  paramKeys: string[];
  gotPostMessage: boolean;
  tokenFound: boolean;
  source?: string;
}
let ssoDiag: SsoDiag = {
  search: "", hash: "", referrer: "", paramKeys: [], gotPostMessage: false, tokenFound: false,
};
export const getSsoDiag = (): SsoDiag => ssoDiag;

if (typeof window !== "undefined") {
  window.addEventListener("message", (e: MessageEvent) => {
    try {
      const d = e.data;
      const cand =
        typeof d === "string"
          ? d
          : d && (d.ssoToken || d.token || d.accessToken || d.access_token || d.jwt || d.auth);
      if (looksLikeToken(cand)) messageToken = cand.trim();
    } catch {
      /* ignore */
    }
  });
}

function readSsoToken(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const pick = (qs: string): string | undefined => {
    if (!qs) return undefined;
    const p = new URLSearchParams(qs.replace(/^[#?]/, ""));
    for (const n of SSO_PARAM_NAMES) {
      if (looksLikeToken(p.get(n))) return p.get(n)!.trim();
    }
    // Any param whose VALUE looks like a token (unknown param name).
    for (const [, v] of p) if (looksLikeToken(v)) return v.trim();
    return undefined;
  };
  const { search, hash } = window.location;
  const referrer = document.referrer || "";
  const refQs = referrer.includes("?") ? referrer.slice(referrer.indexOf("?")) : "";

  let source: string | undefined;
  let t: string | undefined;
  if ((t = pick(search))) source = "query";
  else if ((t = pick(hash))) source = "hash";
  else if ((t = pick(refQs))) source = "referrer";
  else if (looksLikeToken(messageToken)) { t = messageToken; source = "postMessage"; }

  const paramKeys: string[] = [];
  try { paramKeys.push(...new URLSearchParams(search).keys()); } catch { /* */ }
  try { paramKeys.push(...[...new URLSearchParams(hash.replace(/^#/, "")).keys()].map((k) => `#${k}`)); } catch { /* */ }
  try { if (refQs) paramKeys.push(...[...new URLSearchParams(refQs.replace(/^\?/, "")).keys()].map((k) => `ref:${k}`)); } catch { /* */ }
  ssoDiag = { search, hash, referrer, paramKeys, gotPostMessage: !!messageToken, tokenFound: !!t, source };
  if (!t) {
    // eslint-disable-next-line no-console
    console.warn("[IOsense] no SSO token found.", ssoDiag);
  }
  return t;
}

/** Latest data point per sensor (window-independent), keyed by "devID:sensor". */
export type LastDPMap = Map<string, { ts: string; val: number }>;

export interface FetchResult {
  map: Map<string, SensorPoint>;
  lastDPs: LastDPMap;
  errors: string[];
}

// The IOsense API slows down super-linearly with concurrent load, so we split
// the pairs into batches and run only a few at a time. Each batch returns sooner
// than one giant call, and its cards render the moment it lands. BATCH_SIZE ×
// MAX_CONCURRENT is kept near the API's fast regime (~120–150 pairs per wave).
const BATCH_SIZE = 45;
const MAX_CONCURRENT = 3;

/**
 * Fetch sensor series for many device/sensor pairs over a window — via our own
 * server route (/api/iosense). Auth (login + Bearer token) happens server-side,
 * so the browser sends no token and makes no cross-origin call.
 *
 * The pairs are split into parallel batches; `onProgress` fires after EACH batch
 * lands so the dashboard fills in incrementally rather than waiting for the
 * slowest sensor. The returned result is the union of all batches.
 */
export async function fetchSensors(
  pairs: { devID: string; sensor: string }[],
  sTime: number,
  eTime: number,
  onProgress?: (map: Map<string, SensorPoint>) => void,
  /** Seconds between points; only honoured by the server for short windows. */
  downscale?: number,
): Promise<FetchResult> {
  const out = new Map<string, SensorPoint>();
  const lastDPs: LastDPMap = new Map();
  const errors: string[] = [];
  const ssoToken = readSsoToken();

  const batches: { devID: string; sensor: string }[][] = [];
  for (let i = 0; i < pairs.length; i += BATCH_SIZE) {
    batches.push(pairs.slice(i, i + BATCH_SIZE));
  }

  const runBatch = async (batch: { devID: string; sensor: string }[]) => {
    try {
      const res = await fetch("/api/iosense", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairs: batch, sTime, eTime, ssoToken, downscale }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        errors.push(json?.error || `proxy error ${res.status}`);
        return;
      }
      for (const p of (json?.data ?? []) as SensorPoint[]) {
        out.set(key(p.devID, p.sensor), p);
      }
      for (const d of (json?.lastDPs ?? []) as Array<{
        devID: string;
        sensor: string;
        time: string;
        value: number;
      }>) {
        lastDPs.set(key(d.devID, d.sensor), { ts: d.time, val: d.value });
      }
      // Incremental: cards whose sensors are now all present render right away.
      onProgress?.(out);
    } catch (e) {
      errors.push(String((e as Error)?.message ?? e));
    }
  };

  // Concurrency-limited pool: workers pull the next batch until the queue drains.
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const idx = next++;
      await runBatch(batches[idx]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT, batches.length) }, worker),
  );

  if (errors.length) {
    // eslint-disable-next-line no-console
    console.error("[IOsense] fetch errors:", errors);
  }
  return { map: out, lastDPs, errors };
}

/**
 * Latest data point per device/sensor pair (window-independent) — what live
 * cards display. One call via /api/iosense in "latest" mode; an auth/network
 * failure comes back as `error` (never as an empty "no data" result).
 */
export async function fetchLatest(
  pairs: { devID: string; sensor: string }[],
): Promise<{ lastDPs: LastDPMap; error?: string }> {
  const lastDPs: LastDPMap = new Map();
  try {
    const res = await fetch("/api/iosense", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairs, latest: true, ssoToken: readSsoToken() }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { lastDPs, error: json?.error || `proxy error ${res.status}` };
    for (const d of (json?.lastDPs ?? []) as Array<{
      devID: string;
      sensor: string;
      time: string;
      value: number;
    }>) {
      lastDPs.set(key(d.devID, d.sensor), { ts: d.time, val: d.value });
    }
    return { lastDPs };
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    console.error("[IOsense] latest-reading fetch error:", error);
    return { lastDPs, error };
  }
}

// Cumulative meter consumption over the window = last − first.
function cumulativeDelta(p?: SensorPoint): number {
  if (!p?.data) return 0;
  const ks = Object.keys(p.data).sort();
  if (ks.length === 0) return 0;
  const d = p.data[ks[ks.length - 1]] - p.data[ks[0]];
  return d > 0 ? d : 0;
}

// Production over the window = sum of all readings. When a window context is
// given, only readings inside the TRUE boundaries [startMs, endMs] are summed —
// the fetch window is padded ±1 min (for boundary snapping), so padded neighbor
// points must be excluded here or they'd inflate the production sum.
function sumValues(p?: SensorPoint, ctx?: WindowCtx): number {
  if (!p?.data) return 0;
  let total = 0;
  for (const [k, v] of Object.entries(p.data)) {
    if (ctx) {
      const t = Date.parse(k);
      if (!Number.isNaN(t) && (t < ctx.startMs || t > ctx.endMs)) continue;
    }
    total += Number(v) || 0;
  }
  return total;
}

// Latest (most recent) reading in the window — used by live cards. With a
// window context, padded points logged after the true end boundary are ignored.
function latestValue(p?: SensorPoint, ctx?: WindowCtx): number | null {
  if (!p?.data) return null;
  let bestT = -Infinity;
  let bestV: number | null = null;
  for (const [k, v] of Object.entries(p.data)) {
    const t = Date.parse(k);
    if (Number.isNaN(t)) continue;
    if (ctx && t > ctx.endMs) continue;
    if (t >= bestT) {
      bestT = t;
      bestV = Number(v);
    }
  }
  return bestV;
}

/* ----------------------- Chiller TR (formula cards) ---------------------- */

interface Sample {
  t: number;
  v: number;
}
// Time-stamped samples of a sensor over the window, sorted ascending.
function samples(p?: SensorPoint): Sample[] {
  if (!p?.data) return [];
  const arr: Sample[] = [];
  for (const [k, v] of Object.entries(p.data)) {
    const t = Date.parse(k);
    if (!Number.isNaN(t)) arr.push({ t, v: Number(v) });
  }
  arr.sort((a, b) => a.t - b.t);
  return arr;
}
const mean = (xs: number[]): number | null =>
  xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;

// How far from the boundary we'll accept a logged sample as the boundary
// reading. If nothing lands exactly on 06:00, use the closest sample within
// ±1 minute (before OR after, whichever is nearer) — without moving the
// boundary itself, so the cycle time (06:00→06:00) is unchanged. Neighbor
// points just outside the window are made available by padding the fetch
// window by this same amount (see fetchSensors caller).
export const BOUNDARY_SNAP_MS = 60_000; // ±1 minute

// The SAMPLE used as the cumulative-meter reading AT time `b`. Prefer a sample
// on/near the boundary: if the closest logged sample is within ±1 min of `b`
// (before or after), use it — this gives the ~06:00 reading even when nothing
// lands on 06:00 exactly. Otherwise fall back to the held value (last sample at
// or before b — a meter holds its value between logs); if none, the first.
// Returns the sample (value AND its real timestamp) so callers can report the
// actual data point that was considered.
function readingSampleAt(s: Sample[], b: number): Sample | null {
  if (s.length === 0) return null;
  let nearest: Sample | null = null;
  let held: Sample | null = null;
  for (const x of s) {
    if (nearest == null || Math.abs(x.t - b) < Math.abs(nearest.t - b)) nearest = x;
    if (x.t <= b) held = x;
  }
  if (nearest && Math.abs(nearest.t - b) <= BOUNDARY_SNAP_MS) return nearest;
  return held != null ? held : s[0];
}
// Value of the boundary reading at `b` (see readingSampleAt).
function readingAt(s: Sample[], b: number): number | null {
  const x = readingSampleAt(s, b);
  return x ? x.v : null;
}
// Consumption over [sTime, eTime] = reading(eTime) − reading(sTime), clamped ≥ 0.
// Anchored to the exact window boundaries (06:00 → 06:00 / now).
function boundaryDelta(
  p: SensorPoint | undefined,
  sTime: number,
  eTime: number,
): number {
  const s = samples(p);
  const a = readingAt(s, sTime);
  const b = readingAt(s, eTime);
  if (a == null || b == null) return 0;
  return Math.max(0, b - a);
}
// Mean of samples whose timestamp falls in [a, b).
function avgInRange(s: Sample[], a: number, b: number): number | null {
  return mean(s.filter((x) => x.t >= a && x.t < b).map((x) => x.v));
}
// Time-weighted hours where status == 1 (running) within [bStart, bEnd). Each
// sample's value holds until the next sample (the last extends to seriesEnd).
function runningHours(
  s: Sample[],
  bStart: number,
  bEnd: number,
  seriesEnd: number,
): number {
  let ms = 0;
  for (let i = 0; i < s.length; i++) {
    const next = i + 1 < s.length ? s[i + 1].t : seriesEnd;
    const segStart = Math.max(s[i].t, bStart);
    const segEnd = Math.min(next, bEnd);
    if (segEnd > segStart && s[i].v >= 0.5) ms += segEnd - segStart;
  }
  return ms / 3_600_000;
}
// Time-weighted hours where value > threshold within [start, end). Each sample
// holds its value until the next (the last extends to `end`).
function runHoursAbove(
  s: Sample[],
  start: number,
  end: number,
  threshold: number,
): number {
  let ms = 0;
  for (let i = 0; i < s.length; i++) {
    const next = i + 1 < s.length ? s[i + 1].t : end;
    const a = Math.max(s[i].t, start);
    const b = Math.min(next, end);
    if (b > a && s[i].v > threshold) ms += b - a;
  }
  return ms / 3_600_000;
}

export interface WindowCtx {
  startMs: number;
  endMs: number;
  period?: string;
  /** Global TR Base coefficient (TR = trBase × ΔT ÷ deltaDiv). Overrides the
   *  per-card powerDiv so one dashboard control drives every chiller metric. */
  trBase?: number;
}

/**
 * Running-hours-weighted TR for one chiller (matches the reference dashboard):
 *   instantaneous TR = trBase × (avg inlet − avg outlet) / deltaDiv
 *   daily buckets:  TRH = Σ (dayTR × dayRunningHours);  TR = TRH / Σ runningHours
 *   fallback (no running hours): the whole-window instantaneous TR.
 * TRH is bucketed at a FIXED DAILY resolution regardless of the display
 * periodicity (so the value doesn't swing with the dropdown). Temperatures are
 * averaged per day, THEN subtracted (never per-sample ΔT).
 * Returns the displayed TR, the whole-window ΔT, and total running hours.
 */
function chillerTR(
  ch: ChillerTerm,
  map: Map<string, SensorPoint>,
  trBase: number,
  deltaDiv: number,
  ctx?: WindowCtx,
  wholeWindowTrh = false,
): { tr: number | null; dt: number | null; runningHours: number; trh: number } {
  const inlet = samples(map.get(key(ch.supply.device, ch.supply.sensor)));
  const outlet = samples(map.get(key(ch.ret.device, ch.ret.sensor)));
  const status = ch.status
    ? samples(map.get(key(ch.status.device, ch.status.sensor)))
    : [];

  // Global TR Base (from the dashboard control) overrides the per-card powerDiv.
  const base = ctx?.trBase ?? trBase;
  const wIn = mean(inlet.map((x) => x.v));
  const wOut = mean(outlet.map((x) => x.v));
  const dt = wIn != null && wOut != null ? wIn - wOut : null;
  const instTR = dt != null ? (base * dt) / deltaDiv : null;

  // No window context or no status series → plain instantaneous TR (TRH unknown
  // without running hours → 0, so it won't contribute to a Total-TRH sum).
  if (!ctx || status.length === 0)
    return { tr: instTR, dt, runningHours: 0, trh: 0 };

  // Whole-window mode (CH_MOD_01): TR = base × (window-avg ΔT) / deltaDiv over the
  // ENTIRE window (one average, SIGNED — a negative ΔT subtracts), and
  // TRH = TR × total running hours. No bucketing.
  if (wholeWindowTrh) {
    const rh = runningHours(status, ctx.startMs, ctx.endMs, ctx.endMs);
    return { tr: instTR, dt, runningHours: rh, trh: instTR != null ? instTR * rh : 0 };
  }

  // Default: TRH = Σ (bucketTR × bucketRunningHours), bucketed at a FIXED DAILY
  // (24h) resolution — coarser than the downsampled data spacing so every bucket
  // has temps to average, which keeps the value stable across the periodicity
  // dropdown. TR = running-hours-weighted mean; temps averaged per day THEN subtracted.
  let bucketMs = 24 * 60 * 60_000;
  const span = Math.max(1, ctx.endMs - ctx.startMs);
  if (span / bucketMs > 5000) bucketMs = span / 5000; // cap bucket count
  let trh = 0;
  let rhTotal = 0;
  for (let bStart = ctx.startMs; bStart < ctx.endMs; bStart += bucketMs) {
    const bEnd = Math.min(bStart + bucketMs, ctx.endMs);
    const rh = runningHours(status, bStart, bEnd, ctx.endMs);
    rhTotal += rh;
    if (rh <= 0) continue;
    const aIn = avgInRange(inlet, bStart, bEnd);
    const aOut = avgInRange(outlet, bStart, bEnd);
    if (aIn == null || aOut == null) continue;
    trh += ((base * (aIn - aOut)) / deltaDiv) * rh;
  }
  if (rhTotal > 0) return { tr: trh / rhTotal, dt, runningHours: rhTotal, trh };
  return { tr: instTR, dt, runningHours: 0, trh: 0 }; // fallback (never ran)
}

// Whether a chiller is running RIGHT NOW = its most recent status sample in the
// window is "on" (≥ 0.5). Only currently-running chillers count toward Total TRH
// (Total IkW/TR = Σ consumption over ALL chillers ÷ Σ TRH over running ones).
// A chiller OFF now is excluded even if it accumulated TRH earlier in the window.
// No status sensor / no samples → treated as not running.
function isRunningNow(ch: ChillerTerm, map: Map<string, SensorPoint>): boolean {
  if (!ch.status) return false;
  const s = samples(map.get(key(ch.status.device, ch.status.sensor)));
  if (s.length === 0) return false;
  return s[s.length - 1].v >= 0.5; // samples() sorted ascending → last = latest
}

// Latest timestamp in the window (for the card footer).
function lastTsOf(p?: SensorPoint): string | null {
  if (!p?.data) return null;
  const ks = Object.keys(p.data).sort();
  return ks.length ? ks[ks.length - 1] : null;
}

/** Unique device/sensor pairs needed by a card's config (consumption or live). */
export function pairsForCard(card: CardItem): { devID: string; sensor: string }[] {
  const cfg = card.config;
  if (cfg) {
    const pairs = cfg.numerator.map((t) => ({ devID: t.device, sensor: t.sensor }));
    if (cfg.divisor) pairs.push({ devID: cfg.divisor.device, sensor: cfg.divisor.sensor });
    if (cfg.denominator)
      for (const t of cfg.denominator) pairs.push({ devID: t.device, sensor: t.sensor });
    if (cfg.subtract)
      for (const t of cfg.subtract) pairs.push({ devID: t.device, sensor: t.sensor });
    if (cfg.manual)
      for (const t of cfg.manual) pairs.push({ devID: t.device, sensor: t.sensor });
    return pairs;
  }
  if (card.liveConfig) {
    return card.liveConfig.sensors.map((s) => ({ devID: s.device, sensor: s.sensor }));
  }
  if (card.formula) {
    const f = card.formula;
    const out: { devID: string; sensor: string }[] = [];
    if (f.kind === "cdaSec") {
      for (const t of f.numerator) out.push({ devID: t.device, sensor: t.sensor });
      for (const t of f.flow) out.push({ devID: t.device, sensor: t.sensor });
      out.push({ devID: f.runGate.device, sensor: f.runGate.sensor });
      return out;
    }
    for (const ch of f.chillers) {
      out.push({ devID: ch.power.device, sensor: ch.power.sensor });
      out.push({ devID: ch.supply.device, sensor: ch.supply.sensor });
      out.push({ devID: ch.ret.device, sensor: ch.ret.sensor });
      if (ch.status) out.push({ devID: ch.status.device, sensor: ch.status.sensor });
    }
    return out;
  }
  return [];
}

/** CDA specific-energy: Σ consumption ÷ (factor × runHours(gate>thr) × Σ avg(flow)). */
function cdaSecValue(
  f: Extract<NonNullable<CardItem["formula"]>, { kind: "cdaSec" }>,
  map: Map<string, SensorPoint>,
  ctx?: WindowCtx,
): { num: number; den: number; hrs: number; anyNum: boolean } {
  let num = 0;
  let anyNum = false;
  for (const t of f.numerator) {
    const pp = map.get(key(t.device, t.sensor));
    if (pp) anyNum = true;
    num += ctx ? boundaryDelta(pp, ctx.startMs, ctx.endMs) : cumulativeDelta(pp);
  }
  const gate = samples(map.get(key(f.runGate.device, f.runGate.sensor)));
  const hrs = ctx ? runHoursAbove(gate, ctx.startMs, ctx.endMs, f.runThreshold) : 0;
  let flowSum = 0;
  for (const t of f.flow) {
    const a = mean(samples(map.get(key(t.device, t.sensor))).map((x) => x.v));
    flowSum += a ?? 0;
  }
  return { num, den: f.factor * hrs * flowSum, hrs, anyNum };
}

/** Compute a formula (chiller-sum) card: Σ (consumption ÷ TR) over the chillers,
 *  where TR is the running-hours-weighted tons of refrigeration per chiller. */
export function computeFormulaValue(
  card: CardItem,
  map: Map<string, SensorPoint>,
  ctx?: WindowCtx,
): string {
  const f = card.formula;
  if (!f) return "NA";
  if (f.kind === "cdaSec") {
    const { num, den, anyNum } = cdaSecValue(f, map, ctx);
    if (!anyNum || den <= 0) return "NA";
    return (num / den).toFixed(3);
  }
  if (f.kind === "chillerRatio") {
    // Total IkW/TR = Total Energy Consumption ÷ Total TRH, where:
    //   Total Energy Consumption = Σ consumption over ALL chillers (running + OFF
    //     — an OFF chiller still drew kWh earlier in the window), and
    //   Total TRH = Σ TRH over ONLY currently-running chillers — UNLESS the card
    //     opts into the legacy trhAllChillers mode (sum over every chiller).
    let totalCons = 0;
    let totalTRH = 0;
    let any = false;
    for (const ch of f.chillers) {
      const pp = map.get(key(ch.power.device, ch.power.sensor));
      if (pp) any = true;
      totalCons += ctx
        ? boundaryDelta(pp, ctx.startMs, ctx.endMs)
        : cumulativeDelta(pp);
      const { trh } = chillerTR(ch, map, f.powerDiv, f.deltaDiv, ctx, f.wholeWindowTrh);
      if (f.trhAllChillers || isRunningNow(ch, map)) totalTRH += trh;
    }
    if (!any) return "NA"; // no chiller data at all
    if (totalTRH <= 0) return "NA"; // Total TRH = 0 → undefined
    return (totalCons / totalTRH).toFixed(2);
  }
  let total = 0;
  let any = false;
  for (const ch of f.chillers) {
    const pp = map.get(key(ch.power.device, ch.power.sensor));
    if (!pp) continue;
    const { tr } = chillerTR(ch, map, f.powerDiv, f.deltaDiv, ctx);
    if (tr == null || tr === 0) continue; // no temps / ΔT = 0 → undefined; skip
    const cons = ctx ? boundaryDelta(pp, ctx.startMs, ctx.endMs) : cumulativeDelta(pp);
    total += cons / tr; // consumption ÷ TR
    any = true;
  }
  if (!any) return "NA";
  return (Math.round(total * 100) / 100).toString();
}

/** Per-sensor detail for the info tooltip. */
export interface SensorBreakdown {
  device: string;
  sensor: string;
  role: "numerator" | "divisor" | "denominator" | "subtract" | "manual";
  firstTs: string | null;
  firstVal: number | null;
  lastTs: string | null;
  lastVal: number | null;
  consumption: number; // last−first, except divisor (production) = sum
  hasData: boolean;
  /** Live cards: the sensor's latest reading is older than LIVE_FRESH_MS (or absent). */
  stale?: boolean;
  /** Manual-entry rows: how many entries fall in the window. */
  entries?: number;
}

// A live reading at most this old is "fresh"; past it the sensor counts as
// silent and its card gets a red border (still showing its last reading).
export const LIVE_FRESH_MS = 60 * 60_000; // 1 hour

export interface LiveReading {
  /** Displayed value — from fresh readings, else the last readings received ("NA" if none ever). */
  value: string;
  /** Timestamp of the reading shown. */
  ts: string | null;
  /** True when any of the card's sensors has no reading in the last hour. */
  stale: boolean;
  /** Per-sensor latest reading for the ⓘ popover. */
  rows: SensorBreakdown[];
}

/**
 * A live card's reading from each sensor's latest data point: latest value,
 * average, (avg/6.5)×100, or constant. Readings within LIVE_FRESH_MS of `nowMs`
 * are preferred; with none fresh, the last readings received are shown instead.
 * If any sensor has no fresh reading the card is flagged stale.
 */
export function liveReading(
  card: CardItem,
  lastDPs: LastDPMap,
  nowMs: number,
): LiveReading {
  const cfg = card.liveConfig;
  if (!cfg) return { value: "NA", ts: null, stale: false, rows: [] };
  if (cfg.op === "constant")
    return { value: String(cfg.constant ?? "NA"), ts: null, stale: false, rows: [] };

  const rows: SensorBreakdown[] = cfg.sensors.map((s) => {
    const dp = lastDPs.get(key(s.device, s.sensor));
    const t = dp ? Date.parse(dp.ts) : NaN;
    return {
      device: s.device,
      sensor: s.sensor,
      role: "numerator",
      firstTs: null,
      firstVal: null,
      lastTs: dp?.ts ?? null,
      lastVal: dp?.val ?? null,
      consumption: 0,
      hasData: !!dp,
      stale: Number.isNaN(t) || nowMs - t > LIVE_FRESH_MS,
    };
  });
  const newestTs = (rs: SensorBreakdown[]) =>
    rs.reduce<string | null>(
      (m, r) => (r.lastTs && (!m || Date.parse(r.lastTs) > Date.parse(m)) ? r.lastTs : m),
      null,
    );

  const fresh = rows.filter((r) => !r.stale);
  const stale = fresh.length < rows.length;
  // No fresh reading → fall back to the last data each sensor ever sent.
  const used = fresh.length > 0 ? fresh : rows.filter((r) => r.hasData);
  if (used.length === 0) return { value: "NA", ts: null, stale, rows };

  const vals = used.map((r) => r.lastVal as number);
  const round2 = (n: number) => (Math.round(n * 100) / 100).toString();
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const value =
    cfg.op === "latest"
      ? round2(vals[0])
      : cfg.op === "average"
        ? round2(avg)
        : cfg.op === "scalePct"
          ? round2((avg / 6.5) * 100)
          : "NA";
  return { value, ts: newestTs(used), stale, rows };
}

function detail(
  device: string,
  sensor: string,
  role: "numerator" | "divisor" | "denominator" | "subtract",
  map: Map<string, SensorPoint>,
  lastMap?: LastDPMap,
  ctx?: WindowCtx,
): SensorBreakdown {
  const p = map.get(key(device, sensor));
  const ks = p?.data ? Object.keys(p.data).sort() : [];
  if (p?.data && ks.length > 0) {
    // Cumulative meters (numerator/denominator) are anchored to the window
    // boundaries (06:00 → 06:00 / now): first = reading at start, last = reading
    // at end. Each boundary reading snaps to the closest logged point within
    // ±1 min of the boundary — and the timestamp reported is that point's ACTUAL
    // log time (when the data point was considered), not the boundary itself.
    if (role !== "divisor" && ctx) {
      const s = samples(p);
      const first = readingSampleAt(s, ctx.startMs);
      const last = readingSampleAt(s, ctx.endMs);
      const firstVal = first ? first.v : null;
      const lastVal = last ? last.v : null;
      const consumption =
        firstVal != null && lastVal != null ? Math.max(0, lastVal - firstVal) : 0;
      return {
        device, sensor, role,
        firstTs: new Date(first ? first.t : ctx.startMs).toISOString(), firstVal,
        lastTs: new Date(last ? last.t : ctx.endMs).toISOString(), lastVal,
        consumption, hasData: true,
      };
    }
    const firstTs = ks[0];
    const lastTs = ks[ks.length - 1];
    const firstVal = p.data[firstTs];
    const lastVal = p.data[lastTs];
    // Production divisor is summed; everything else is a cumulative delta.
    const consumption =
      role === "divisor" ? sumValues(p, ctx) : Math.max(0, lastVal - firstVal);
    return { device, sensor, role, firstTs, firstVal, lastTs, lastVal, consumption, hasData: true };
  }
  // Window has no data → fall back to the sensor's latest available reading
  // (so the tooltip still shows the last DP and its timestamp).
  const last = lastMap?.get(key(device, sensor));
  if (last) {
    return {
      device, sensor, role,
      firstTs: last.ts, firstVal: last.val,
      lastTs: last.ts, lastVal: last.val,
      consumption: 0, hasData: true,
    };
  }
  return {
    device, sensor, role,
    firstTs: null, firstVal: null, lastTs: null, lastVal: null,
    consumption: 0, hasData: false,
  };
}

/** Per-sensor breakdown (first DP, last DP, consumption) for a card's config. */
export function breakdownForCard(
  card: CardItem,
  map: Map<string, SensorPoint>,
  lastMap?: LastDPMap,
  ctx?: WindowCtx,
): SensorBreakdown[] {
  const cfg = card.config;
  if (cfg?.op === "todayAt6") {
    // One row: firstTs = start of the 06:00 window that was read; lastTs /
    // lastVal = the data point found in it (null when none).
    const t = cfg.numerator[0];
    const s = at6Sample(cfg, map, ctx);
    return [
      {
        device: t.device,
        sensor: t.sensor,
        role: "numerator",
        firstTs: ctx ? new Date(ctx.startMs).toISOString() : null,
        firstVal: null,
        lastTs: s ? new Date(s.t).toISOString() : null,
        lastVal: s ? s.v : null,
        consumption: s ? s.v : 0,
        hasData: !!s,
      },
    ];
  }
  if (cfg?.op === "stockBalance") {
    // Per tank, in order: the tank sensor's row (first / last data point,
    // contribution = first − last), then its manual sensor's row
    // (contribution = Σ entries in the window).
    const iso = (x: Sample | null) => (x ? new Date(x.t).toISOString() : null);
    const rows: SensorBreakdown[] = [];
    for (const k of stockBalance(cfg, map, ctx)) {
      rows.push({
        device: k.main.device,
        sensor: k.main.sensor,
        role: "numerator",
        firstTs: iso(k.first),
        firstVal: k.first?.v ?? null,
        lastTs: iso(k.last),
        lastVal: k.last?.v ?? null,
        consumption: k.first && k.last ? k.first.v - k.last.v : 0,
        hasData: !!(k.first && k.last),
      });
      if (k.manual)
        rows.push({
          device: k.manual.device,
          sensor: k.manual.sensor,
          role: "manual",
          firstTs: null,
          firstVal: null,
          lastTs: k.manual.lastTs,
          lastVal: null,
          consumption: k.manual.sum,
          hasData: k.manual.count > 0,
          entries: k.manual.count,
        });
    }
    return rows;
  }
  if (cfg) {
    const rows = cfg.numerator.map((t) =>
      detail(t.device, t.sensor, "numerator", map, lastMap, ctx),
    );
    if (cfg.subtract)
      for (const t of cfg.subtract)
        rows.push(detail(t.device, t.sensor, "subtract", map, lastMap, ctx));
    if (cfg.divisor)
      rows.push(detail(cfg.divisor.device, cfg.divisor.sensor, "divisor", map, lastMap, ctx));
    if (cfg.denominator)
      for (const t of cfg.denominator)
        rows.push(detail(t.device, t.sensor, "denominator", map, lastMap, ctx));
    return rows;
  }
  if (card.formula?.kind === "cdaSec") {
    // CDA SEC: numerator meter rows (consumption) + flow rows (avg, hrs, m³).
    const f = card.formula;
    const rows: SensorBreakdown[] = f.numerator.map((t) =>
      detail(t.device, t.sensor, "numerator", map, lastMap, ctx),
    );
    const gate = samples(map.get(key(f.runGate.device, f.runGate.sensor)));
    const hrs = ctx ? runHoursAbove(gate, ctx.startMs, ctx.endMs, f.runThreshold) : 0;
    for (const t of f.flow) {
      const avg = mean(samples(map.get(key(t.device, t.sensor))).map((x) => x.v));
      rows.push({
        device: t.device,
        sensor: t.sensor,
        role: "denominator",
        firstTs: null,
        firstVal: avg, // avg flow over window
        lastTs: null,
        lastVal: hrs, // running hours (gate > threshold)
        consumption: avg != null ? avg * f.factor * hrs : 0, // m³ contribution
        hasData: avg != null,
      });
    }
    return rows;
  }
  if (card.formula?.kind === "chillerRatio") {
    // One row per chiller: consumption (First), TRH (Last). Consumption counts
    // for every chiller; TRH counts only for CURRENTLY-running chillers, so a
    // chiller OFF now shows TRH 0 — the rows sum to the card's Total TRH. Legacy
    // trhAllChillers cards count every chiller's TRH (so no zeroing).
    const f = card.formula;
    return f.chillers.map((ch, i) => {
      const pp = map.get(key(ch.power.device, ch.power.sensor));
      const cons = pp
        ? ctx
          ? boundaryDelta(pp, ctx.startMs, ctx.endMs)
          : cumulativeDelta(pp)
        : null;
      const { trh } = chillerTR(ch, map, f.powerDiv, f.deltaDiv, ctx, f.wholeWindowTrh);
      const counts = f.trhAllChillers || isRunningNow(ch, map);
      return {
        device: `Chiller ${i + 1}`,
        sensor: `${ch.power.device}·${ch.power.sensor}`,
        role: "numerator" as const,
        firstTs: null,
        firstVal: cons, // consumption (kWh delta)
        lastTs: lastTsOf(pp),
        lastVal: counts ? trh : 0, // TRH — 0 if excluded from Total TRH
        consumption: cons ?? 0,
        hasData: !!pp,
      };
    });
  }
  if (card.formula?.kind === "chillerSum") {
    // Formula cards: one row per chiller — consumption, TR, and the contribution.
    const f = card.formula;
    return f.chillers.map((ch, i) => {
      const pp = map.get(key(ch.power.device, ch.power.sensor));
      const cons = pp
        ? ctx
          ? boundaryDelta(pp, ctx.startMs, ctx.endMs)
          : cumulativeDelta(pp)
        : null;
      const { tr } = chillerTR(ch, map, f.powerDiv, f.deltaDiv, ctx);
      const has = !!pp && tr != null;
      const contribution = has && tr ? cons! / tr : 0;
      return {
        device: `Chiller ${i + 1}`,
        sensor: `${ch.power.device}·${ch.power.sensor}`,
        role: "numerator" as const,
        firstTs: null,
        firstVal: cons, // consumption (last − first)
        lastTs: lastTsOf(pp),
        lastVal: tr, // TR (running-hours-weighted tons of refrigeration)
        consumption: contribution,
        hasData: has,
      };
    });
  }
  return [];
}

// Sum 06:00-anchored consumption across a list of terms. With a window context
// each term = reading(end) − reading(start) (exact 06:00 boundaries); without
// one it falls back to the plain first/last delta. `any` = at least one term has
// a data point (IOsense returns an empty entry for a silent sensor, which must
// give NA, not 0).
function sumDelta(
  list: { device: string; sensor: string }[],
  map: Map<string, SensorPoint>,
  ctx?: WindowCtx,
): { total: number; any: boolean } {
  let total = 0;
  let any = false;
  for (const t of list) {
    const p = map.get(key(t.device, t.sensor));
    if (p?.data && Object.keys(p.data).length > 0) any = true;
    total += ctx ? boundaryDelta(p, ctx.startMs, ctx.endMs) : cumulativeDelta(p);
  }
  return { total, any };
}

// "todayAt6" cards: the window 06:00:00.000 → 06:00:04.999 (local time) on the
// day of `nowMs`. The card shows the first data point inside it, else NA.
export const AT6_WINDOW_MS = 5_000; // 06:00:00 … 06:00:04
export function todayAt6Window(nowMs: number = Date.now()): { startMs: number; endMs: number } {
  const d = new Date(nowMs);
  d.setHours(6, 0, 0, 0);
  const startMs = d.getTime();
  return { startMs, endMs: startMs + AT6_WINDOW_MS - 1 };
}
function at6Sample(
  cfg: NonNullable<CardItem["config"]>,
  map: Map<string, SensorPoint>,
  ctx?: WindowCtx,
): Sample | null {
  if (!ctx) return null;
  const t = cfg.numerator[0];
  return (
    samples(map.get(key(t.device, t.sensor))).find(
      (x) => x.t >= ctx.startMs && x.t <= ctx.endMs,
    ) ?? null
  );
}

// Parts of a stock-balance card (op "stockBalance"), one per tank: the tank
// sensor numerator[i]'s first and last data point in the window (same boundary
// rule as consumption meters) and the entries of its manual sensor manual[i]
// made inside the true window [startMs, endMs].
interface StockTank {
  main: { device: string; sensor: string };
  first: Sample | null;
  last: Sample | null;
  manual: { device: string; sensor: string; sum: number; count: number; lastTs: string | null } | null;
}
function stockBalance(
  cfg: NonNullable<CardItem["config"]>,
  map: Map<string, SensorPoint>,
  ctx?: WindowCtx,
): StockTank[] {
  return cfg.numerator.map((main, i) => {
    const s = samples(map.get(key(main.device, main.sensor)));
    const first = ctx ? readingSampleAt(s, ctx.startMs) : (s[0] ?? null);
    const last = ctx ? readingSampleAt(s, ctx.endMs) : (s[s.length - 1] ?? null);
    const t = cfg.manual?.[i];
    if (!t) return { main, first, last, manual: null };
    const inWin = samples(map.get(key(t.device, t.sensor))).filter(
      (x) => !ctx || (x.t >= ctx.startMs && x.t <= ctx.endMs),
    );
    return {
      main,
      first,
      last,
      manual: {
        device: t.device,
        sensor: t.sensor,
        sum: inWin.reduce((a, x) => a + x.v, 0),
        count: inWin.length,
        lastTs: inWin.length ? new Date(inWin[inWin.length - 1].t).toISOString() : null,
      },
    };
  });
}

/**
 * Compute a configured consumption card's value:
 *  - stockBalance        → Σ per tank (first data point + Σ manual entries − last data point)
 *  - divisor present     → Σ(numerator delta) / production SUM   (SEC, kWh/kWp)
 *  - denominator present → Σ(numerator delta) / Σ(denominator delta)  (ratio)
 *  - neither             → Σ(numerator delta)                    (plain total)
 */
export function computeCardValue(
  card: CardItem,
  map: Map<string, SensorPoint>,
  ctx?: WindowCtx,
): string {
  const cfg = card.config;
  if (!cfg) return "NA";

  const round2 = (n: number) => (Math.round(n * 100) / 100).toString();

  // Today's 06:00 value: the first data point in ctx (= todayAt6Window), as
  // recorded; NA when none.
  if (cfg.op === "todayAt6") {
    const s = at6Sample(cfg, map, ctx);
    return s ? round2(s.v) : "NA";
  }

  // Stock balance: per tank (first data point + manual entries) − last data
  // point, tanks added. NA when any tank sensor has no data point in the
  // window; no manual entries count as 0.
  if (cfg.op === "stockBalance") {
    const tanks = stockBalance(cfg, map, ctx);
    let total = 0;
    for (const k of tanks) {
      if (!k.first || !k.last) return "NA";
      total += k.first.v + (k.manual?.sum ?? 0) - k.last.v;
    }
    return tanks.length ? total.toFixed(2) : "NA";
  }

  // "latest" → most recent reading in the window (last data point), averaged
  // across the numerator sensors (a single-sensor card → just its latest value).
  if (cfg.op === "latest") {
    const vals = cfg.numerator
      .map((t) => latestValue(map.get(key(t.device, t.sensor)), ctx))
      .filter((v): v is number => v != null);
    if (vals.length === 0) return "NA";
    return round2(vals.reduce((a, b) => a + b, 0) / vals.length);
  }

  const { total: num, any } = sumDelta(cfg.numerator, map, ctx);
  if (!any) return "NA";

  // "average" → mean of the per-meter consumption deltas (no divisor/denominator).
  if (cfg.op === "average" && !cfg.divisor && !cfg.denominator) {
    const sub =
      cfg.subtract && cfg.subtract.length ? sumDelta(cfg.subtract, map, ctx).total : 0;
    return round2((num - sub) / cfg.numerator.length);
  }

  // Net consumption: subtract any "subtract" meter deltas from the numerator.
  const sub =
    cfg.subtract && cfg.subtract.length ? sumDelta(cfg.subtract, map, ctx).total : 0;
  const net = num - sub;

  if (cfg.divisor) {
    const prod = sumValues(map.get(key(cfg.divisor.device, cfg.divisor.sensor)), ctx);
    if (prod <= 0) return "NA";
    return (net / prod).toFixed(2);
  }
  if (cfg.denominator && cfg.denominator.length > 0) {
    const { total: den } = sumDelta(cfg.denominator, map, ctx);
    if (den <= 0) return "NA";
    return (net / den).toFixed(2);
  }
  return net.toFixed(2);
}
