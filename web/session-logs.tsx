import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { addressLabel, errorMessage } from './hosts';
import { Icon } from './icons';
import { VaultDrawer } from './vault-tools';

type SessionLog = { id: string; host: string; port: number; username: string; startedAt: number; sizeBytes: number; active: boolean };

type Annotation = { starred: boolean; note: string };
const annotationKey = 'openshell.logNotes';

function readNotes(): Map<string, Annotation> {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(annotationKey) ?? '[]');
    if (Array.isArray(entries)) return new Map(entries.filter(item => Array.isArray(item) && typeof item[0] === 'string' && typeof item[1]?.starred === 'boolean' && typeof item[1]?.note === 'string'));
  } catch { return new Map(); }
  return new Map();
}

export function SessionLogs({ desktop }: { desktop: boolean }) {
  const [notes, setNotes] = useState(readNotes);
  const [noteError, setNoteError] = useState(false);
  function storeNotes(next: Map<string, Annotation>) {
    setNotes(next);
    try { localStorage.setItem(annotationKey, JSON.stringify([...next])); setNoteError(false); }
    catch { setNoteError(true); }
  }
  const [logs, setLogs] = useState<SessionLog[]>([]);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<SessionLog | null>(null);
  const [loading, setLoading] = useState(desktop);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const query = search.trim().toLowerCase();
  const visible = logs.filter((log) => `${log.username} ${addressLabel(log)} ${new Date(log.startedAt).toLocaleString()} ${notes.get(log.id)?.note ?? ''}`.toLowerCase().includes(query))
    .sort((a, b) => Number(!!notes.get(b.id)?.starred) - Number(!!notes.get(a.id)?.starred));
  const annotation = selected ? notes.get(selected.id) : undefined;
  function annotate(change: Partial<Annotation>) {
    if (!selected) return;
    const next = new Map(notes);
    const value = { starred: false, note: '', ...annotation, ...change };
    if (value.starred || value.note) next.set(selected.id, value);
    else next.delete(selected.id);
    storeNotes(next);
  }

  async function load() {
    setLoading(true);
    setError('');
    try {
      const records = await invoke<SessionLog[]>('session_logs_list');
      setLogs(records);
      const ids = new Set(records.map(log => log.id));
      const kept = new Map([...notes].filter(([id]) => ids.has(id)));
      if (kept.size !== notes.size) storeNotes(kept);
    }
    catch (reason) { setError(errorMessage(reason, '无法读取会话日志。')); }
    finally { setLoading(false); }
  }
  useEffect(() => { if (desktop) void load(); }, [desktop]);

  function close() {
    const button = opener.current;
    setSelected(null);
    requestAnimationFrame(() => (button?.isConnected ? button : trigger.current)?.focus());
  }

  return <section className="vault-workspace vault-tools" aria-label="会话日志">
    <div className="vault-library">
      <div className="workspace-toolbar">
        <h1 className="section-title">会话日志</h1>
        <label className="vault-search"><Icon name="search" /><input type="search" aria-label="搜索会话日志" placeholder="搜索主机、用户、时间或备注" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <button ref={trigger} className="icon-button" type="button" title="刷新会话日志" aria-label="刷新会话日志" disabled={!desktop || loading} onClick={() => { void load(); }}><Icon name="refresh" /></button>
      </div>
      <div className="library-content">
        {noteError && !selected && <p className="field-error" role="alert">本机日志备注未能同步，已删除的日志可能仍有残留备注。</p>}
        {loading && <p className="hint" role="status">正在读取会话日志…</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        {!loading && !error && !visible.length && <div className="workspace-empty">
          <span className="item-icon"><Icon name="clock" size={22} /></span>
          <h2>{query ? '没有匹配的日志' : '还没有会话日志'}</h2>
          <p>{!desktop ? '请在桌面应用中查看。' : '默认不记录。需要回看时，在连接面板勾选「保存本次会话输出」。'}</p>
        </div>}
        <ul className="item-grid">{!error && visible.map((log) => <li key={log.id}>
          <button className="item-card" type="button" disabled={loading} aria-pressed={selected?.id === log.id} onClick={(event) => { opener.current = event.currentTarget; setSelected(log); }}>
            <span className="item-icon" aria-label={notes.get(log.id)?.starred ? '已加书签' : undefined}><Icon name={notes.get(log.id)?.starred ? 'star' : 'terminal'} size={20} /></span>
            <span className="item-copy"><strong>{log.username}@{addressLabel(log)}</strong><small>{new Date(log.startedAt).toLocaleString()} · {log.active ? '记录中' : `${(log.sizeBytes / 1024).toFixed(1)} KiB`}</small></span>
          </button>
        </li>)}</ul>
      </div>
    </div>
    {selected && <LogDetail key={selected.id} initial={selected} annotation={annotation} annotate={annotate} noteError={noteError} close={close} deleted={() => {
      annotate({ starred: false, note: '' });
      setLogs((current) => current.filter(({ id }) => id !== selected.id));
      opener.current = null;
      close();
    }} />}
  </section>;
}

function LogDetail({ initial, annotation, annotate, noteError, close, deleted }: {
  initial: SessionLog; annotation?: Annotation; annotate: (change: Partial<Annotation>) => void;
  noteError: boolean; close: () => void; deleted: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [active, setActive] = useState(initial.active);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!loading) return;
    let current = true;
    Promise.all([invoke<string>('session_logs_read', { id: initial.id }), invoke<SessionLog[]>('session_logs_list')])
      .then(([output, records]) => {
        if (!current) return;
        setText(output);
        setActive(records.find(({ id }) => id === initial.id)?.active ?? false);
      })
      .catch((reason) => { if (current) setError(errorMessage(reason, '无法读取此会话日志。')); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [initial.id, loading]);

  async function remove() {
    setDeleting(true);
    setError('');
    try { await invoke('session_logs_delete', { id: initial.id }); deleted(); }
    catch (reason) { setError(errorMessage(reason, '无法删除此会话日志。')); setDeleting(false); }
  }

  return <VaultDrawer title="会话日志详情" close={close} locked={confirm || deleting}>
    <div className="drawer-body log-reader">
      <div className="drawer-section">
        <h3>{initial.username}@{addressLabel(initial)}</h3>
        <fieldset className="form-fields" disabled={confirm || deleting}>
          <label><input type="checkbox" checked={!!annotation?.starred} onChange={event => annotate({ starred: event.target.checked })} />日志书签</label>
          <label>日志备注<input value={annotation?.note ?? ''} maxLength={240} autoComplete="off" onChange={event => annotate({ note: event.target.value })} /></label>
          <p className="hint">备注在本机明文保存，请勿填写秘密。</p>
          {noteError && <p className="field-error" role="alert">无法保存书签或备注，仅本次查看有效。</p>}
        </fieldset>
        <p className="hint">{new Date(initial.startedAt).toLocaleString()}{active ? ' · 正在记录，可刷新查看最新内容' : ''}</p>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {loading ? <p className="hint" role="status">正在读取日志…</p> : text !== null && <pre tabIndex={0} aria-label="会话输出">{text || '此日志还没有终端输出。'}</pre>}
      {confirm && <div className="notice danger"><p>永久删除此会话日志？此操作不会影响 SSH 连接。</p>
        <div className="notice-actions">
          <button className="button secondary" type="button" disabled={deleting} onClick={() => { setConfirm(false); setError(''); }}>保留日志</button>
          <button className="button destructive" type="button" disabled={deleting} onClick={() => { void remove(); }}>{deleting ? '正在删除…' : '确认删除日志'}</button>
        </div>
      </div>}
    </div>
    <div className="drawer-footer">
      <button className="button secondary" type="button" disabled={active || confirm || loading} onClick={() => setConfirm(true)}>删除日志</button>
      <button className="button secondary" type="button" disabled={loading || confirm} onClick={() => { setError(''); setLoading(true); }}>刷新日志</button>
    </div>
  </VaultDrawer>;
}
