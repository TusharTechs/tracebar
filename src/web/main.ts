import { MarketSeries } from '../core/series.ts';
import { FeedController } from '../core/engine.ts';
import type { FeedEvent } from '../core/engine.ts';
import { MarketModel, SimFeed, CLEAN, ROUGH } from '../core/simulator.ts';
import { createPin, comparePin } from '../core/pin.ts';
import type { Pin, PinComparison } from '../core/pin.ts';
import { headline } from '../core/firstTouch.ts';
import type { FirstTouchResult } from '../core/firstTouch.ts';
import { recoveryScenario } from '../core/fixtures.ts';
import { createChart, fmtFullTime, fmtPrice, tzLabel } from './chart.ts';
import type { ChartSnapshot, Selection, TracebarChart } from './chart.ts';
import { drawMini } from './mini.ts';
import type { MiniBar } from './mini.ts';
import { RelayClient, fetchSnapshot } from './realfeed.ts';
import type { ConnState, MarketStatus, RelayMessage, Snapshot } from './realfeed.ts';

/**
 * Demo host. Markets mode streams real Twelve Data through the relay.
 * Reliability Lab runs the deterministic simulator (always labeled SIMULATED).
 * Every session switch destroys and recreates the chart.
 */

const SEED = 20261213;
const SYMBOLS = ['BTC/USD', 'EUR/USD', 'AAPL', 'SPY'];
const DECIMALS: Record<string, number> = { 'BTC/USD': 2, 'EUR/USD': 5, AAPL: 2, SPY: 2 };
// Closed sessions to collapse (seconds). Crypto trades 24/7, so its gaps are real missing data.
// Thresholds are well above any plausible in-session outage, so real outages stay visible as amber gaps.
const COLLAPSE: Record<string, number> = { 'BTC/USD': 0, 'EUR/USD': 6 * 3600, AAPL: 2 * 3600, SPY: 2 * 3600 };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Kind = 'market' | 'lab' | 'demo';

interface Session {
  kind: Kind;
  source: 'twelvedata' | 'synthetic';
  symbol: string;
  chart: TracebarChart;
  series: MarketSeries;
  now: () => number;
  stop(): void;
  feed?: SimFeed;
  ctl?: FeedController;
  onRelay?(m: RelayMessage): void;
  onRelayState?(s: ConnState, reconnected: boolean): void;
  market?: MarketStatus;
  upstream?: string;
  error?: string | null;
  lastTickAt?: number;
}

let session: Session | null = null;
let pins: Pin[] = [];
// Market-mode pins survive symbol switches and reloads (per symbol, max 20 each).
// Simulated sessions never persist pins.
const PIN_KEY = 'tracebar.pins.v1';
const marketPins: Record<string, Pin[]> = loadStoredPins();
let shareEvidence: string | null = null;
/** Which pin card is expanded in Then / Now (one at a time; default newest). */
let openPin: Pin | null = null;

/** What to restore when leaving the recovery demo. */
interface ViewSnapshot {
  mode: 'market' | 'lab';
  symbol: string;
  interval: number;
  viewport: { rightT: number; spacing: number; following: boolean };
  selection: Selection | null;
  tab: string;
}
let demoReturn: ViewSnapshot | null = null;

function currentTab(): string {
  return document.querySelector<HTMLButtonElement>('.tabs button.on')?.dataset.tab ?? 'wcf';
}

function loadStoredPins(): Record<string, Pin[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(PIN_KEY) ?? '{}') as unknown;
    const out: Record<string, Pin[]> = {};
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(v)) out[k] = (v as Pin[]).filter((p) => p && p.symbol === k && Number.isFinite(p.parentT) && p.result && Array.isArray(p.children)).slice(-20);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function savePins(): void {
  if (session?.kind !== 'market') return;
  marketPins[session.symbol] = pins.slice(-20);
  try {
    localStorage.setItem(PIN_KEY, JSON.stringify(marketPins));
  } catch {
    /* storage full or disabled: pins stay for this page view */
  }
}
let interval = 60;
let symbol = 'BTC/USD';
let speed = 10;
let rough = true;
let relay: RelayClient | null = null;
const tickRate = { count: 0, last: performance.now(), perSec: 0 };
// receive-to-draw latency samples (ms)
const r2d: number[] = [];
let pendingRecvAt = 0;

// ---------------- Markets (real data) ----------------

function ensureRelay(): RelayClient {
  if (!relay) {
    relay = new RelayClient(
      (m) => session?.onRelay?.(m),
      (s, re) => {
        session?.onRelayState?.(s, re);
        renderStatus();
      },
    );
  }
  return relay;
}

function startMarket(sym: string, restore?: ViewSnapshot): void {
  teardown();
  symbol = sym;
  if (restore) interval = restore.interval;
  syncTf();
  const series = new MarketSeries(sym, 20_000);
  const now = () => Date.now() / 1000;
  const chart = createChart($('chart'), { series, interval, clock: now, source: 'Twelve Data', priceDecimals: DECIMALS[sym] ?? 2, collapseGapsOver: COLLAPSE[sym] ?? 0 });
  const abort = new AbortController();
  let loaded = false;
  let watermark = 0;
  const buffer: { t: number; p: number; q: number }[] = [];
  const r = ensureRelay();

  const s: Session = {
    kind: 'market',
    source: 'twelvedata',
    symbol: sym,
    chart,
    series,
    now,
    error: null,
    stop() {
      abort.abort();
      r.unsubscribe(sym);
      chart.destroy();
    },
    onRelay(m) {
      if (m.type === 'tick' && m.s === sym) {
        tickRate.count++;
        s.lastTickAt = Date.now();
        if (!loaded) {
          if (buffer.length < 5000) buffer.push(m);
          return;
        }
        if (!pendingRecvAt) pendingRecvAt = performance.now();
        series.applyTick({ ts: m.t, price: m.p, seq: m.q });
      } else if (m.type === 'bars' && m.s === sym) {
        const n = series.applyBatch(m.bars.map(wire));
        if (n) logEvent(`Provider confirmed ${n} minute${n > 1 ? 's' : ''}`, 'repaired');
      } else if (m.type === 'status' && m.s === sym) {
        s.market = m.market;
        s.upstream = m.upstream;
        s.error = m.error;
        renderStatus();
      }
    },
    onRelayState(state, reconnected) {
      if (state === 'reconnecting') logEvent('Relay connection lost, reconnecting…', 'gap');
      if (state === 'open' && reconnected) {
        // Reconcile the overlap: everything since a little before our last bar.
        const last = series.m1.last();
        const since = last ? last.t - 15 * 60 : undefined;
        logEvent('Reconnected; reconciling recent minutes', 'state');
        // Buffer live ticks until the snapshot lands, then replay only those
        // newer than its sequence watermark (the snapshot already has the rest).
        loaded = false;
        void load(since);
      }
    },
  };

  async function load(since?: number): Promise<void> {
    try {
      const snap = await fetchSnapshot(sym, since, abort.signal);
      apply(snap, since === undefined);
    } catch (e) {
      if (abort.signal.aborted) return;
      if (!loaded && series.m1.size) {
        // Reconciliation failed: keep the chart live with what we buffered.
        loaded = true;
        for (const t of buffer) if (t.q > watermark) series.applyTick({ ts: t.t, price: t.p, seq: t.q });
        buffer.length = 0;
      }
      s.error = e instanceof Error ? e.message : 'Failed to load history';
      renderStatus();
      if (!series.m1.size)
        showBanner(
          `<b>Market data unavailable.</b> ${escapeHtml(s.error)}. Tracebar keeps retrying.<div class="row"><button class="btn" id="retry">Retry now</button><button class="btn" id="toLab">Open Reliability Lab (simulated)</button></div>`,
          () => {
            $('retry').onclick = () => {
              hideBanner();
              void load();
            };
            $('toLab').onclick = () => setMode('lab');
          },
        );
      setTimeout(() => {
        if (!abort.signal.aborted && !series.m1.size) void load();
      }, 15_000);
    }
  }

  function apply(snap: Snapshot, first: boolean): void {
    const before = series.revision;
    const n = series.applyBatch(snap.bars.map(wire));
    watermark = Math.max(watermark, snap.seq);
    s.market = snap.market;
    s.error = null;
    if (!loaded) {
      loaded = true;
      for (const t of buffer) if (t.q > watermark) series.applyTick({ ts: t.t, price: t.p, seq: t.q });
      buffer.length = 0;
    }
    if (first) {
      chart.scrollToLatest();
      if (restore) {
        chart.setViewport(restore.viewport);
        if (restore.selection && series.bars(restore.selection.interval).length) chart.setSelection(restore.selection);
        restore = undefined;
      }
      logEvent(`Loaded ${snap.bars.length} 1m bars from Twelve Data`, 'state');
    } else if (series.revision !== before) logEvent(`Reconciled ${n} bars after reconnect`, 'repaired');
    hideBanner();
    renderStatus();
  }

  session = s;
  pins = (marketPins[sym] ?? []).slice();
  openPin = null;
  if (restore) selectTab(restore.tab === 'pins' && !pins.length ? 'wcf' : restore.tab);
  r.subscribe(sym);
  wireChart(chart);
  void load();
  renderChrome();
}

function wire(b: [number, number, number, number, number, number, 'c' | 'p']) {
  return { t: b[0], o: b[1], h: b[2], l: b[3], c: b[4], v: b[5], status: b[6] === 'c' ? ('confirmed' as const) : ('provisional' as const) };
}

// ---------------- Reliability Lab (simulated) ----------------

function startLab(): void {
  teardown();
  const series = new MarketSeries('SIM:BTC/USD');
  const simStart = Math.floor(Date.now() / 1000);
  let simNow = simStart;
  let lastReal = performance.now();
  const now = () => simNow;
  const minuteNow = Math.floor(simStart / 60) * 60;
  const model = new MarketModel({ seed: SEED, startT: minuteNow - 1440 * 60, startPrice: 42_000 });
  let loadedOnce = false;
  const provider = {
    history: (from: number, to: number) =>
      new Promise<ReturnType<MarketModel['history']>>((res) => setTimeout(() => res(model.history(from, to)), loadedOnce ? 1500 : 120)),
  };
  const ctl = new FeedController(series, provider);
  const chart = createChart($('chart'), { series, interval, clock: now, source: 'Simulated', priceDecimals: 2 });
  let started = false;
  const feed = new SimFeed(
    model,
    minuteNow,
    {
      tick: (t) => {
        tickRate.count++;
        if (!pendingRecvAt) pendingRecvAt = performance.now();
        ctl.tick(t);
      },
      confirm: (b) => ctl.confirm(b),
      status: (st) => {
        if (st === 'disconnected') ctl.disconnected(simNow);
        else void ctl.reconnected(simNow);
      },
    },
    rough ? ROUGH : CLEAN,
  );
  const offEvents = ctl.onEvent(onFeedEvent);
  void ctl.loadHistory(model.startT, minuteNow - 60, simNow).then(() => {
    if (session?.feed !== feed) return;
    started = true;
    loadedOnce = true;
    chart.scrollToLatest();
    feed.advance(simNow);
  });
  const timer = window.setInterval(() => {
    const t = performance.now();
    simNow += ((t - lastReal) / 1000) * speed;
    lastReal = t;
    if (started) feed.advance(simNow);
  }, 100);

  session = {
    kind: 'lab',
    source: 'synthetic',
    symbol: 'SIM:BTC/USD',
    chart,
    series,
    now,
    feed,
    ctl,
    stop() {
      clearInterval(timer);
      offEvents();
      chart.destroy();
    },
  };
  wireChart(chart);
  renderChrome();
}

function snapshotView(): ViewSnapshot | null {
  const s = session;
  if (!s || s.kind === 'demo') return demoReturn;
  return { mode: s.kind === 'lab' ? 'lab' : 'market', symbol, interval: s.chart.interval, viewport: s.chart.getViewport(), selection: s.chart.getSelection(), tab: currentTab() };
}

/** Leave the demo and put the previous view back. */
function exitDemo(): void {
  const back = demoReturn;
  demoReturn = null;
  if (!back) {
    setMode('market');
    return;
  }
  if (back.mode === 'lab') {
    interval = back.interval;
    setMode('lab');
    selectTab(back.tab === 'pins' ? 'wcf' : back.tab);
  } else startMarket(back.symbol, back);
}

function startDemo(): void {
  demoReturn = snapshotView();
  if (relay) {
    relay.destroy();
    relay = null;
  }
  teardown();
  // The demo owns its own series and clock: replay ticks and timers never touch a live store.
  const series = new MarketSeries('SIM:BTC/USD');
  const sc = recoveryScenario(Math.floor(Date.now() / 1000) - 600, 7);
  let simNow = sc.bucketT + 10;
  const now = () => simNow;
  interval = 300;
  syncTf();
  const chart = createChart($('chart'), { series, interval: 300, clock: now, rightOffsetBars: 4, source: 'Simulated', priceDecimals: 2 });
  series.setHistory(sc.history);
  const m2from = sc.bucketT + 60;
  const m2to = sc.bucketT + 120;
  const inM2 = (ts: number) => ts >= m2from && ts < m2to;
  // Step 1: the connection dropped during minute 2, so minute 2 is missing.
  for (const t of sc.liveTicks) if (!inM2(t.ts)) series.applyTick(t);
  simNow = sc.closeTime;
  const pinnedLevels = { upper: sc.upper, lower: sc.lower };
  chart.setSelection({ parentT: sc.bucketT, interval: 300, ...pinnedLevels });
  // Same framing for steps 1-3, so the unchanged 5m OHLC is visibly unchanged.
  const frame = () => chart.frameCandle(sc.bucketT, 0.66);
  frame();
  requestAnimationFrame(frame);
  pins = [createPin(series, sc.bucketT, 300, sc.upper, sc.lower, simNow)];
  openPin = pins[0] ?? null;

  session = { kind: 'demo', source: 'synthetic', symbol: 'SIM:BTC/USD', chart, series, now, stop: () => chart.destroy() };
  wireChart(chart);
  renderChrome();
  const verdictNow = () => {
    const r = chart.getAnalysis();
    return r ? `<b class="v ${r.certainty}">${headline(r)}</b>` : '';
  };
  const caption = (n: number, text: string, actions: string, bind: () => void) =>
    showBanner(`<div class="cap"><span class="step">Step ${n}/4</span> <span class="simtag">SIMULATED</span> ${text}</div><div class="acts">${actions}</div>`, bind);

  const step1 = () =>
    caption(
      1,
      `Connection dropped in <b>minute 2</b> → ${verdictNow()}. 📌 Pinned.`,
      `<button class="btn accent" id="next">Reconnect →</button>`,
      () => ($('next').onclick = step2),
    );
  const step2 = () => {
    for (const t of sc.liveTicks) if (inM2(t.ts)) series.applyTick(t);
    pins.push(createPin(series, sc.bucketT, 300, sc.upper, sc.lower, simNow));
    openPin = pins.at(-1) ?? null;
    renderPins();
    caption(
      2,
      `Late live ticks fill minute 2, but a dip was not sampled → ${verdictNow()}. 📌 Pinned.`,
      `<button class="btn accent" id="next">Provider confirms →</button>`,
      () => ($('next').onclick = step3),
    );
  };
  const step3 = () => {
    for (const b of sc.confirmed) series.applyConfirmed(b);
    simNow += 20;
    // Bring the decisive comparison (pin 2: provisional -> confirmed) into view.
    openPin = pins[1] ?? null;
    selectTab('pins');
    revealOpenPin();
    caption(
      3,
      `Provider confirms minute 2 → ${verdictNow()}. Same 5m candle, different first touch.`,
      `<button class="btn" id="narrow">Try narrower levels</button><button class="btn" id="replay">Replay</button>`,
      () => {
        $('narrow').onclick = step4;
        $('replay').onclick = startDemo;
      },
    );
  };
  const step4 = () => {
    const m1 = series.m1.get(sc.bucketT);
    if (m1) {
      const r = m1.h - m1.l;
      chart.setSelection({ parentT: sc.bucketT, interval: 300, upper: Math.round((m1.h - r * 0.1) * 100) / 100, lower: Math.round((m1.l + r * 0.1) * 100) / 100 });
    }
    renderPins();
    caption(
      4,
      `Your levels now sit inside <b>minute 1</b>'s range → ${verdictNow()}. Pins keep their own levels.`,
      `<button class="btn" id="restoreLv">Restore pinned levels</button><button class="btn" id="replay">Replay</button><button class="btn accent" id="live">Exit demo</button>`,
      () => {
        $('restoreLv').onclick = () => chart.setSelection({ parentT: sc.bucketT, interval: 300, ...pinnedLevels });
        $('replay').onclick = startDemo;
        $('live').onclick = exitDemo;
      },
    );
  };
  step1();
  selectTab('wcf');
  renderPins();
}

function teardown(): void {
  session?.stop();
  session = null;
  pins = [];
  openPin = null;
  hideBanner();
  renderPins();
  $('log').innerHTML = '';
  $('shareOut').hidden = true;
  shareEvidence = null;
  r2d.length = 0;
  pendingRecvAt = 0;
}

// ---------------- chart wiring ----------------

function wireChart(chart: TracebarChart): void {
  chart.on('click', (e) => {
    if (chart.interval === 300 && e.bar) chart.selectCandle(e.bar.t, 300);
  });
  chart.on('analysis', (r) => renderAnalysis(r));
  chart.on('selection', () => renderAnalysis(chart.getAnalysis()));
  chart.on('viewport', (v) => ($('golive').hidden = v.following));
  chart.on('interval', () => renderHint());
  chart.on('render', () => {
    if (pendingRecvAt) {
      r2d.push(performance.now() - pendingRecvAt);
      if (r2d.length > 500) r2d.shift();
      pendingRecvAt = 0;
    }
  });
  chart.series.onChange(() => schedulePanels());
  renderAnalysis(chart.getAnalysis());
  renderHint();
}

let panelRaf = 0;
function schedulePanels(): void {
  if (panelRaf) return;
  panelRaf = requestAnimationFrame(() => {
    panelRaf = 0;
    if (pins.length) renderPins();
  });
}

function renderHint(): void {
  const s = session;
  const hint = $('hint');
  if (!s || s.chart.getSelection() || s.kind === 'demo') {
    hint.hidden = true;
    return;
  }
  hint.hidden = false;
  hint.textContent = s.chart.interval === 300 ? 'Tap any 5m candle — which level was hit first?' : 'Switch to 5m and tap a candle to see which level was hit first';
}

// ---------------- Which first panel ----------------

function renderAnalysis(r: FirstTouchResult | null): void {
  const s = session;
  const sel = s?.chart.getSelection();
  const has = !!s && !!r && !!sel;
  $('wcfBody').hidden = !has;
  $('wcfIntro').hidden = has;
  renderHint();
  if (!s || !r || !sel) return;
  const v = $('verdict');
  v.textContent = headline(r);
  v.className = 'verdict ' + r.verdict + ' ' + r.certainty;
  const c = $('certainty');
  c.textContent = r.certainty === 'insufficient' ? 'insufficient evidence' : r.certainty;
  c.className = 'tag ' + r.certainty;
  $('coverage').textContent = `${r.present}/${r.expected} minutes`;
  $('candleTime').textContent = `Selected ${fmtFullTime(sel.parentT)} ${tzLabel()}`;
  $('expl').textContent = r.explanation;
  $('evid').textContent = r.evidence;
  const up = $<HTMLInputElement>('upper');
  const lo = $<HTMLInputElement>('lower');
  if (document.activeElement !== up) up.value = String(sel.upper);
  if (document.activeElement !== lo) lo.value = String(sel.lower);
  $('shareBtn').hidden = s.kind !== 'market';
  if (shareEvidence !== null && shareEvidence !== r.evidence) {
    // The answer on screen changed (levels, candle or data): the old comparison no longer applies.
    shareEvidence = null;
    $('shareOut').textContent = 'The analysis changed since that link was made. Press "API link" again to compare with the server.';
  }
  const pinned = pins.some((p) => p.parentT === sel.parentT && p.upper === sel.upper && p.lower === sel.lower && p.result.evidence === r.evidence);
  const pb = $<HTMLButtonElement>('pinBtn');
  pb.disabled = pinned;
  pb.textContent = pinned ? '📌 Pinned ✓' : r.certainty === 'provisional' || r.certainty === 'pending' ? '📌 Pin this live answer' : '📌 Pin (Then / Now)';
  const kids = s.series.children(sel.parentT, sel.interval);
  drawMini($<HTMLCanvasElement>('miniWcf'), kids as (MiniBar | undefined)[], { upper: sel.upper, lower: sel.lower, decisiveIndex: r.decisiveIndex });
}

function onBoundInput(commit = false): void {
  const s = session;
  const sel = s?.chart.getSelection();
  if (!s || !sel) return;
  const u = parseFloat($<HTMLInputElement>('upper').value);
  const l = parseFloat($<HTMLInputElement>('lower').value);
  if (!Number.isFinite(u) || !Number.isFinite(l) || u === l) return;
  // While typing, apply only valid pairs; on commit (blur/Enter) accept either
  // order: the higher value becomes the upper boundary.
  if (!commit && u < l) return;
  s.chart.setSelection({ ...sel, upper: Math.max(u, l), lower: Math.min(u, l) });
}

function tryLatest(): void {
  const s = session;
  if (!s) return;
  interval = 300;
  syncTf();
  s.chart.setInterval(300);
  const bars = s.series.bars(300);
  const now = s.now();
  // Latest CLOSED 5m candle (a forming candle would just say "pending").
  const closed = [...bars].reverse().find((b) => b.t + 300 <= now) ?? bars.at(-1);
  if (closed) s.chart.selectCandle(closed.t, 300);
  s.chart.scrollToLatest();
}

async function shareView(): Promise<void> {
  const s = session;
  const sel = s?.chart.getSelection();
  const out = $('shareOut');
  if (!s || !sel || s.kind !== 'market') return;
  out.hidden = false;
  out.textContent = 'Creating view…';
  try {
    const res = await fetch('/api/views', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ symbol: s.symbol, interval: 300, parentT: sel.parentT, upper: sel.upper, lower: sel.lower }) });
    const j = (await res.json()) as { url?: string; error?: string; view?: { evidenceRevision?: string } };
    if (!res.ok || !j.url) throw new Error(j.error ?? `HTTP ${res.status}`);
    const local = s.chart.getAnalysis();
    const agree = local?.evidence === j.view?.evidenceRevision;
    shareEvidence = local?.evidence ?? null;
    const abs = new URL(j.url, location.href).toString();
    out.innerHTML =
      `<a href="${escapeHtml(abs)}" target="_blank" rel="noopener">${escapeHtml(abs)}</a><br>` +
      (agree
        ? `✓ Server agrees: same evidence revision <code>${escapeHtml(j.view?.evidenceRevision ?? '')}</code>.`
        : `Server evidence <code>${escapeHtml(j.view?.evidenceRevision ?? '?')}</code> differs from this screen (new data arrived in between); each answer carries its own revision.`);
    void navigator.clipboard?.writeText(abs).catch(() => undefined);
  } catch (e) {
    out.textContent = 'Could not create view: ' + (e instanceof Error ? e.message : 'error');
  }
}

// ---------------- Then / Now panel ----------------

function pinTitle(p: Pin): string {
  return `${p.symbol} · ${p.interval / 60}m · ${fmtFullTime(p.parentT)} ${tzLabel()}`;
}

function revealOpenPin(): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>('#pinList .pin.open');
    if (!el) return;
    $('tab-pins').scrollTop = 0;
    // On narrow screens the panel sits below the chart: bring the comparison up.
    if (window.matchMedia('(max-width: 900px)').matches) {
      const tabs = document.querySelector<HTMLElement>('.tabs');
      const top = (tabs ?? el).getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, top - 4));
    }
  });
}

function renderPins(): void {
  const list = $('pinList');
  const count = $('pinCount');
  count.hidden = pins.length === 0;
  count.textContent = String(pins.length);
  $('pinsIntro').hidden = pins.length > 0;
  const s = session;
  if (!s) {
    list.innerHTML = '';
    return;
  }
  s.chart.setMarkers(pins.map((p, i) => ({ t: p.parentT, label: `📌${i + 1}` })));
  if (openPin && !pins.includes(openPin)) openPin = null;
  const open = openPin ?? pins.at(-1) ?? null;
  // Newest first; only one card is expanded, the rest are one-line history rows.
  const order = pins.map((p, i) => ({ p, n: i + 1 })).reverse();
  const key = order.map((o) => `${o.n}${o.p === open ? '*' : ''}`).join(',');
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.innerHTML = '';
    for (const { p, n } of order) {
      const el = document.createElement('div');
      const isOpen = p === open;
      el.className = 'pin' + (isOpen ? ' open' : ' row');
      el.innerHTML = isOpen
        ? `
        <div class="head"><button class="link" title="Show this candle and its pinned levels on the chart">📌${n} · ${escapeHtml(pinTitle(p))}</button><button class="x" title="Remove pin" aria-label="Remove pin ${n}">✕</button></div>
        <div class="lv">Pinned question: which is reached first, <span class="c-upper">▲ ${fmtPrice(p.upper, decimalsOf(p))}</span> or <span class="c-lower">▼ ${fmtPrice(p.lower, decimalsOf(p))}</span>?</div>
        <div class="lvwarn" hidden><span></span> <button class="btn small restore">Restore pinned levels</button></div>
        <div class="ptitle"></div>
        <div class="ohlcrow"></div>
        <div class="cols">
          <div><h5>THEN · pinned</h5><canvas class="mini then" tabindex="0" aria-label="Pinned 1m minutes"></canvas><div class="v then-v"></div><div class="dec then-d"></div></div>
          <div><h5 class="now-h">NOW</h5><canvas class="mini now" tabindex="0" aria-label="Current 1m minutes"></canvas><div class="v now-v"></div><div class="dec now-d"></div></div>
        </div>
        <p class="evline"></p>
        <ul class="deltas"></ul>
        <p class="minute-detail" hidden></p>
        <p class="summary"></p>`
        : `<button class="rowbtn" title="Expand"><span>📌${n} · ${escapeHtml(fmtFullTime(p.parentT))}</span> <span class="rowv"></span> <span class="chev">▸</span></button><button class="x" title="Remove pin" aria-label="Remove pin ${n}">✕</button>`;
      (el.querySelector('.x') as HTMLButtonElement).onclick = () => {
        pins = pins.filter((x) => x !== p);
        savePins();
        renderPins();
      };
      if (isOpen) {
        const restore = () => {
          interval = p.interval;
          syncTf();
          s.chart.setInterval(p.interval);
          s.chart.setSelection({ parentT: p.parentT, interval: p.interval, upper: p.upper, lower: p.lower });
          renderPins();
        };
        (el.querySelector('.link') as HTMLButtonElement).onclick = () => {
          restore();
          s.chart.frameCandle(p.parentT);
        };
        (el.querySelector('.restore') as HTMLButtonElement).onclick = restore;
        wireMinuteFocus(el);
      } else {
        (el.querySelector('.rowbtn') as HTMLButtonElement).onclick = () => {
          openPin = p;
          renderPins();
        };
      }
      el.dataset.n = String(n);
      list.appendChild(el);
    }
  }
  for (const el of Array.from(list.children) as HTMLElement[]) {
    const p = pins[Number(el.dataset.n) - 1];
    if (!p) continue;
    const cmp = comparePin(s.series, p, s.now());
    if (el.classList.contains('open')) fillPin(el, cmp);
    else (el.querySelector('.rowv') as HTMLElement).textContent = cmp.verdictChanged || cmp.resolved ? `${headline(p.result)} → ${headline(cmp.now.result)}` : headline(cmp.now.result);
  }
  // Keep the Pin button state in step with the pin list.
  if (session) renderAnalysis(session.chart.getAnalysis());
}

function decimalsOf(p: Pin): number {
  return DECIMALS[p.symbol] ?? 2;
}

function hhmm(t: number): string {
  return fmtFullTime(t).split(' ').at(-1) ?? '';
}

/** One sentence that explains the change, derived only from the evidence. */
function evidenceLine(cmp: PinComparison, d: number): string {
  const then = cmp.pin.result;
  const now = cmp.now.result;
  const f = (x: number) => fmtPrice(x, d);
  if (!cmp.verdictChanged) return '';
  const k = now.decisiveIndex;
  const nb = k >= 0 ? cmp.now.children[k] : null;
  const tb = k >= 0 ? cmp.pin.children[k] : null;
  const change = k >= 0 ? cmp.childChanges[k] : 'same';
  const kind = change === 'added' ? 'late-arriving' : change === 'revised' ? 'revised' : change === 'confirmed-same' ? 'confirmed' : '';
  if ((now.verdict === 'upper_first' || now.verdict === 'lower_first') && nb) {
    const lower = now.verdict === 'lower_first';
    const field = lower ? 'low' : 'high';
    const v = lower ? nb.l : nb.h;
    const was = tb ? (lower ? tb.l : tb.h) : null;
    const level = lower ? cmp.pin.lower : cmp.pin.upper;
    const verb = lower ? (v < level ? 'fell below' : 'touched') : v > level ? 'rose above' : 'touched';
    let line = `Minute ${k + 1}'s ${kind ? kind + ' ' : ''}${field} (${f(v)}${was !== null && was !== v ? `, was ${f(was)}` : ''}) ${verb} your ${lower ? 'lower' : 'upper'} level (${f(level)})`;
    if ((then.verdict === 'upper_first' || then.verdict === 'lower_first') && then.decisiveIndex > k) {
      line += `, before the ${then.verdict === 'upper_first' ? 'upper' : 'lower'} ${then.certainty === 'confirmed' ? 'touch' : 'observation'} in minute ${then.decisiveIndex + 1}.`;
    } else if (then.verdict === 'unknown') {
      line += `. When pinned, minute ${then.decisiveIndex + 1} was missing, so the order could not be known.`;
    } else line += '.';
    return line;
  }
  if (now.verdict === 'ambiguous' && k >= 0) return `Minute ${k + 1} now contains both levels; a 1m candle does not record which came first.`;
  if (now.verdict === 'unknown' && k >= 0) return `Minute ${k + 1} is now missing, so the order can no longer be decided.`;
  return '';
}

function deltaItems(cmp: PinComparison, d: number): string[] {
  const f = (x: number) => fmtPrice(x, d);
  const out: string[] = [];
  cmp.childChanges.forEach((c, i) => {
    if (c === 'same') return;
    const a = cmp.pin.children[i];
    const b = cmp.now.children[i];
    const t = cmp.pin.parentT + i * 60;
    const head = `Minute ${i + 1} · ${hhmm(t)}`;
    if (c === 'added' && b) out.push(`${head}: arrived late (${b.status}) · H ${f(b.h)} · L ${f(b.l)}`);
    else if (c === 'removed') out.push(`${head}: no longer present`);
    else if (c === 'confirmed-same') return;
    else if (c === 'revised' && a && b) {
      const parts: string[] = [];
      if (a.l !== b.l) parts.push(`low ${f(a.l)} → ${f(b.l)}`);
      if (a.h !== b.h) parts.push(`high ${f(a.h)} → ${f(b.h)}`);
      if (a.o !== b.o) parts.push(`open ${f(a.o)} → ${f(b.o)}`);
      if (a.c !== b.c) parts.push(`close ${f(a.c)} → ${f(b.c)}`);
      out.push(`${head}: ${parts.join(', ')} (${a.status} → ${b.status})`);
    }
  });
  const same = cmp.childChanges.map((c, i) => (c === 'confirmed-same' ? i + 1 : 0)).filter(Boolean);
  if (same.length) out.push(`${same.length > 1 ? 'Minutes' : 'Minute'} ${same.join(', ')}: confirmed by the provider, values unchanged`);
  return out;
}

function fillPin(el: HTMLElement, cmp: PinComparison): void {
  const p = cmp.pin;
  const d = decimalsOf(p);
  const f = (x: number) => fmtPrice(x, d);
  // One common y-domain for both sides, including both pinned levels.
  const all = [...p.children, ...cmp.now.children].filter(Boolean) as MiniBar[];
  const range = { min: Math.min(p.lower, ...all.map((b) => b.l)), max: Math.max(p.upper, ...all.map((b) => b.h)) };
  const focus = Number(el.dataset.focus ?? -1);
  drawMini(el.querySelector('canvas.then') as HTMLCanvasElement, p.children, { upper: p.upper, lower: p.lower, decisiveIndex: p.result.decisiveIndex, changes: cmp.childChanges, outlineChanged: true, focusIndex: focus, range });
  drawMini(el.querySelector('canvas.now') as HTMLCanvasElement, cmp.now.children, { upper: p.upper, lower: p.lower, decisiveIndex: cmp.now.result.decisiveIndex, changes: cmp.childChanges, outlineChanged: true, focusIndex: focus, range });
  const side = (r: FirstTouchResult) => r.verdict === 'upper_first' || r.verdict === 'lower_first';
  const title = el.querySelector('.ptitle') as HTMLElement;
  title.textContent = cmp.silentChange
    ? side(p.result) && side(cmp.now.result)
      ? 'Same 5m candle. Different first touch.'
      : 'Same 5m candle. Different answer.'
    : cmp.verdictChanged
      ? 'The answer changed, and so did the 5m candle.'
      : cmp.resolved
        ? 'Candle closed. No data changed.'
        : p.result.certainty !== cmp.now.result.certainty
          ? `Same answer, now ${cmp.now.result.certainty}.`
          : 'No change since pinned.';
  el.classList.toggle('changed', cmp.verdictChanged);
  const ohlc = (b: typeof p.parent) => (b ? `O ${f(b.o)} · H ${f(b.h)} · L ${f(b.l)} · C ${f(b.c)}` : 'no candle');
  (el.querySelector('.ohlcrow') as HTMLElement).innerHTML = cmp.parentOhlcChanged
    ? `<div><b>5m then</b> ${escapeHtml(ohlc(p.parent))}</div><div><b>5m now</b> ${escapeHtml(ohlc(cmp.now.parent))}</div>`
    : `<div><b>5m OHLC, identical then and now</b> ${escapeHtml(ohlc(cmp.now.parent))}</div>`;
  const tv = el.querySelector('.then-v') as HTMLElement;
  const nv = el.querySelector('.now-v') as HTMLElement;
  tv.textContent = headline(p.result);
  tv.className = 'v then-v ' + p.result.certainty;
  nv.textContent = headline(cmp.now.result);
  nv.className = 'v now-v ' + cmp.now.result.certainty;
  const dec = (r: FirstTouchResult) => (r.decisiveIndex >= 0 ? `decided by minute ${r.decisiveIndex + 1} · ${hhmm(p.parentT + r.decisiveIndex * 60)}` : '');
  (el.querySelector('.then-d') as HTMLElement).textContent = dec(p.result);
  (el.querySelector('.now-d') as HTMLElement).textContent = dec(cmp.now.result);
  (el.querySelector('.evline') as HTMLElement).textContent = evidenceLine(cmp, d);
  (el.querySelector('.deltas') as HTMLElement).innerHTML = deltaItems(cmp, d)
    .map((x) => `<li>${escapeHtml(x)}</li>`)
    .join('');
  // A different current selection on this candle is a user edit, not a data revision.
  const sel = session?.chart.getSelection();
  const warn = el.querySelector('.lvwarn') as HTMLElement;
  const differs = !!sel && sel.parentT === p.parentT && (sel.upper !== p.upper || sel.lower !== p.lower);
  warn.hidden = !differs;
  if (differs && sel) (warn.querySelector('span') as HTMLElement).textContent = `Pinned levels differ from your current levels (▲ ${f(sel.upper)} · ▼ ${f(sel.lower)}). This pin still answers its original question.`;
  (el.querySelector('.summary') as HTMLElement).textContent = cmp.summary;
  // Minute detail for the focused child (interactive evidence).
  const md = el.querySelector('.minute-detail') as HTMLElement;
  if (focus >= 0) {
    const a = p.children[focus];
    const b = cmp.now.children[focus];
    const desc = (x: typeof a, label: string) => (x ? `${label}: H ${f(x.h)} · L ${f(x.l)} (${x.status})` : `${label}: missing`);
    md.hidden = false;
    md.textContent = `Minute ${focus + 1} · ${hhmm(p.parentT + focus * 60)}–${hhmm(p.parentT + (focus + 1) * 60)} ${tzLabel()} · ${desc(a, 'then')} · ${desc(b, 'now')} · source: ${session?.source === 'twelvedata' ? 'Twelve Data' : 'simulated'}`;
  } else md.hidden = true;
}

/** Hover, tap or arrow keys on either mini chart select the same minute on both sides. */
function wireMinuteFocus(el: HTMLElement): void {
  const set = (i: number) => {
    el.dataset.focus = String(i);
    const s = session;
    const p = pins[Number(el.dataset.n) - 1];
    if (s && p) fillPin(el, comparePin(s.series, p, s.now()));
  };
  for (const c of Array.from(el.querySelectorAll<HTMLCanvasElement>('canvas.mini'))) {
    const at = (e: PointerEvent) => Math.max(0, Math.min(4, Math.floor((e.offsetX / (c.clientWidth || 1)) * 5)));
    c.addEventListener('pointermove', (e) => set(at(e)));
    c.addEventListener('pointerdown', (e) => set(at(e)));
    c.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse') set(-1);
    });
    c.addEventListener('keydown', (e) => {
      const cur = Number(el.dataset.focus ?? -1);
      if (e.key === 'ArrowRight') set(Math.min(4, cur + 1));
      else if (e.key === 'ArrowLeft') set(Math.max(0, cur < 0 ? 0 : cur - 1));
      else if (e.key === 'Escape') set(-1);
      else return;
      e.preventDefault();
    });
    c.addEventListener('blur', () => set(-1));
  }
}

// ---------------- status / data panel ----------------

function onFeedEvent(e: FeedEvent): void {
  logEvent(e.text, e.kind, e.at);
}

function logEvent(text: string, kind: string, at = Date.now() / 1000): void {
  const li = document.createElement('li');
  li.className = kind;
  li.textContent = `${fmtFullTime(at)}  ${text}`;
  const log = $('log');
  log.prepend(li);
  while (log.childElementCount > 60) log.lastElementChild?.remove();
}

function setPill(id: string, cls: string, text: string, title = ''): void {
  const el = $(id);
  el.className = 'pill ' + cls;
  el.textContent = text;
  el.title = title;
  el.hidden = false;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

function renderStatus(): void {
  const s = session;
  if (!s) return;
  if (s.kind === 'market') {
    const rs = relay?.state ?? 'connecting';
    if (rs !== 'open') setPill('conn', rs === 'reconnecting' ? 'disconnected' : 'backfilling', rs === 'reconnecting' ? 'reconnecting…' : 'connecting…');
    else if (s.error && !s.series.m1.size) setPill('conn', 'disconnected', 'provider unavailable', s.error);
    else if (s.market?.state === 'closed') setPill('conn', 'idle', 'history only', 'Market closed: no live updates expected');
    else if (s.upstream === 'open' && s.lastTickAt && Date.now() - s.lastTickAt < 90_000) setPill('conn', 'live', 'live', `Last tick ${ago(Date.now() - s.lastTickAt)}`);
    else if (s.upstream === 'unavailable') setPill('conn', 'disconnected', 'live feed unavailable', 'Provider refused the live subscription for this symbol; history only');
    else if (s.upstream === 'backoff' || s.upstream === 'connecting') setPill('conn', 'backfilling', 'provider reconnecting…');
    else setPill('conn', 'backfilling', 'waiting for ticks…');
    const m = s.market;
    if (m) {
      const last = m.lastDataT ? `last bar ${fmtFullTime(m.lastDataT)}` : '';
      setPill('mkt', m.state === 'open' ? 'open' : m.state === 'closed' ? 'closed' : 'idle', m.state === 'open' ? 'market open' : m.state === 'closed' ? `market closed${last ? ' · ' + last : ''}` : m.reason.toLowerCase(), m.reason + (m.source === 'provider' ? ' (provider session flag)' : ''));
    }
  } else if (s.kind === 'lab' && s.ctl && s.feed) {
    const st = s.feed.isConnected ? s.ctl.state : 'disconnected';
    setPill('conn', st, st === 'live' ? `simulated · ${speed}×` : st);
    $('mkt').hidden = true;
  } else {
    setPill('conn', 'paused', 'replay · paused');
    $('mkt').hidden = true;
  }
}

function pct(a: number[], p: number): number {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))] as number;
}

function renderFeedPanel(): void {
  const s = session;
  if (!s) return;
  const c = s.series.counters;
  const m = s.chart.metrics();
  const now = performance.now();
  if (now - tickRate.last >= 1000) {
    tickRate.perSec = (tickRate.count * 1000) / (now - tickRate.last);
    tickRate.count = 0;
    tickRate.last = now;
  }
  $('feedSource').innerHTML = s.source === 'twelvedata' ? `Source: <b>Twelve Data</b> via the Tracebar relay. The API key stays on the server.` : `Source: <b>simulated</b> deterministic market (seed ${SEED}). Not real prices.`;
  const cell = (k: string, v: string | number) => `<div><span>${k}</span><b>${v}</b></div>`;
  $('counters').innerHTML = [
    cell('Ticks received', c.ticks),
    cell('Duplicates ignored', c.duplicateTicks),
    cell('Out-of-order ticks', c.outOfOrderTicks),
    cell('Late ticks ignored', c.lateTicksIgnored),
    cell('Minutes confirmed', c.barsConfirmed),
    cell('Live minutes revised', c.barsRevised),
    cell('Gaps detected', c.gapsDetected),
    cell('Gaps repaired', c.gapsRepaired),
    cell('Reconnects', s.kind === 'market' ? (relay?.reconnects ?? 0) : c.reconnects),
    cell('Data revision', s.series.revision),
  ].join('');
  $('perf').innerHTML = [
    cell('Frame p50 / p95', `${m.p50Ms.toFixed(2)} / ${m.p95Ms.toFixed(2)} ms`),
    cell('Receive→draw p50 / p95', r2d.length ? `${pct(r2d, 0.5).toFixed(1)} / ${pct(r2d, 0.95).toFixed(1)} ms` : '—'),
    cell('Relay round trip', s.kind === 'market' && relay?.rttMs != null ? `${relay.rttMs.toFixed(0)} ms` : '—'),
    cell('Ticks / s', tickRate.perSec.toFixed(1)),
    cell('Bars drawn', m.barsDrawn),
    cell('1m bars held', `${s.series.m1.size} / ${s.series.m1.capacity}`),
  ].join('');
}

// ---------------- chrome, tabs, controls ----------------

function renderChrome(): void {
  const s = session;
  const market = s?.kind === 'market';
  document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => b.classList.toggle('on', (b.dataset.mode === 'market') === market));
  $('syms').hidden = !market;
  document.querySelectorAll<HTMLButtonElement>('#syms button').forEach((b) => b.classList.toggle('on', b.dataset.sym === symbol));
  document.querySelectorAll<HTMLElement>('.labonly').forEach((e) => (e.hidden = s?.kind !== 'lab'));
  $('simBadge').hidden = market;
  $('drop').hidden = s?.kind === 'demo';
  $('demo').textContent = s?.kind === 'demo' ? 'Exit demo' : 'Recovery demo';
  const legend = market
    ? `Market data: <a href="https://twelvedata.com" target="_blank" rel="noopener">Data by Twelve Data</a> · solid candles = provider-confirmed · hollow dashed = live (provisional) · amber = missing minutes`
    : `<b class="simtag">SIMULATED DATA</b> · deterministic seed ${SEED} · not real prices · solid = confirmed · hollow dashed = provisional · amber = missing`;
  $('foot').innerHTML = `<span class="fl">${legend}</span><a class="fr" href="https://youtu.be/81R1rDutQvI" target="_blank" rel="noopener">▶ Demo video</a>`;
  renderStatus();
}

function selectTab(name: string): void {
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll<HTMLElement>('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-' + name));
  if (name === 'wcf' && session) renderAnalysis(session.chart.getAnalysis());
  if (name === 'pins') renderPins();
}

function syncTf(): void {
  document.querySelectorAll<HTMLButtonElement>('#tf button').forEach((b) => b.classList.toggle('on', Number(b.dataset.iv) === interval));
}

function showBanner(html: string, bind?: () => void): void {
  const b = $('banner');
  b.innerHTML = html;
  b.hidden = false;
  bind?.();
  // On phones the caption is fixed above the footer: reserve its height so it never covers content.
  document.body.classList.add('has-banner');
  document.body.style.setProperty('--banner-h', `${Math.ceil(b.getBoundingClientRect().height)}px`);
}

function hideBanner(): void {
  $('banner').hidden = true;
  document.body.classList.remove('has-banner');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function setMode(mode: 'market' | 'lab'): void {
  if (mode === 'market') startMarket(symbol);
  else {
    relay?.destroy();
    relay = null;
    startLab();
  }
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

function inspect(): (ChartSnapshot & { source: string; mode: string }) | null {
  const s = session;
  if (!s) return null;
  return deepFreeze({ ...structuredClone(s.chart.inspect()), source: s.source === 'twelvedata' ? 'Twelve Data (via relay)' : 'simulated', mode: s.kind });
}

function init(): void {
  const syms = $('syms');
  for (const s of SYMBOLS) {
    const b = document.createElement('button');
    b.textContent = s;
    b.dataset.sym = s;
    b.onclick = () => startMarket(s);
    syms.appendChild(b);
  }
  document.querySelectorAll<HTMLButtonElement>('#mode button').forEach((b) => (b.onclick = () => setMode(b.dataset.mode === 'lab' ? 'lab' : 'market')));
  document.querySelectorAll<HTMLButtonElement>('#tf button').forEach((b) =>
    b.addEventListener('click', () => {
      interval = Number(b.dataset.iv);
      syncTf();
      session?.chart.setInterval(interval);
    }),
  );
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab ?? 'wcf')));
  $<HTMLSelectElement>('speed').addEventListener('change', (e) => (speed = Number((e.target as HTMLSelectElement).value)));
  $<HTMLInputElement>('rough').addEventListener('change', (e) => {
    rough = (e.target as HTMLInputElement).checked;
    if (session?.feed) session.feed.damage = rough ? ROUGH : CLEAN;
  });
  $('drop').addEventListener('click', () => {
    if (session?.kind === 'lab') session.feed?.disconnect(150);
    else if (session?.kind === 'market') relay?.drop();
  });
  $('demo').addEventListener('click', () => (session?.kind === 'demo' ? exitDemo() : startDemo()));
  $('tryDemo').addEventListener('click', startDemo);
  $('tryWcf').addEventListener('click', tryLatest);
  $('golive').addEventListener('click', () => session?.chart.scrollToLatest());
  for (const id of ['upper', 'lower']) {
    $(id).addEventListener('input', () => onBoundInput(false));
    $(id).addEventListener('change', () => {
      onBoundInput(true);
      const sel = session?.chart.getSelection();
      if (sel) {
        $<HTMLInputElement>('upper').value = String(sel.upper);
        $<HTMLInputElement>('lower').value = String(sel.lower);
      }
    });
  }
  $('clearSel').addEventListener('click', () => session?.chart.setSelection(null));
  $('shareBtn').addEventListener('click', () => void shareView());
  $('pinBtn').addEventListener('click', () => {
    const s = session;
    const sel = s?.chart.getSelection();
    if (!s || !sel) return;
    pins.push(createPin(s.series, sel.parentT, sel.interval, sel.upper, sel.lower, s.now()));
    savePins();
    renderPins();
    selectTab('pins');
  });
  $('copyJson').addEventListener('click', () => void navigator.clipboard?.writeText(JSON.stringify(inspect(), null, 2)));

  window.setInterval(() => {
    renderFeedPanel();
    renderStatus();
    if ($('tab-inspect').classList.contains('on') && session) $('json').textContent = JSON.stringify(inspect(), null, 2);
  }, 500);

  // Read-only agent interface: frozen copies of view summaries only. No series,
  // stores, chart instances or mutators are reachable from here.
  const api = Object.freeze({
    version: 1,
    inspect: () => inspect(),
    analysis: () => {
      const r = session?.chart.getAnalysis();
      return r
        ? deepFreeze({ headline: headline(r), verdict: r.verdict, certainty: r.certainty, basis: r.basis, decisiveMinute: r.decisiveIndex >= 0 ? r.decisiveIndex + 1 : null, coverage: { present: r.present, expected: r.expected }, reason: r.explanation, evidenceRevision: r.evidence })
        : null;
    },
    pins: () =>
      session
        ? deepFreeze(
            pins.map((p) => {
              const c = comparePin(session!.series, p, session!.now());
              return {
                symbol: p.symbol,
                mode: session!.kind,
                interval: p.interval,
                parentT: p.parentT,
                parentIso: new Date(p.parentT * 1000).toISOString(),
                pinnedLevels: { upper: p.upper, lower: p.lower },
                then: { headline: headline(p.result), verdict: p.result.verdict, certainty: p.result.certainty, reason: p.result.explanation, evidenceRevision: p.result.evidence },
                now: { headline: headline(c.now.result), verdict: c.now.result.verdict, certainty: c.now.result.certainty, reason: c.now.result.explanation, evidenceRevision: c.now.result.evidence },
                conclusionChanged: c.verdictChanged,
                resolvedByClose: c.resolved,
                ohlcChanged: c.parentOhlcChanged,
                childChanges: c.childChanges,
                summary: c.summary,
              };
            }),
          )
        : [],
  });
  Object.defineProperty(window, 'tracebar', { value: api, writable: false, configurable: false });

  startMarket(symbol);
}

init();
