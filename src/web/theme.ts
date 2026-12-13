export interface Theme {
  bg: string;
  grid: string;
  axisText: string;
  axisLine: string;
  crosshair: string;
  labelBg: string;
  labelText: string;
  up: string;
  down: string;
  upProvisional: string;
  downProvisional: string;
  gap: string;
  gapText: string;
  upper: string;
  lower: string;
  selection: string;
  accent: string;
  warn: string;
  font: string;
}

export const DARK: Theme = {
  bg: '#0d1117',
  grid: 'rgba(139,148,158,0.09)',
  axisText: '#8b949e',
  axisLine: 'rgba(139,148,158,0.25)',
  crosshair: 'rgba(201,209,217,0.45)',
  labelBg: '#30363d',
  labelText: '#e6edf3',
  up: '#26a69a',
  down: '#ef5350',
  upProvisional: 'rgba(38,166,154,0.55)',
  downProvisional: 'rgba(239,83,80,0.55)',
  gap: 'rgba(210,153,34,0.08)',
  gapText: 'rgba(210,153,34,0.85)',
  upper: '#58a6ff',
  lower: '#f778ba',
  selection: 'rgba(88,166,255,0.10)',
  accent: '#58a6ff',
  warn: '#d29922',
  font: '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};

export const LIGHT: Theme = {
  ...DARK,
  bg: '#ffffff',
  grid: 'rgba(31,35,40,0.07)',
  axisText: '#57606a',
  axisLine: 'rgba(31,35,40,0.2)',
  crosshair: 'rgba(31,35,40,0.4)',
  labelBg: '#24292f',
  labelText: '#ffffff',
  upProvisional: 'rgba(38,166,154,0.5)',
  downProvisional: 'rgba(239,83,80,0.5)',
  gap: 'rgba(191,135,0,0.08)',
  upper: '#0969da',
  lower: '#bf3989',
  selection: 'rgba(9,105,218,0.08)',
};
