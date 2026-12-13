import { MarketSeries } from '../core/series.ts';
import { FeedController } from '../core/engine.ts';
import type { FeedEvent } from '../core/engine.ts';
import { MarketModel, SimFeed, CLEAN, ROUGH } from '../core/simulator.ts';
import { createPin, comparePin } from '../core/pin.ts';
import type { Pin, PinComparison } from '../core/pin.ts';
import { VERDICT_LABEL } from '../core/firstTouch.ts';
import type { FirstTouchResult } from '../core/firstTouch.ts';
import { recoveryScenario } from '../core/fixtures.ts';
import { createChart, fmtFullTime, fmtPrice } from './chart.ts';
import type { TracebarChart } from './chart.ts';
import { drawMini } from './mini.ts';
import type { MiniBar } from './mini.ts';

/**
 * Demo host. Wires the core (series, feed controller, simulator) to the chart
 * and side panels. Two sessions: a live simulated feed, and a scripted
 * recovery demo. Switching sessions destroys and recreates the chart.
 */

const SEED = 20261213;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

interface Session {
  chart: TracebarChart;
  series: MarketSeries;
  now: () => number;
  stop(): void;
  kind: 'live' | 'demo';
  feed?: SimFeed;
  ctl?: FeedController;
}

let session: Session | null = null;
let pins: Pin[] = [];
let interval = 60;
let speed = 10;
let rough = true;
let tickRate = { count: 0, last: performance.now(), perSec: 0 };

// ---------------- sessions ----------------

function startLive(): void {
  teardown();
  const series = new MarketSeries('SIM:BTC/USD');
  const realStart = Date.now() / 1000;
  const simStart = Math.floor(realStart);
  let simNow = simStart;
  let lastReal = performance.now();
  const now = () => simNow;
  const minuteNow = Math.floor(simStart / 60) * 60;
  const histMinutes = 1440;
  const model = new MarketModel({ seed: SEED, startT: minuteNow - histMinutes * 60, startPrice: 42_000 });
  // Simulated REST latency: fast first load, slower backfill so recovery is visible.
  let loaded = false;
  const provider = {
    history: (from: number, to: number) =>
      new Promise<ReturnType<MarketModel['history']>>((res) => setTimeout(() => res(model.history(from, to)), loaded ? 1500 : 150)),
  };
  const ctl = new FeedController(series, provider);
  const chart = createChart($('chart'), { series, interval, clock: now });
  let started = false;

  const feed = new SimFeed(
    model,
    minuteNow,
    {
      tick: (t) => {
        tickRate.count++;
        ctl.tick(t);
      },
      confirm: (b) => ctl.confirm(b),
      status: (s) => {
        if (s === 'disconnected') ctl.disconnected(simNow);
        else void ctl.reconnected(simNow);
      },
    },
    rough ? ROUGH : CLEAN,
  );

  const offEvents = ctl.onEvent(onFeedEvent);
  setStatus('connecting');
  void ctl.loadHistory(model.startT, minuteNow - 60, simNow).then(() => {
    if (session?.feed !== feed) return;
    started = true;
    loaded = true;
    chart.scrollToLatest();
    feed.advance(simNow);
  });

  const timer = window.setInterval(() => {
    const t = performance.now();
    simNow += ((t - lastReal) / 1000) * speed;
    lastReal = t;
    if (started) feed.advance(simNow);
    refreshStatus();
  }, 100);

  session = {
    chart,
    series,
    now,
    feed,
    ctl,
    kind: 'live',
    stop() {
      clearInterval(timer);
      offEvents();
      chart.destroy();
    },
  };
  wireChart(chart);
  $('demo').textContent = 'Recovery demo';
  $('banner').hidden = true;
  $('drop').removeAttribute('disabled');
}

function startDemo(): void {
  teardown();
  const series = new MarketSeries('SIM:BTC/USD');
  const sc = recoveryScenario(Math.floor(Date.now() / 1000) - 600, 7);
  let simNow = sc.bucketT + 10;
  const now = () => simNow;
  interval = 300;
  syncTf();
  const chart = createChart($('chart'), { series, interval: 300, clock: now, rightOffsetBars: 8 });
  series.setHistory(sc.history);
  // Replay the live feed for the 5m candle (provisional, minute 2's dip lost).
  for (const t of sc.liveTicks) series.applyTick(t);
  simNow = sc.closeTime;
  chart.time.spacing = 18;
  chart.scrollToLatest();
  chart.setSelection({ parentT: sc.bucketT, interval: 300, upper: sc.upper, lower: sc.lower });
  pins = [];
  const pin = createPin(series, sc.bucketT, 300, sc.upper, sc.lower, simNow);
  pins.push(pin);

  session = {
    chart,
    series,
    now,
    kind: 'demo',
    stop() {
      chart.destroy();
    },
  };
  wireChart(chart);
  setStatus('paused', 'replay · paused');
  $('drop').setAttribute('disabled', '');
  $('demo').textContent = 'Back to live';
  showBanner(
    `<b>Step 1 — live view.</b> This 5m candle was built from live ticks. During minute 2 the feed dropped the ticks of a sharp dip. ` +
      `Tracebar says <b>${VERDICT_LABEL[pin.result.verdict]}</b> (${pin.result.basis}). The observation is pinned.` +
      `<div class="row"><button class="btn accent" id="reconcile">Reconcile with provider →</button></div>`,
  );
  $('reconcile').onclick = () => {
    for (const b of sc.confirmed) series.applyConfirmed(b);
    simNow += 20;
    const cmp = comparePin(series, pin, simNow);
    showBanner(
      `<b>Step 2 — after reconciliation.</b> The provider's confirmed minute 2 contains the dip. ` +
        `The 5m candle's OHLC is <b>${cmp.parentOhlcChanged ? 'different' : 'identical'}</b>, but the conclusion changed: ` +
        `<b>${VERDICT_LABEL[cmp.pin.result.verdict]} → ${VERDICT_LABEL[cmp.now.result.verdict]}</b>. See the Then / Now tab.` +
        `<div class="row"><button class="btn" id="closeBanner">Close</button></div>`,
    );
    $('closeBanner').onclick = () => ($('banner').hidden = true);
    selectTab('pins');
    renderPins();
  };
  selectTab('wcf');
  renderPins();
}

function teardown(): void {
  session?.stop();
  session = null;
  pins = [];
  renderPins();
  $('log').innerHTML = '';
}

// ---------------- chart wiring ----------------

function wireChart(chart: TracebarChart): void {
  chart.on('click', (e) => {
    if (chart.interval === 300 && e.bar) chart.selectCandle(e.bar.t, 300);
  });
  chart.on('analysis', (r) => renderAnalysis(r));
  chart.on('selection', () => renderAnalysis(chart.getAnalysis()));
  chart.on('viewport', (v) => ($('golive').hidden = v.following));
  chart.series.onChange(() => schedulePanels());
  renderAnalysis(chart.getAnalysis());
}

let panelRaf = 0;
function schedulePanels(): void {
  if (panelRaf) return;
  panelRaf = requestAnimationFrame(() => {
    panelRaf = 0;
    if (pins.length) renderPins();
  });
}

// ---------------- Which first panel ----------------

function renderAnalysis(r: FirstTouchResult | null): void {
  const s = session;
  const sel = s?.chart.getSelection();
  $('wcfBody').hidden = !r || !sel;
  $('wcfHint').hidden = !!r && !!sel;
  if (!s || !r || !sel) return;
  const v = $('verdict');
  v.textContent = VERDICT_LABEL[r.verdict];
  v.className = 'verdict ' + r.verdict;
  const basis = $('basis');
  basis.textContent = r.basis === 'none' ? 'no data' : r.basis;
  basis.className = 'tag ' + r.basis;
  $('coverage').textContent = `${r.present}/${r.expected} minutes`;
  $('candleTime').textContent = fmtFullTime(sel.parentT);
  $('expl').textContent = r.explanation;
  const up = $<HTMLInputElement>('upper');
  const lo = $<HTMLInputElement>('lower');
  if (document.activeElement !== up) up.value = String(sel.upper);
  if (document.activeElement !== lo) lo.value = String(sel.lower);
  const kids = s.series.children(sel.parentT, sel.interval);
  drawMini($<HTMLCanvasElement>('miniWcf'), kids as (MiniBar | undefined)[], { upper: sel.upper, lower: sel.lower, decisiveIndex: r.decisiveIndex });
}

function onBoundInput(): void {
  const s = session;
  const sel = s?.chart.getSelection();
  if (!s || !sel) return;
  const u = parseFloat($<HTMLInputElement>('upper').value);
  const l = parseFloat($<HTMLInputElement>('lower').value);
  if (Number.isFinite(u) && Number.isFinite(l)) s.chart.setSelection({ ...sel, upper: u, lower: l });
}

// ---------------- Then / Now panel ----------------

function renderPins(): void {
  const list = $('pinList');
  const count = $('pinCount');
  count.hidden = pins.length === 0;
  count.textContent = String(pins.length);
  $('pinsHint').hidden = pins.length > 0;
  const s = session;
  if (!s) {
    list.innerHTML = '';
    return;
  }
  s.chart.setMarkers(pins.map((p, i) => ({ t: p.parentT, label: `📌${i + 1}` })));
  // Keep DOM stable: rebuild only when pin count changes.
  if (list.childElementCount !== pins.length) {
    list.innerHTML = '';
    pins.forEach((p, i) => {
      const el = document.createElement('div');
      el.className = 'pin';
      el.innerHTML = `
        <div class="head"><b>📌${i + 1} · ${fmtFullTime(p.parentT)} · ${p.interval / 60}m</b><button class="x" title="Remove">✕</button></div>
        <div class="alert" hidden></div>
        <div class="cols">
          <div><h5>THEN · rev ${p.revision}</h5><canvas class="mini then"></canvas><div class="v then-v"></div><div class="ohlc then-o"></div></div>
          <div><h5 class="now-h">NOW</h5><canvas class="mini now"></canvas><div class="v now-v"></div><div class="ohlc now-o"></div></div>
        </div>
        <p class="summary"></p>`;
      (el.querySelector('.x') as HTMLButtonElement).onclick = () => {
        pins = pins.filter((x) => x !== p);
        renderPins();
      };
      el.querySelector('.head b')?.addEventListener('click', () => {
        s.chart.setInterval(p.interval);
        interval = p.interval;
        syncTf();
        s.chart.setSelection({ parentT: p.parentT, interval: p.interval, upper: p.upper, lower: p.lower });
      });
      list.appendChild(el);
    });
  }
  pins.forEach((p, i) => {
    const el = list.children[i] as HTMLElement;
    const cmp = comparePin(s.series, p, s.now());
    fillPin(el, cmp);
  });
}

function fillPin(el: HTMLElement, cmp: PinComparison): void {
  const p = cmp.pin;
  const all = [...p.children, ...cmp.now.children].filter(Boolean) as MiniBar[];
  const range = { min: Math.min(p.lower, ...all.map((b) => b.l)), max: Math.max(p.upper, ...all.map((b) => b.h)) };
  drawMini(el.querySelector('canvas.then') as HTMLCanvasElement, p.children, { upper: p.upper, lower: p.lower, decisiveIndex: p.result.decisiveIndex, range });
  drawMini(el.querySelector('canvas.now') as HTMLCanvasElement, cmp.now.children, { upper: p.upper, lower: p.lower, decisiveIndex: cmp.now.result.decisiveIndex, changes: cmp.childChanges, range });
  const tv = el.querySelector('.then-v') as HTMLElement;
  const nv = el.querySelector('.now-v') as HTMLElement;
  tv.textContent = `${VERDICT_LABEL[p.result.verdict]} · ${p.result.basis}`;
  tv.className = 'v then-v verdict-' + p.result.verdict;
  nv.textContent = `${VERDICT_LABEL[cmp.now.result.verdict]} · ${cmp.now.result.basis}`;
  (el.querySelector('.now-h') as HTMLElement).textContent = `NOW · rev ${cmp.now.revision}`;
  const o = (b: typeof p.parent) => (b ? `O ${fmtPrice(b.o, 2)} H ${fmtPrice(b.h, 2)}\nL ${fmtPrice(b.l, 2)} C ${fmtPrice(b.c, 2)}` : 'no candle');
  (el.querySelector('.then-o') as HTMLElement).innerText = o(p.parent);
  (el.querySelector('.now-o') as HTMLElement).innerText = o(cmp.now.parent);
  const alert = el.querySelector('.alert') as HTMLElement;
  alert.hidden = !cmp.verdictChanged;
  alert.textContent = cmp.silentChange ? '⚠ Conclusion changed — candle OHLC is identical' : cmp.verdictChanged ? '⚠ Conclusion changed' : '';
  el.classList.toggle('changed', cmp.verdictChanged);
  (el.querySelector('.summary') as HTMLElement).textContent = cmp.summary;
}

// ---------------- Feed panel ----------------

function onFeedEvent(e: FeedEvent): void {
  const li = document.createElement('li');
  li.className = e.kind;
  li.textContent = `${fmtFullTime(e.at)}  ${e.text}`;
  const log = $('log');
  log.prepend(li);
  while (log.childElementCount > 60) log.lastElementChild?.remove();
  refreshStatus();
}

function refreshStatus(): void {
  const s = session;
  if (!s || s.kind !== 'live' || !s.ctl || !s.feed) return;
  const st = s.feed.isConnected ? s.ctl.state : 'disconnected';
  setStatus(st, st === 'live' ? `live · ${speed}×` : st);
}

function setStatus(cls: string, text = cls): void {
  const el = $('status');
  el.className = 'pill ' + cls;
  el.textContent = text;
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
  const cell = (k: string, v: string | number) => `<div><span>${k}</span><b>${v}</b></div>`;
  $('counters').innerHTML = [
    cell('Ticks received', c.ticks),
    cell('Duplicates ignored', c.duplicateTicks),
    cell('Out-of-order ticks', c.outOfOrderTicks),
    cell('Late ticks ignored', c.lateTicksIgnored),
    cell('Bars confirmed', c.barsConfirmed),
    cell('Provisional bars revised', c.barsRevised),
    cell('Gaps detected', c.gapsDetected),
    cell('Gaps repaired', c.gapsRepaired),
    cell('Reconnects', c.reconnects),
    cell('Revision', s.series.revision),
  ].join('');
  $('perf').innerHTML = [
    cell('Frame avg', m.avgMs.toFixed(2) + ' ms'),
    cell('Frame p95', m.p95Ms.toFixed(2) + ' ms'),
    cell('Bars drawn', m.barsDrawn),
    cell('Frames', m.frames),
    cell('Ticks / s', tickRate.perSec.toFixed(1)),
    cell('1m bars stored', `${s.series.m1.size} / ${s.series.m1.capacity}`),
  ].join('');
}

// ---------------- tabs, controls ----------------

function selectTab(name: string): void {
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll<HTMLElement>('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-' + name));
  if (name === 'wcf' && session) renderAnalysis(session.chart.getAnalysis());
  if (name === 'pins') renderPins();
}

function syncTf(): void {
  document.querySelectorAll<HTMLButtonElement>('#tf button').forEach((b) => b.classList.toggle('on', Number(b.dataset.iv) === interval));
}

function showBanner(html: string): void {
  const b = $('banner');
  b.innerHTML = html;
  b.hidden = false;
}

function init(): void {
  $('seed').textContent = String(SEED);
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
  $('drop').addEventListener('click', () => session?.feed?.disconnect(150));
  $('demo').addEventListener('click', () => (session?.kind === 'demo' ? startLive() : startDemo()));
  $('golive').addEventListener('click', () => session?.chart.scrollToLatest());
  $('upper').addEventListener('input', onBoundInput);
  $('lower').addEventListener('input', onBoundInput);
  $('clearSel').addEventListener('click', () => session?.chart.setSelection(null));
  $('pinBtn').addEventListener('click', () => {
    const s = session;
    const sel = s?.chart.getSelection();
    if (!s || !sel) return;
    pins.push(createPin(s.series, sel.parentT, sel.interval, sel.upper, sel.lower, s.now()));
    renderPins();
    selectTab('pins');
  });
  $('copyJson').addEventListener('click', () => void navigator.clipboard?.writeText(JSON.stringify(session?.chart.inspect(), null, 2)));

  window.setInterval(() => {
    renderFeedPanel();
    if ($('tab-inspect').classList.contains('on') && session) $('json').textContent = JSON.stringify(session.chart.inspect(), null, 2);
  }, 500);

  // Minimal agent-facing API: view summaries and actions, never the raw series.
  (window as unknown as { tracebar: object }).tracebar = {
    inspect: () => session?.chart.inspect() ?? null,
    analysis: () => session?.chart.getAnalysis() ?? null,
    pins: () => (session ? pins.map((p) => comparePin(session!.series, p, session!.now())) : []),
    setInterval: (iv: number) => {
      interval = iv;
      syncTf();
      session?.chart.setInterval(iv);
    },
    select: (t: number, upper?: number, lower?: number) => {
      const c = session?.chart;
      if (!c) return null;
      const sel = c.selectCandle(t, 300);
      if (sel && upper !== undefined && lower !== undefined) c.setSelection({ ...sel, upper, lower });
      return c.getAnalysis();
    },
    startDemo,
    startLive,
  };

  startLive();
}

init();
