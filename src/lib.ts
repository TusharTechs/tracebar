/** Public library entry: core + DOM chart adapter. */
export * from './core/index.ts';
export { createChart, TracebarChart, fmtPrice, fmtFullTime } from './web/chart.ts';
export type { ChartOptions, ChartSnapshot, Selection, Marker, CrosshairInfo, RenderMetrics } from './web/chart.ts';
export { drawMini } from './web/mini.ts';
export { DARK, LIGHT } from './web/theme.ts';
export type { Theme } from './web/theme.ts';
