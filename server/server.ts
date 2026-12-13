// Tracebar relay + static server. Usage: node --env-file=.env dist/server.cjs
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gzip } from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import { CONFIG, SYMBOLS, findSymbol } from './config.ts';
import { Hub, parseViewDef } from './hub.ts';
import type { Subscriber, ViewDef } from './hub.ts';
import { ProviderError } from './twelvedata.ts';

const root = resolve(CONFIG.staticDir);
const hub = new Hub(CONFIG.apiKey);
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.md': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};
const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'";

// ---------------- rate limiting ----------------
const buckets = new Map<string, { n: number; reset: number }>();
function allow(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now > b.reset) {
    buckets.set(key, { n: 1, reset: now + windowMs });
    return true;
  }
  b.n++;
  return b.n <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k);
}, 60_000).unref();

function clientIp(req: IncomingMessage): string {
  // The origin only accepts connections from CloudFront (security group), and
  // CloudFront APPENDS the viewer address to any X-Forwarded-For the client
  // sent. Earlier entries are client-controlled, so trust only the last one.
  const xff = req.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : xff;
  const last = raw?.split(',').pop()?.trim();
  return last || req.socket.remoteAddress || 'unknown';
}

// ---------------- views ----------------
const views = new Map<string, { def: ViewDef; createdAt: number }>();
const MAX_VIEWS = 1000;

function json(req: IncomingMessage, res: ServerResponse, code: number, body: unknown, cache = 'no-store'): void {
  const raw = Buffer.from(JSON.stringify(body));
  const gz = raw.length > 2048 && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  const headers = {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': cache,
    ...(gz ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
  };
  if (!gz) {
    res.writeHead(code, headers).end(raw);
    return;
  }
  // Compress on the libuv thread pool, not the event loop.
  gzip(raw, { level: 6 }, (err, out) => {
    if (res.destroyed) return;
    if (err) res.writeHead(code, { ...headers, 'content-encoding': 'identity' }).end(raw);
    else res.writeHead(code, headers).end(out);
  });
}

async function readBody(req: IncomingMessage, max = 2048): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new ProviderError(413, 'Body too large');
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ProviderError(400, 'Invalid JSON');
  }
}

function errorCode(e: unknown): [number, string] {
  if (e instanceof ProviderError) {
    if (e.code === 413 || e.code === 400) return [e.code, e.message];
    if (e.code === 429) return [503, 'Market data provider is rate limited; try again shortly'];
    return [503, 'Market data provider unavailable'];
  }
  return [500, 'Internal error'];
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const ip = clientIp(req);
  if (!allow('http:' + ip, CONFIG.httpPerIpPerMinute)) {
    json(req, res, 429, { error: 'Too many requests' });
    return;
  }
  const p = url.pathname;
  try {
    if (p === '/api/symbols' && req.method === 'GET') {
      json(req, res, 200, { symbols: SYMBOLS.map((s) => ({ symbol: s.id, name: s.name, assetClass: s.assetClass, decimals: s.decimals })), attribution: 'Data by Twelve Data' }, 'public, max-age=300');
      return;
    }
    if (p === '/api/history' && req.method === 'GET') {
      const sym = findSymbol(url.searchParams.get('symbol'));
      if (!sym) {
        json(req, res, 400, { error: 'Unknown symbol', allowed: SYMBOLS.map((s) => s.id) });
        return;
      }
      const sinceRaw = url.searchParams.get('since');
      const since = sinceRaw === null ? undefined : Number(sinceRaw);
      if (since !== undefined && (!Number.isInteger(since) || since < 0)) {
        json(req, res, 400, { error: 'Invalid since' });
        return;
      }
      json(req, res, 200, await hub.snapshot(sym.id, since));
      return;
    }
    if (p === '/api/views' && req.method === 'POST') {
      if (!allow('views:' + ip, 20)) {
        json(req, res, 429, { error: 'Too many views' });
        return;
      }
      const def = parseViewDef(await readBody(req));
      if (!def) {
        json(req, res, 400, { error: 'Invalid view. Expected {symbol, interval: 300, parentT (5m aligned, last 30 days), upper > lower > 0}' });
        return;
      }
      const id = randomBytes(9).toString('base64url');
      if (views.size >= MAX_VIEWS) views.delete(views.keys().next().value as string);
      views.set(id, { def, createdAt: Date.now() });
      json(req, res, 201, { id, url: `/api/views/${id}`, view: { id, ...(await hub.analyze(def)) } });
      return;
    }
    const m = /^\/api\/views\/([A-Za-z0-9_-]{8,32})$/.exec(p);
    if (m && req.method === 'GET') {
      const v = views.get(m[1]!);
      if (!v || Date.now() - v.createdAt > 24 * 3600_000) {
        json(req, res, 404, { error: 'View not found or expired' });
        return;
      }
      json(req, res, 200, { id: m[1], definition: v.def, ...(await hub.analyze(v.def)) });
      return;
    }
    json(req, res, 404, { error: 'Not found' });
  } catch (e) {
    const [code, msg] = errorCode(e);
    json(req, res, code, { error: msg });
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/healthz') {
      json(req, res, 200, hub.health());
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await api(req, res, url);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    let p = normalize(join(root, decodeURIComponent(url.pathname)));
    // Stay inside root (with separator, so a sibling like dist-old is refused)
    // and never serve the server bundle or source maps.
    if ((p !== root && !p.startsWith(root + sep)) || /\.(cjs|map)$/i.test(p)) {
      res.writeHead(403).end();
      return;
    }
    if ((await stat(p).catch(() => null))?.isDirectory()) p = join(p, 'index.html');
    const body = await readFile(p);
    const isApp = p === join(root, 'index.html');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...(isApp ? { 'content-security-policy': APP_CSP } : {}),
      'content-type': types[extname(p)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  }
});

// ---------------- client WebSocket ----------------
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
const perIp = new Map<string, number>();

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const ip = clientIp(req);
  if (url.pathname !== '/ws' || wss.clients.size >= CONFIG.maxClients || (perIp.get(ip) ?? 0) >= CONFIG.maxClientsPerIp) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
  const ip = clientIp(req);
  perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
  let alive = true;
  let msgs = 0;
  const sub: Subscriber = {
    symbols: new Set(),
    send(msg) {
      // Drop rather than buffer without bound for slow clients.
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 1_000_000) ws.send(JSON.stringify(msg));
    },
  };
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 25_000);
  const rate = setInterval(() => (msgs = 0), 10_000);
  ws.on('pong', () => (alive = true));
  ws.on('message', (data) => {
    alive = true;
    if (++msgs > 30) return ws.close(1008, 'rate limit');
    let m: { op?: unknown; s?: unknown };
    try {
      m = JSON.parse(data.toString());
    } catch {
      return sub.send({ type: 'error', code: 'bad-json' });
    }
    if (m.op === 'ping') return sub.send({ type: 'pong', t: Date.now() });
    const sym = findSymbol(m.s);
    if (!sym) return sub.send({ type: 'error', code: 'unknown-symbol' });
    if (m.op === 'sub') {
      if (sub.symbols.size >= 4 && !sub.symbols.has(sym.id)) return sub.send({ type: 'error', code: 'too-many-subscriptions' });
      hub.subscribe(sub, sym.id);
    } else if (m.op === 'unsub') hub.unsubscribe(sub, sym.id);
  });
  ws.on('close', () => {
    clearInterval(ping);
    clearInterval(rate);
    hub.dropSubscriber(sub);
    const n = (perIp.get(ip) ?? 1) - 1;
    if (n <= 0) perIp.delete(ip);
    else perIp.set(ip, n);
  });
  sub.send({ type: 'hello', symbols: SYMBOLS.map((s) => s.id), attribution: 'Data by Twelve Data' });
});

server.listen(CONFIG.port, () => {
  console.log(`Tracebar on http://localhost:${CONFIG.port} (provider ${CONFIG.apiKey ? 'configured' : 'NOT configured'})`);
});

function shutdown(): void {
  hub.stop();
  for (const c of wss.clients) c.close(1001, 'server restart');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
