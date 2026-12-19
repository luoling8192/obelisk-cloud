import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from './api';
import type { Overview, SessionSummary, SourceInfo } from './api';
import { SessionThread } from './Thread';

const sourceName = (s: SourceInfo) => {
  if (s.kind === 'local') return `本机 · ${s.hostName}`;
  if (s.mine) return s.space.kind === 'personal' ? `我的 ${s.hostName}` : `我的 ${s.hostName}（团队 ${s.space.name} 副本）`;
  return `${s.userName} @ ${s.hostName}`;
};

const sourceHint = (s: SourceInfo) => {
  if (s.kind === 'local') return '这台机器自己的历史，AI 总是可见';
  if (s.mine) return s.space.kind === 'personal' ? '你的另一台机器' : '你共享到团队里的副本，个人空间里已有一份';
  return `同事 · 团队 ${s.space.name}`;
};

const ago = (iso: string | null) => {
  if (!iso) return '';
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)} 天前`;
  return new Date(iso).toLocaleDateString('zh-CN');
};

const shortPath = (path: string | null) => path ? path.replace(/^\/(Users|home)\/[^/]+/, '~').replace(/^\/root/, '~') : '';

function Toggle({ on, disabled, onChange }: { on: boolean; disabled?: boolean; onChange: (next: boolean) => void }) {
  return (
    <button
      type="button" role="switch" aria-checked={on} disabled={disabled}
      onClick={(event) => { event.stopPropagation(); onChange(!on); }}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? 'bg-emerald-600' : 'bg-stone-300'} ${disabled ? 'opacity-50' : ''}`}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
    </button>
  );
}

export function App() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [o, s] = await Promise.all([api.overview(), api.sessions()]);
      setOverview(o);
      setSessions(s);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  // While Obelisk rebuilds its index, poll so the banner clears on its own.
  useEffect(() => {
    if (!overview?.rebuild.running) return;
    const timer = setInterval(() => { api.overview().then(setOverview, () => {}); }, 3000);
    return () => clearInterval(timer);
  }, [overview?.rebuild.running]);

  const sourcesById = useMemo(() => new Map(overview?.sources.map((s) => [s.id, s]) ?? []), [overview]);
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of sessions ?? []) map.set(s.sourceId, (map.get(s.sourceId) ?? 0) + 1);
    return map;
  }, [sessions]);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (sessions ?? []).filter((s) => {
      if (filter !== 'all' && s.sourceId !== filter) return false;
      const hay = `${s.title ?? ''} ${s.cwd ?? ''} ${s.provider}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [sessions, filter, query]);

  const current = sessions?.find((s) => s.key === selected) ?? null;
  const currentSource = current ? sourcesById.get(current.sourceId) : undefined;

  const setAi = async (source: SourceInfo, visible: boolean) => {
    setBusy(true);
    try {
      const result = await api.setAi(source.id, visible);
      setOverview(result.overview);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const sync = async () => {
    setBusy(true);
    try {
      await api.sync();
      await reload();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-4 border-b border-stone-200 bg-white px-5 py-2.5">
        <div className="font-semibold tracking-tight">Obelisk Cloud</div>
        {overview && (
          <div className="text-xs text-stone-500">
            {overview.user ?? '未登录'} @ {overview.host}
            <span className="mx-2">·</span>
            {overview.hook ? '已接入 obelisk 自动同步' : '未安装自动同步钩子（obc hook install）'}
            <span className="mx-2">·</span>
            上次同步 {overview.lastSync ? ago(overview.lastSync) : '从未'}
          </div>
        )}
        <button
          type="button" onClick={() => void sync()} disabled={busy}
          className="ml-auto rounded-md border border-stone-300 bg-white px-3 py-1 text-xs hover:bg-stone-100 disabled:opacity-50"
        >
          {busy ? '处理中…' : '立即同步'}
        </button>
      </header>

      {overview?.rebuild.running && (
        <div className="border-b border-amber-200 bg-amber-50 px-5 py-1.5 text-xs text-amber-800">
          Obelisk 正在后台重建索引，隐藏的来源会在完成后从 AI 的搜索结果里消失。
        </div>
      )}
      {error && (
        <div className="border-b border-red-200 bg-red-50 px-5 py-1.5 text-xs text-red-700">
          {error} <button type="button" className="ml-2 underline" onClick={() => setError(null)}>关闭</button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[360px] shrink-0 flex-col border-r border-stone-200 bg-white">
          <section className="border-b border-stone-200 p-3">
            <div className="mb-2 flex items-baseline justify-between px-1">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-stone-500">来源</h2>
              <span className="text-[11px] text-stone-400">开关 = AI 能否通过 obelisk 读到</span>
            </div>
            <button
              type="button" onClick={() => setFilter('all')}
              className={`mb-1 flex w-full items-center rounded-md px-2 py-1.5 text-left text-sm ${filter === 'all' ? 'bg-stone-100 font-medium' : 'hover:bg-stone-50'}`}
            >
              全部 <span className="ml-auto text-xs text-stone-400">{sessions?.length ?? '…'}</span>
            </button>
            {overview?.sources.map((source) => (
              <div
                key={source.id} role="button" tabIndex={0}
                onClick={() => setFilter(source.id)} onKeyDown={(e) => { if (e.key === 'Enter') setFilter(source.id); }}
                className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 ${filter === source.id ? 'bg-stone-100' : 'hover:bg-stone-50'}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{sourceName(source)}</div>
                  <div className="truncate text-[11px] text-stone-400">{sourceHint(source)} · {counts.get(source.id) ?? 0} 个会话</div>
                </div>
                <Toggle on={source.ai} disabled={busy || source.kind === 'local'} onChange={(next) => void setAi(source, next)} />
              </div>
            ))}
          </section>

          <div className="p-3 pb-2">
            <input
              value={query} onChange={(e) => setQuery(e.target.value)} placeholder="按标题或项目路径筛选"
              className="w-full rounded-md border border-stone-300 px-2.5 py-1.5 text-sm outline-none focus:border-stone-500"
            />
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {sessions === null && <li className="p-3 text-sm text-stone-400">正在读取会话…</li>}
            {shown.slice(0, 500).map((s) => {
              const source = sourcesById.get(s.sourceId);
              return (
                <li key={s.key}>
                  <button
                    type="button" onClick={() => setSelected(s.key)}
                    className={`w-full rounded-md px-2 py-2 text-left ${selected === s.key ? 'bg-stone-800 text-white' : 'hover:bg-stone-100'}`}
                  >
                    <div className="line-clamp-2 text-sm">{s.title ?? <span className="text-stone-400">无标题</span>}</div>
                    <div className={`mt-1 flex items-center gap-1.5 text-[11px] ${selected === s.key ? 'text-stone-300' : 'text-stone-400'}`}>
                      <span className="rounded border border-current px-1">{s.provider === 'claude' ? 'Claude' : 'Codex'}</span>
                      {source && source.kind !== 'local' && <span className="truncate">{sourceName(source)}</span>}
                      {source && !source.ai && <span className="rounded bg-amber-100 px-1 text-amber-800">AI 不可见</span>}
                      <span className="ml-auto shrink-0">{ago(s.updatedAt)}</span>
                    </div>
                    <div className={`truncate font-mono text-[11px] ${selected === s.key ? 'text-stone-400' : 'text-stone-400'}`}>{shortPath(s.cwd)}</div>
                  </button>
                </li>
              );
            })}
            {shown.length > 500 && <li className="p-2 text-center text-xs text-stone-400">只显示最近 500 个，用上面的筛选缩小范围</li>}
            {sessions !== null && shown.length === 0 && <li className="p-3 text-sm text-stone-400">没有匹配的会话</li>}
          </ul>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col">
          {current ? (
            <>
              <div className="border-b border-stone-200 bg-white px-6 py-3">
                <div className="truncate font-medium">{current.title ?? <span className="text-stone-400">无标题</span>}</div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-stone-500">
                  <span>{currentSource ? sourceName(currentSource) : current.sourceId}</span>
                  <span>{current.provider === 'claude' ? 'Claude Code' : 'Codex'}</span>
                  <span className="font-mono">{current.cwd ?? '项目未知'}</span>
                  {current.startedAt && <span>开始于 {new Date(current.startedAt).toLocaleString('zh-CN')}</span>}
                  {currentSource && (currentSource.ai
                    ? <span className="rounded bg-emerald-50 px-1.5 text-emerald-700">AI 可见</span>
                    : <span className="rounded bg-amber-100 px-1.5 text-amber-800">AI 不可见</span>)}
                </div>
              </div>
              <div className="min-h-0 flex-1">
                <SessionThread key={current.key} sessionKey={current.key} />
              </div>
            </>
          ) : (
            <div className="m-auto max-w-sm text-center text-sm text-stone-400">
              从左边选一个会话查看。<br />来源右侧的开关决定 AI 通过 obelisk 搜索时能不能读到那台机器或那位同事的对话。
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
