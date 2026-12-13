import type { ChildChange } from '../core/pin.ts';
import type { Theme } from './theme.ts';
import { DARK } from './theme.ts';

export interface MiniBar {
  o: number;
  h: number;
  l: number;
  c: number;
  status: 'provisional' | 'confirmed';
}

export interface MiniOptions {
  upper: number;
  lower: number;
  decisiveIndex?: number;
  changes?: ChildChange[];
  /** Outline changed minutes (revised / added / removed). */
  outlineChanged?: boolean;
  /** Minute highlighted by the user (hover / tap / keyboard). */
  focusIndex?: number;
  /** Shared price range so Then and Now panels are comparable. */
  range?: { min: number; max: number };
  theme?: Theme;
}

/** Child-minute magnifier: N small candles with the two boundaries. */
export function drawMini(canvas: HTMLCanvasElement, bars: readonly (MiniBar | null | undefined)[], o: MiniOptions): void {
  const th = o.theme ?? DARK;
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const w = canvas.clientWidth || 200;
  const h = canvas.clientHeight || 120;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  let min = o.range?.min ?? Math.min(o.lower, ...bars.filter(Boolean).map((b) => (b as MiniBar).l));
  let max = o.range?.max ?? Math.max(o.upper, ...bars.filter(Boolean).map((b) => (b as MiniBar).h));
  const pad = (max - min) * 0.1 || 1;
  min -= pad;
  max += pad;
  const top = 6;
  const bottom = h - 18;
  const y = (p: number) => bottom - ((p - min) / (max - min)) * (bottom - top);
  const n = bars.length || 1;
  const cw = w / n;
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.textAlign = 'center';

  bars.forEach((b, i) => {
    const xc = cw * i + cw / 2;
    const bw = Math.max(4, Math.min(18, cw * 0.45));
    if (i === o.decisiveIndex) {
      ctx.fillStyle = 'rgba(230,237,243,0.07)';
      ctx.fillRect(cw * i + 2, top - 4, cw - 4, bottom - top + 8);
    }
    const ch = o.changes?.[i];
    if (i === o.focusIndex) {
      ctx.fillStyle = 'rgba(88,166,255,0.16)';
      ctx.fillRect(cw * i + 1, top - 5, cw - 2, bottom - top + 10);
    }
    if (o.outlineChanged && (ch === 'revised' || ch === 'added' || ch === 'removed')) {
      ctx.strokeStyle = th.warn;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cw * i + 2.5, top - 3.5, cw - 5, bottom - top + 7);
      ctx.lineWidth = 1;
    }
    if (!b) {
      ctx.strokeStyle = th.warn;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(xc - bw / 2, top + 4, bw, bottom - top - 8);
      ctx.setLineDash([]);
      ctx.fillStyle = th.warn;
      ctx.fillText('?', xc, (top + bottom) / 2 + 3);
    } else {
      const up = b.c >= b.o;
      const col = up ? th.up : th.down;
      ctx.fillStyle = col;
      ctx.fillRect(Math.round(xc) - 0.5, y(b.h), 1, Math.max(1, y(b.l) - y(b.h)));
      const t = Math.min(y(b.o), y(b.c));
      const bh = Math.max(1, Math.abs(y(b.o) - y(b.c)));
      if (b.status === 'confirmed') ctx.fillRect(xc - bw / 2, t, bw, bh);
      else {
        ctx.globalAlpha = 0.25;
        ctx.fillRect(xc - bw / 2, t, bw, bh);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = col;
        ctx.setLineDash([2, 2]);
        ctx.strokeRect(xc - bw / 2 + 0.5, t + 0.5, bw - 1, bh - 1);
        ctx.setLineDash([]);
      }
    }
    ctx.fillStyle = ch === 'revised' || ch === 'added' ? th.warn : th.axisText;
    ctx.fillText(`${i + 1}${ch === 'revised' ? '*' : ch === 'added' ? '+' : ''}`, xc, h - 5);
  });

  for (const [p, col] of [[o.upper, th.upper], [o.lower, th.lower]] as const) {
    const yy = Math.round(y(p)) + 0.5;
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, yy);
    ctx.lineTo(w, yy);
    ctx.stroke();
  }
}
