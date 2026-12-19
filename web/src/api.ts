export interface SourceInfo {
  id: string;
  kind: 'local' | 'mirror';
  space: { kind: 'personal' | 'team'; name: string };
  userName: string;
  hostName: string;
  mine: boolean;
  ai: boolean;
  label: string;
}

export interface Overview {
  user: string | null;
  host: string;
  server: string | null;
  hook: boolean;
  lastSync: string | null;
  syncing: boolean;
  rebuild: { running: boolean; startedAt: string | null };
  sources: SourceInfo[];
}

export interface SessionSummary {
  key: string;
  sourceId: string;
  provider: 'claude' | 'codex';
  path: string;
  title: string | null;
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string;
  size: number;
}

export type Part =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; id: string; name: string; input: string; output?: string; isError?: boolean };

export interface Message { id: string; role: 'user' | 'assistant'; parts: Part[]; at?: string }

export interface SessionPage { summary: SessionSummary; total: number; start: number; messages: Message[] }

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', 'x-obc': '1', ...init?.headers } });
  const body = await res.json() as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export const api = {
  overview: () => call<Overview>('/api/overview'),
  sessions: () => call<{ sessions: SessionSummary[] }>('/api/sessions').then((r) => r.sessions),
  session: (key: string, before?: number) =>
    call<SessionPage>(`/api/session?key=${encodeURIComponent(key)}${before === undefined ? '' : `&before=${before}`}`),
  setAi: (source: string, visible: boolean) =>
    call<{ rebuilding: boolean; overview: Overview }>('/api/ai', { method: 'POST', body: JSON.stringify({ source, visible }) }),
  sync: () => call<{ overview: Overview }>('/api/sync', { method: 'POST', body: '{}' }),
};
