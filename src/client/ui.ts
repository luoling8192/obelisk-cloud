import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterSync, rebuildStatus, setAiVisible } from './aiview.ts';
import type { Context } from './context.ts';
import { loadConfig, loadState } from './context.ts';
import { shimInstalled } from './shim.ts';
import { describeSource, listSources } from './sources.ts';
import { runSync } from './sync.ts';
import type { SessionSummary } from './transcripts.ts';
import { listSessions, readSession } from './transcripts.ts';

/**
 * The panel: a web page served from this machine, because only a machine that
 * holds the keys can read the history. It listens on loopback by default and
 * asks for the token printed at start, once per browser.
 */

const PAGE_SIZE = 400;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

/** Built page files: next to the compiled client in a package, under dist/ when run from source. */
export function webRoot(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, '..', 'web'), join(here, '..', '..', 'dist', 'web')]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

export interface PanelOptions { host: string; port: number; token?: string; webDir?: string | null }

export function startPanel(ctx: Context, options: PanelOptions): Promise<{ url: string; close: () => Promise<void> }> {
  const token = options.token ?? randomBytes(18).toString('base64url');
  const cookieName = `obc_panel_${options.port}`;
  const web = options.webDir === undefined ? webRoot() : options.webDir;
  const cache = new Map<string, { size: number; mtimeMs: number; summary: SessionSummary | null }>();
  let syncing: Promise<unknown> | null = null;
  const loopback = options.host === '127.0.0.1' || options.host === 'localhost' || options.host === '::1';

  const authorized = (req: IncomingMessage) => {
    const cookie = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${cookieName}=`));
    const given = Buffer.from(cookie?.slice(cookieName.length + 1) ?? '');
    const want = Buffer.from(token);
    return given.length === want.length && timingSafeEqual(given, want);
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 64 * 1024) throw new Error('request too large'); }
    const parsed = JSON.parse(raw || '{}') as unknown;
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  };

  const overview = () => {
    const config = loadConfig(ctx);
    const state = loadState(ctx);
    const sources = listSources(ctx, config, state);
    return {
      user: config.user?.name ?? null,
      host: config.hostName,
      server: config.server ?? null,
      hook: shimInstalled(config),
      lastSync: state.lastQuickSyncMs ? new Date(state.lastQuickSyncMs).toISOString() : null,
      syncing: syncing !== null,
      rebuild: rebuildStatus(ctx),
      sources: sources.map((s) => ({
        id: s.id, kind: s.kind, space: s.space, userName: s.userName, hostName: s.hostName, mine: s.mine, ai: s.ai,
        label: describeSource(s),
      })),
    };
  };

  const api = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (req.method === 'POST' && req.headers['x-obc'] !== '1') return send(res, 403, { error: 'missing X-OBC header' });
    const config = loadConfig(ctx);
    const sources = () => listSources(ctx, config, loadState(ctx));
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /api/overview':
        return send(res, 200, overview());
      case 'GET /api/sessions': {
        const wanted = url.searchParams.get('source');
        const chosen = sources().filter((s) => !wanted || s.id === wanted);
        return send(res, 200, { sessions: await listSessions(chosen, cache) });
      }
      case 'GET /api/session': {
        // Only a file the listing found can be opened: the key is looked up, never joined into a path.
        const key = url.searchParams.get('key') ?? '';
        const [sourceId, provider, path] = key.split('|');
        const source = sources().find((s) => s.id === sourceId);
        const root = source && (provider === 'claude' || provider === 'codex') ? source.roots[provider] : undefined;
        if (!root || !path || !cache.get(key)?.summary) return send(res, 404, { error: 'unknown session; reload the list' });
        const file = normalize(join(root, path));
        if (!file.startsWith(root + sep)) return send(res, 404, { error: 'unknown session' });
        const messages = await readSession(provider as 'claude' | 'codex', file);
        // Pages run backwards from the end: `before` is the index of the first message already shown.
        const before = Math.min(Number(url.searchParams.get('before') ?? messages.length) || messages.length, messages.length);
        const start = Math.max(0, before - PAGE_SIZE);
        return send(res, 200, { summary: cache.get(key)!.summary, total: messages.length, start, messages: messages.slice(start, before) });
      }
      case 'POST /api/ai': {
        const body = await readBody(req);
        if (typeof body['source'] !== 'string' || typeof body['visible'] !== 'boolean') return send(res, 400, { error: 'source and visible are required' });
        const result = setAiVisible(ctx, body['source'], body['visible']);
        return send(res, 200, { rebuilding: result.rebuilding, overview: overview() });
      }
      case 'POST /api/sync': {
        syncing ??= runSync(ctx).then((done) => { afterSync(ctx, done.hiddenRoots); return done; }).finally(() => { syncing = null; });
        const result = await syncing;
        return send(res, 200, { result, overview: overview() });
      }
      default:
        return send(res, 404, { error: 'not found' });
    }
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://panel');
      // A page on another site can point a name at 127.0.0.1; it cannot make the browser send this Host.
      const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      if (loopback && !['127.0.0.1', 'localhost', '::1'].includes(host)) { res.writeHead(421).end('wrong host'); return; }
      if (url.searchParams.get('token') !== null) {
        const ok = url.searchParams.get('token') === token;
        res.writeHead(ok ? 303 : 403, ok ? {
          location: '/', 'set-cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
        } : { 'content-type': 'text/plain; charset=utf-8' });
        res.end(ok ? '' : 'wrong token');
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        if (!authorized(req)) return send(res, 401, { error: 'open the link that `obc ui` printed' });
        return api(req, res, url);
      }
      if (!web) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('the panel was not built; run `npm run build`'); return; }
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = normalize(join(web, rel));
      const target = file.startsWith(web + sep) && existsSync(file) && statSync(file).isFile() ? file : join(web, 'index.html');
      if (target.endsWith('index.html') && !authorized(req)) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }).end('Open the link that `obc ui` printed; it carries the access token.');
        return;
      }
      res.writeHead(200, { 'content-type': TYPES[extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(readFileSync(target));
    })().catch((error: unknown) => {
      if (!res.headersSent) send(res, 500, { error: error instanceof Error ? error.message : String(error) });
      else res.end();
    });
  });

  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(options.port, options.host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : options.port;
      const shown = options.host.includes(':') ? `[${options.host}]` : options.host;
      done({
        url: `http://${shown}:${port}/?token=${token}`,
        close: () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
      });
    });
  });
}
