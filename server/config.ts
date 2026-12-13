/** Server configuration and the symbol allowlist (no unrestricted proxying). */

export type AssetClass = 'crypto' | 'stock' | 'forex' | 'etf';

export interface SymbolInfo {
  /** Symbol as used by Twelve Data and by clients. */
  id: string;
  name: string;
  assetClass: AssetClass;
  decimals: number;
  /** Trading schedule used for status when the provider is not asked. */
  schedule: '24x7' | 'fx' | 'us-equity';
}

export const SYMBOLS: readonly SymbolInfo[] = [
  { id: 'BTC/USD', name: 'Bitcoin / US Dollar', assetClass: 'crypto', decimals: 2, schedule: '24x7' },
  { id: 'EUR/USD', name: 'Euro / US Dollar', assetClass: 'forex', decimals: 5, schedule: 'fx' },
  { id: 'AAPL', name: 'Apple Inc. · NASDAQ', assetClass: 'stock', decimals: 2, schedule: 'us-equity' },
  { id: 'SPY', name: 'SPDR S&P 500 ETF · NYSE Arca', assetClass: 'etf', decimals: 2, schedule: 'us-equity' },
];

export function findSymbol(id: unknown): SymbolInfo | undefined {
  return typeof id === 'string' ? SYMBOLS.find((s) => s.id === id) : undefined;
}

export const CONFIG = {
  port: Number(process.env.PORT ?? 5173),
  staticDir: process.env.STATIC_DIR ?? 'dist',
  apiKey: process.env.TWELVEDATA_API_KEY ?? '',
  restBase: 'https://api.twelvedata.com',
  wsUrl: 'wss://ws.twelvedata.com/v1/quotes/price',
  /** Upstream REST budget (Basic plan: 8 credits/min). Keep headroom. */
  restPerMinute: Number(process.env.TD_REST_PER_MINUTE ?? 6),
  /** Stop optional polling when the daily balance falls below this. */
  creditFloor: Number(process.env.TD_CREDIT_FLOOR ?? 60),
  historyBars: 5000,
  maxClients: 300,
  maxClientsPerIp: 6,
  httpPerIpPerMinute: 120,
  /** Grace period before dropping an upstream subscription nobody uses. */
  unsubscribeGraceMs: 60_000,
};
