import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import './forwarding.css';

type Connection = { id: string; label: string };
type Rule = { localPort: number; remotePort: number; failures: number };

export function Forwarding({ sessions, hosts }: { sessions: Connection[]; hosts: () => void }) {
  const [choice, setChoice] = useState('');
  const current = sessions.find(({ id }) => id === choice) ?? sessions[0];
  return <section className="vault-workspace forwarding" aria-label="端口转发">
    <div className="workspace-toolbar"><Icon name="forward" /><h1 className="section-title">端口转发</h1></div>
    <div className="library-content">
      {current ? <>
        <label className="forward-session">SSH 会话<select value={current.id} onChange={(event) => setChoice(event.target.value)}>
          {sessions.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <SessionRules key={current.id} id={current.id} />
      </> : <div className="workspace-empty">
        <span className="item-icon"><Icon name="forward" size={22} /></span>
        <h2>先连接一个 SSH 终端</h2>
        <p>本地转发使用已连接的会话。关闭或断开终端时，相关监听也会停止。</p>
        <button type="button" className="button primary" onClick={hosts}>前往主机库</button>
      </div>}
    </div>
  </section>;
}

function SessionRules({ id }: { id: string }) {
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const version = useRef(0);
  const list = useRef<HTMLUListElement>(null);

  async function refresh() {
    const request = ++version.current;
    setNotice('');
    try {
      const snapshot = await invoke<Rule[]>('forward_list', { id });
      if (request === version.current) {
        setRules(snapshot);
        setError('');
        return snapshot;
      }
    } catch {
      if (request === version.current) { setError('无法获取监听状态，请检查连接并刷新。'); setRules(null); }
    }
  }
  useEffect(() => { void refresh(); }, [id]);

  async function change(localPort: number, remotePort?: number) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    ++version.current;
    try {
      if (remotePort === undefined) await invoke('forward_stop', { id, localPort });
      else await invoke('forward_start', { id, localPort, remotePort });
      const snapshot = await refresh();
      if (!snapshot) return;
      const rule = snapshot.find((item) => item.localPort === localPort);
      if (rule?.remotePort !== remotePort) {
        setError('监听状态与操作不一致，请刷新后核对。');
        return;
      }
      setNotice(`本机端口 ${localPort} 已${rule ? '开始' : '停止'}监听。`);
      if (rule) requestAnimationFrame(() => list.current?.querySelector(`[data-port="${localPort}"]`)?.scrollIntoView({ block: 'nearest' }));
    } catch (reason) {
      setError(typeof reason === 'string' ? reason : '操作未确认，请刷新监听状态。');
    } finally { setBusy(false); }
  }

  return <>
    <form className="forward-form" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void change(Number(fields.get('local')), Number(fields.get('remote')));
    }}>
      <h2 className="section-title">新建本地转发</h2>
      <fieldset disabled={busy || rules === null || rules.length >= 8}>
        <label>本机端口<input name="local" required type="number" min="1024" max="65535" placeholder="1024–65535" /></label>
        <Icon name="arrowRight" />
        <label>服务器端口<input name="remote" required type="number" min="1" max="65535" placeholder="1–65535" /></label>
        <button className="button primary" type="submit">启动转发</button>
      </fieldset>
      <p className="hint">两端均为 127.0.0.1。此电脑上的其他程序也能访问本地端口，请仅转发你有权使用的服务。断开 SSH 后不会自动恢复。</p>
      {notice && <p className="forward-feedback" role="status">{notice}</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
    <div className="forward-header"><h2 className="section-title">当前会话 · 本地监听 {rules && `${rules.length} / 8`}</h2>
      <button type="button" className="tool-button" disabled={busy} onClick={() => void refresh()}><Icon name="refresh" />刷新状态</button>
    </div>
    {busy && <p role="status">正在更新转发…</p>}
    {rules?.length === 0 && <p className="hint">此会话没有正在监听的端口。</p>}
    {!!rules?.length && <>
      <ul ref={list}>{rules.map(({ localPort, remotePort, failures }) => <li key={localPort} data-port={localPort}>
        <div><strong>本机 127.0.0.1:{localPort} → 服务器 127.0.0.1:{remotePort}</strong>
          <p className={failures ? 'field-error' : 'hint'}>监听中{failures ? ` · ${failures} 次连接失败，请检查服务及服务器转发权限` : ''}</p></div>
        <button type="button" disabled={busy} className="button secondary small" aria-label={`停止转发 ${localPort}`} onClick={() => void change(localPort)}>停止</button>
      </li>)}</ul>
      <p className="hint">监听中仅表示本地端口已打开，远端服务在访问时连接。刷新可查看累计失败次数。</p>
    </>}
  </>;
}
