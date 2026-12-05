import { decodeFrames } from '../protocol/frames.ts';
import type { AuthResponse, MeResponse, PulledChunkHeader, PushResult } from '../protocol/types.ts';

export interface Api {
  me(): Promise<MeResponse>;
  setKeyCheck(keyCheck: string): Promise<unknown>;
  loginCode(wrappedKey: string): Promise<{ code: string; expiresInSeconds: number }>;
  createTeam(team: { id: string; name: string; wrappedKey: string }): Promise<{ id: string; name: string }>;
  invite(spaceId: string, wrappedKey: string): Promise<{ code: string; expiresInSeconds: number }>;
  joinTeam(code: string): Promise<{ id: string; name: string; wrappedKey: string | null }>;
  setMyKey(spaceId: string, wrappedKey: string): Promise<unknown>;
  purge(spaceId: string): Promise<{ streams: number; chunks: number }>;
  push(spaceId: string, frames: Buffer): Promise<PushResult[]>;
  pull(spaceId: string, after: number, signal?: AbortSignal): Promise<{
    chunks: { header: PulledChunkHeader; body: Buffer }[]; cursor: number; more: boolean;
  }>;
}

async function request(server: string, path: string, init: RequestInit & { token?: string }): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.token) headers.set('authorization', `Bearer ${init.token}`);
  let response: Response;
  try {
    response = await fetch(new URL(path, server), { ...init, headers });
  } catch (error) {
    if ((error as Error).name === 'AbortError' || (error as Error).name === 'TimeoutError') throw error;
    throw new Error(`cannot reach ${server}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const text = await response.text();
    let message = text.slice(0, 200);
    try { message = (JSON.parse(text) as { error?: string }).error ?? message; } catch { /* not JSON */ }
    throw new Error(`${init.method ?? 'GET'} ${path} failed (${response.status}): ${message}`);
  }
  return response;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

export async function register(server: string, body: { name: string; hostName: string; hostId: string; keyCheck: string; secret?: string }): Promise<AuthResponse> {
  return await (await request(server, '/v1/register', json(body))).json() as AuthResponse;
}

export async function login(server: string, body: { code: string; hostName: string; hostId: string }): Promise<AuthResponse> {
  return await (await request(server, '/v1/login', json(body))).json() as AuthResponse;
}

export function createApi(server: string, token: string): Api {
  const call = async <T>(path: string, init: RequestInit = {}) =>
    await (await request(server, path, { ...init, token })).json() as T;
  return {
    me: () => call('/v1/me'),
    setKeyCheck: (keyCheck) => call('/v1/key-check', json({ keyCheck })),
    loginCode: (wrappedKey) => call('/v1/login-codes', json({ wrappedKey })),
    createTeam: (team) => call('/v1/teams', json(team)),
    invite: (spaceId, wrappedKey) => call(`/v1/spaces/${spaceId}/invites`, json({ wrappedKey })),
    joinTeam: (code) => call('/v1/teams/join', json({ code })),
    setMyKey: (spaceId, wrappedKey) => call(`/v1/spaces/${spaceId}/my-key`, { ...json({ wrappedKey }), method: 'PUT' }),
    purge: (spaceId) => call(`/v1/spaces/${spaceId}/purge`, json({})),
    push: async (spaceId, frames) => (await call<{ results: PushResult[] }>(`/v1/spaces/${spaceId}/push`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(frames),
    })).results,
    pull: async (spaceId, after, signal) => {
      const response = await request(server, `/v1/spaces/${spaceId}/pull?after=${after}`, { token, signal });
      const body = Buffer.from(await response.arrayBuffer());
      return {
        chunks: decodeFrames<PulledChunkHeader>(body),
        cursor: Number(response.headers.get('x-obc-cursor') ?? after),
        more: response.headers.get('x-obc-more') === '1',
      };
    },
  };
}
