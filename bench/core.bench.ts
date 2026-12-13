// Core performance measurements (Node, no DOM). Run: npm run bench
import { MarketSeries } from '../src/core/series.ts';
import { MarketModel } from '../src/core/simulator.ts';
import { whichCameFirst } from '../src/core/firstTouch.ts';

const T0 = 1_765_600_000 - (1_765_600_000 % 300);
const model = new MarketModel({ seed: 1, startT: T0 });

function time(label: string, n: number, fn: () => void): void {
  const t = performance.now();
  fn();
  const ms = performance.now() - t;
  console.log(`${label.padEnd(44)} ${ms.toFixed(1).padStart(8)} ms   ${((ms * 1000) / n).toFixed(3).padStart(8)} µs/op   n=${n}`);
}

const hist = model.history(T0, T0 + 20_000 * 60 - 60);
let s = new MarketSeries('B');
s.agg(300);
time('setHistory 20k confirmed 1m bars (+5m index)', hist.length, () => s.setHistory(hist));

const ticks = [] as { ts: number; price: number }[];
for (let m = 0; m < 1000; m++) ticks.push(...model.ticks(T0 + 20_000 * 60 + m * 60));
s.agg(300);
time('applyTick, in order (live edge)', ticks.length, () => { for (const t of ticks) s.applyTick(t); });

s = new MarketSeries('C');
s.setHistory(hist);
s.agg(300);
const shuffled = ticks.slice();
for (let i = shuffled.length - 1; i > 0; i--) { const j = (i * 7919) % (i + 1); [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]; }
time('applyTick, shuffled + 100% duplicated', ticks.length * 2, () => { for (const t of shuffled) { s.applyTick(t); s.applyTick(t); } });

time('applyConfirmed out of order into 20k history', 1000, () => { for (let k = 0; k < 1000; k++) s.applyConfirmed(model.bar(T0 + ((k * 7919) % 20_000) * 60)!); });

const P = T0 + 10_000 * 60;
const kids = s.children(P, 300);
time('whichCameFirst x 100k', 100_000, () => { for (let k = 0; k < 100_000; k++) whichCameFirst({ parentT: P, childInterval: 60, children: kids, upper: kids[0]!.h, lower: kids[0]!.l - 10, closed: true }); });

const mem = process.memoryUsage();
console.log(`heapUsed ${(mem.heapUsed / 1048576).toFixed(1)} MiB with ${s.m1.size} 1m bars stored (capacity ${s.m1.capacity})`);
