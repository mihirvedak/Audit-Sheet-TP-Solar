"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { type CardItem, type Category } from "@/lib/dashboardData";
import {
  BOUNDARY_SNAP_MS,
  breakdownForCard,
  computeCardValue,
  computeFormulaValue,
  fetchLatest,
  fetchSensors,
  liveReading,
  pairsForCard,
  todayAt6Window,
  type LastDPMap,
  type LiveReading,
  type SensorBreakdown,
  type SensorPoint,
} from "@/lib/iosense";
import MetricCard from "./MetricCard";
import TimeRangePicker, {
  computeRange,
  type TimeRange,
} from "./TimeRangePicker";
import TrBaseInput, { TR_BASE_DEFAULT } from "./TrBaseInput";

// How often live cards re-read each sensor's latest data point (ms).
const LIVE_POLL_MS = 60_000;

// Cards that show today's 06:00:00–06:00:04 value (not the Duration window).
const isAt6 = (c: CardItem) => c.config?.op === "todayAt6";

// Unique device/sensor pairs across a set of cards (for one batched call).
function uniquePairs(list: CardItem[]): { devID: string; sensor: string }[] {
  const seen = new Set<string>();
  const pairs: { devID: string; sensor: string }[] = [];
  for (const c of list) {
    for (const p of pairsForCard(c)) {
      const k = `${p.devID}:${p.sensor}`;
      if (!seen.has(k)) {
        seen.add(k);
        pairs.push(p);
      }
    }
  }
  return pairs;
}

export default function DashboardClient({ cards }: { cards: CardItem[] }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<Category>("consumption");
  const inputRef = useRef<HTMLInputElement>(null);

  const counts = useMemo(() => {
    const n: Record<Category, number> = {
      consumption: 0,
      live: 0,
      pgsLive: 0,
      pgsConsumption: 0,
    };
    for (const c of cards) n[c.category]++;
    return n;
  }, [cards]);

  // Cards shown for the active tab.
  const tabCards = useMemo(
    () => cards.filter((c) => c.category === tab),
    [cards, tab],
  );

  // Anchor for the duration picker. Computed synchronously (in the useState
  // initializer) so it exists during SSR — the picker is therefore part of the
  // server-rendered HTML and shows immediately, even before hydration. The
  // trigger only displays day-level dates, which match between server & client.
  const [anchor] = useState(() => new Date());
  const [range, setRange] = useState<TimeRange>(() => {
    const r = computeRange("Current Month", anchor)!;
    return { ...r, periodicity: "Daily", presetLabel: "Current Month" };
  });

  // Global TR Base coefficient (single source of truth) — persisted to
  // localStorage; drives TR / TRH / IkW/TR everywhere via the fetch ctx.
  const [trBase, setTrBaseState] = useState<number>(() => {
    if (typeof window !== "undefined") {
      const s = Number(window.localStorage.getItem("tr_base"));
      if (Number.isFinite(s) && s > 0) return s;
    }
    return TR_BASE_DEFAULT;
  });
  const setTrBase = (n: number) => {
    setTrBaseState(n);
    if (typeof window !== "undefined") window.localStorage.setItem("tr_base", String(n));
  };

  // Search highlights in place within the active tab — matches get a ring.
  const matchIds = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return new Set<string>();
    return new Set(
      tabCards
        .filter(
          (c) =>
            c.label.toLowerCase().includes(q) ||
            `#${c.row}`.includes(q) ||
            (c.unit ?? "").toLowerCase().includes(q),
        )
        .map((c) => c.id),
    );
  }, [tabCards, query]);

  const searching = query.trim() !== "";

  // Live IOsense values per card id, fetched over the selected Duration window.
  const [liveValues, setLiveValues] = useState<Map<string, string>>(new Map());
  const [breakdowns, setBreakdowns] = useState<Map<string, SensorBreakdown[]>>(
    new Map(),
  );
  const [fetchState, setFetchState] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const [errorMsg, setErrorMsg] = useState<string>("");

  // Identity of the window currently displayed. A now-anchored auto-refresh
  // (only the end advanced) re-fetches WITHOUT clearing the visible values;
  // a genuine window change (preset/start/periodicity) clears and reloads.
  const prevWindowRef = useRef<string>("");

  useEffect(() => {
    // Live cards are NOT windowed — they read latest data points (see below).
    // "todayAt6" cards ignore the Duration window too (their own effect below).
    const configured = cards.filter((c) => (c.config || c.formula) && !isAt6(c));
    if (configured.length === 0) return;

    let cancelled = false;
    const sTime = range.start.getTime();
    const eTime = range.end.getTime();
    // Window context for formula (chiller TR) cards: bucketing uses the period,
    // and trBase drives the TR coefficient across every chiller metric. These
    // are the TRUE cycle boundaries (06:00→06:00) — the calculation never moves.
    const ctx = { startMs: sTime, endMs: eTime, period: range.periodicity, trBase };
    // Fetch a slightly wider window (±1 min) than the cycle so a data point just
    // before/after 06:00 is available to snap the boundary reading to (when
    // nothing lands exactly on 06:00). The extra points sit outside [sTime,eTime]
    // and are ignored by every window-bounded aggregation, so only the boundary
    // snap uses them — the cycle time itself is unchanged.
    const fetchStart = sTime - BOUNDARY_SNAP_MS;
    const fetchEnd = eTime + BOUNDARY_SNAP_MS;

    // Compute a card's value from the fetched map (consumption / formula).
    const valueOf = (c: CardItem, map: Map<string, SensorPoint>) =>
      c.config ? computeCardValue(c, map, ctx) : computeFormulaValue(c, map, ctx);

    const pairs = uniquePairs(configured);

    // Fresh window → clear values so resolved cards repopulate (others show "…").
    // But a now-anchored tick (same preset/start/periodicity, only the end moved
    // forward) refreshes silently: keep the old values until the new ones land.
    const windowKey = `${range.presetLabel}|${range.start.getTime()}|${range.periodicity}`;
    const silent = prevWindowRef.current === windowKey;
    prevWindowRef.current = windowKey;
    if (!silent) {
      setLiveValues(new Map());
      setBreakdowns(new Map());
      setFetchState("loading");
    }
    setErrorMsg("");

    // A card is renderable once all its sensors are in the map.
    const complete = (c: CardItem, map: Map<string, SensorPoint>) =>
      pairsForCard(c).every((p) => map.has(`${p.devID}:${p.sensor}`));

    // Incremental render: as each batch lands, show the cards now complete.
    const render = (map: Map<string, SensorPoint>) => {
      if (cancelled) return;
      const nv = new Map<string, string>();
      const nb = new Map<string, SensorBreakdown[]>();
      for (const c of configured) {
        if (complete(c, map)) {
          nv.set(c.id, valueOf(c, map));
          nb.set(c.id, breakdownForCard(c, map, undefined, ctx));
        }
      }
      setLiveValues(nv);
      setBreakdowns(nb);
    };

    fetchSensors(pairs, fetchStart, fetchEnd, render).then(({ map, lastDPs, errors }) => {
      if (cancelled) return;
      // Finalize: compute every card (missing sensors count as 0). The lastDPs
      // fallback fills first/last DP + timestamp when the window has no data.
      const nv = new Map<string, string>();
      const nb = new Map<string, SensorBreakdown[]>();
      let gotAny = false;
      for (const c of configured) {
        const val = valueOf(c, map);
        // Only sensor-backed cards count as "real data" (constants always resolve).
        if (val !== "NA" && pairsForCard(c).length > 0) gotAny = true;
        nv.set(c.id, val);
        nb.set(c.id, breakdownForCard(c, map, lastDPs, ctx));
      }
      setLiveValues(nv);
      setBreakdowns(nb);
      // Auth/connection succeeded if we got any windowed value OR any latest DP
      // (empty window with valid latest data is "no data for this window", not
      // an error). Only a total fetch failure → error badge.
      if (gotAny || lastDPs.size > 0) {
        setFetchState("idle");
      } else {
        setErrorMsg(errors[0] || "no data returned");
        setFetchState("error");
      }
    });

    return () => {
      cancelled = true;
    };
  }, [cards, range, trBase]);

  // No auto-refresh: the window is fixed at page load (its end is the load time)
  // and only changes on an explicit user action — a preset/date/periodicity
  // change, or a full page refresh. It does NOT advance with the wall clock.

  // "todayAt6" cards: the data point logged between 06:00:00 and 06:00:04 on
  // the day the dashboard is open (NA if none), independent of the Duration
  // window. Fetched at 1 s resolution; re-read daily at 06:01:05 so a page left
  // open shows the new day's value (before 06:00 → today's window has no data).
  const at6Cards = useMemo(() => cards.filter(isAt6), [cards]);
  const [at6Values, setAt6Values] = useState<Map<string, string>>(new Map());
  const [at6Breakdowns, setAt6Breakdowns] = useState<Map<string, SensorBreakdown[]>>(
    new Map(),
  );
  const [at6Loading, setAt6Loading] = useState(true);

  useEffect(() => {
    const pairs = uniquePairs(at6Cards);
    if (pairs.length === 0) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const ctx = todayAt6Window(Date.now());
      let map = new Map<string, SensorPoint>();
      if (Date.now() >= ctx.startMs) {
        // 1 s before the window as margin; the window itself is applied below.
        const r = await fetchSensors(pairs, ctx.startMs - 1000, ctx.endMs + 1, undefined, 1);
        map = r.map;
      }
      if (cancelled) return;
      const nv = new Map<string, string>();
      const nb = new Map<string, SensorBreakdown[]>();
      for (const c of at6Cards) {
        nv.set(c.id, computeCardValue(c, map, ctx));
        nb.set(c.id, breakdownForCard(c, map, undefined, ctx));
      }
      setAt6Values(nv);
      setAt6Breakdowns(nb);
      setAt6Loading(false);
      const next = new Date();
      next.setHours(6, 1, 5, 0);
      if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
      timer = setTimeout(load, next.getTime() - Date.now());
    };
    load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [at6Cards]);

  // Live cards show each sensor's LATEST reading, independent of the Duration
  // window, re-read every minute (and when the tab becomes visible again). A
  // reading older than 1 hour is not shown; the card is highlighted instead.
  const liveCards = useMemo(() => cards.filter((c) => c.liveConfig), [cards]);
  const [lastDPs, setLastDPs] = useState<LastDPMap | null>(null);
  const [liveError, setLiveError] = useState("");
  // Clock the 1-hour freshness is judged against (advanced on every poll).
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const pairs = uniquePairs(liveCards);
    if (pairs.length === 0) return;
    let cancelled = false;
    const load = async () => {
      if (document.hidden) return; // resumes via visibilitychange
      const { lastDPs: dps, error } = await fetchLatest(pairs);
      if (cancelled) return;
      setNowMs(Date.now());
      setLiveError(error ?? "");
      // On a failed poll keep the previous readings; they age out to "stale"
      // against the advancing clock rather than vanishing.
      if (!error) setLastDPs(dps);
    };
    const onVisible = () => {
      if (!document.hidden) load();
    };
    load();
    const id = setInterval(load, LIVE_POLL_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [liveCards]);

  const liveReadings = useMemo(() => {
    const m = new Map<string, LiveReading>();
    for (const c of liveCards) {
      // Constants need no data; sensor cards wait for the first poll.
      if (lastDPs || c.liveConfig?.op === "constant")
        m.set(c.id, liveReading(c, lastDPs ?? new Map(), nowMs));
    }
    return m;
  }, [liveCards, lastDPs, nowMs]);

  const staleCount = useMemo(() => {
    let n = 0;
    for (const c of tabCards) if (liveReadings.get(c.id)?.stale) n++;
    return n;
  }, [tabCards, liveReadings]);

  // Value shown on a card: each card pops in as its own fetch resolves. A card
  // not yet resolved shows "…" while loading, else NA.
  function valueFor(card: CardItem): string {
    if (card.liveConfig) {
      const r = liveReadings.get(card.id);
      if (r) return r.value;
      return liveError ? "NA" : "…";
    }
    if (!card.config && !card.formula) return "NA";
    if (isAt6(card)) return at6Values.get(card.id) ?? (at6Loading ? "…" : "NA");
    const v = liveValues.get(card.id);
    if (v !== undefined) return v;
    return fetchState === "loading" ? "…" : "NA";
  }

  // Sensor rows for the ⓘ popover of a windowed / 06:00 card.
  function breakdownFor(card: CardItem): SensorBreakdown[] | undefined {
    return isAt6(card) ? at6Breakdowns.get(card.id) : breakdowns.get(card.id);
  }

  // Most recent timestamp across all of a card's sensors (the latest device
  // data received), used for the card's "last received" footer.
  function lastTsFor(card: CardItem): string | null {
    if (card.liveConfig) return liveReadings.get(card.id)?.ts ?? null;
    const bd = breakdownFor(card);
    if (!bd) return null;
    let max: string | null = null;
    for (const r of bd) {
      if (r.lastTs && (max === null || r.lastTs > max)) max = r.lastTs;
    }
    return max;
  }

  // Jump to the first matching card whenever the query or tab changes.
  useEffect(() => {
    if (!searching || matchIds.size === 0) return;
    const first = tabCards.find((c) => matchIds.has(c.id));
    if (first) {
      document
        .getElementById(first.id)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [query, searching, matchIds, tabCards]);

  return (
    <div className="min-h-screen w-full bg-zinc-50 dark:bg-zinc-950">
      {/* Header + controls */}
      <header className="sticky top-0 z-20 border-b border-zinc-200 bg-white/80 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/80">
        <div className="w-full px-4 py-4 sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
                Audit Sheet — TP Solar
              </h1>
              <p className="text-sm text-zinc-500 dark:text-zinc-400">
                Utilities &amp; process monitoring dashboard
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="rounded-full bg-indigo-50 px-3 py-1 text-sm font-semibold text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
                {searching
                  ? `${matchIds.size} match${matchIds.size === 1 ? "" : "es"}`
                  : `${tabCards.length} cards`}
              </span>
              {staleCount > 0 && (
                <span
                  className="rounded-full bg-red-50 px-3 py-1 text-xs font-semibold text-red-400 dark:bg-red-500/15 dark:text-red-300"
                  title="Cards whose sensor has sent no data in the last 1 hour"
                >
                  {`${staleCount} no data > 1 h`}
                </span>
              )}
              {fetchState === "error" || liveError ? (
                <span
                  className="rounded-full bg-rose-50 px-3 py-1 text-xs font-medium text-rose-700 dark:bg-rose-500/15 dark:text-rose-300"
                  title={errorMsg || liveError}
                >
                  Data error{errorMsg || liveError ? `: ${errorMsg || liveError}` : ""}
                </span>
              ) : (
                <span className="flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  {fetchState === "loading" ? "Fetching…" : "Live · IOsense"}
                </span>
              )}
            </div>
          </div>

          {/* Controls row */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative min-w-[220px] flex-1">
              <button
                type="button"
                onClick={() => inputRef.current?.focus()}
                aria-label="Search"
                className="absolute left-2 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <svg
                  viewBox="0 0 24 24"
                  className="h-4 w-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m21 21-4.3-4.3" />
                </svg>
              </button>
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search cards… (name, unit, #row)"
                className="w-full rounded-lg border border-zinc-200 bg-white py-2 pl-9 pr-8 text-sm text-zinc-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:focus:ring-indigo-500/20"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800"
                >
                  <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
                </button>
              )}
            </div>

            {/* Global TR Base coefficient — drives every chiller TR/TRH metric */}
            <TrBaseInput value={trBase} onChange={setTrBase} />

            {/* Global duration picker — always rendered (present in SSR HTML) */}
            <TimeRangePicker value={range} onApply={setRange} />
          </div>

          {/* Tabs — scroll sideways on narrow screens instead of widening the
              page. The baseline is an inset shadow (not a border) so the active
              tab's underline covers it without overflowing the scroller. */}
          <div className="mt-3 flex gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--color-zinc-200)] dark:shadow-[inset_0_-1px_0_var(--color-zinc-800)]">
            {(
              [
                { id: "consumption", label: "Consumption", n: counts.consumption },
                { id: "live", label: "Live Data", n: counts.live },
                { id: "pgsLive", label: "PGS Live", n: counts.pgsLive },
                { id: "pgsConsumption", label: "PGS Consumption", n: counts.pgsConsumption },
              ] as { id: Category; label: string; n: number }[]
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-4 py-2 text-sm font-bold transition ${
                  tab === t.id
                    ? "border-indigo-500 text-indigo-600 dark:border-indigo-400 dark:text-indigo-300"
                    : "border-transparent text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                {t.label}
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                    tab === t.id
                      ? "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300"
                      : "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                  }`}
                >
                  {t.n}
                </span>
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* All cards stay visible, in the exact order of the source sheet.
          Searching highlights matches (and dims the rest). */}
      <main className="w-full px-4 py-8 sm:px-6 lg:px-8">
        {searching && matchIds.size === 0 && (
          <div className="mb-4 rounded-lg border border-dashed border-zinc-300 bg-white px-4 py-3 text-center text-sm text-zinc-500 dark:border-zinc-700 dark:bg-zinc-900/50 dark:text-zinc-400">
            No cards match <span className="font-semibold">“{query}”</span>.
          </div>
        )}
        {tabCards.some((c) => c.liveConfig) && (
          <p className="mb-3 text-xs text-zinc-500 dark:text-zinc-400">
            Live cards show each sensor&apos;s latest reading (refreshed every
            minute; the Duration picker does not apply). A red border means no
            data in the last 1 hour — the card shows the last reading received.
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
          {tabCards.map((c) => (
            <MetricCard
              key={c.id}
              card={c}
              value={valueFor(c)}
              breakdown={
                c.liveConfig ? liveReadings.get(c.id)?.rows : breakdownFor(c)
              }
              lastTs={lastTsFor(c)}
              stale={liveReadings.get(c.id)?.stale ?? false}
              trBase={trBase}
              query={query}
              matched={matchIds.has(c.id)}
              dimmed={searching && !matchIds.has(c.id)}
            />
          ))}
        </div>

        <footer className="mt-8 border-t border-zinc-200 pt-6 text-sm text-zinc-400 dark:border-zinc-800 dark:text-zinc-600">
          Each card shows the last timestamp its data arrived. The Duration
          picker selects the global viewing window. Values and timestamps are
          placeholders; real readings will be wired to the IOsense SDK — tracked
          in <code className="font-mono">iosense.md</code>.
        </footer>
      </main>
    </div>
  );
}
