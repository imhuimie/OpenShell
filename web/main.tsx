import { isTauri } from '@tauri-apps/api/core';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthMethods, CredentialFields, credentialLoader, type AuthMethod } from './credentials';
import { AddressFields, HostLibrary, addressFrom, addressLabel, errorMessage, type HostProfile } from './hosts';
import type { SshWorkspace, Connection, Status } from './session';
import './styles.css';

const desktop = isTauri();
const mac = /Mac/.test(navigator.platform);
const MAX_TABS = 16;
const MonitorPanel = lazy(async () => ({ default: (await import('./MonitorPanel')).MonitorPanel }));
let terminalModule: Promise<typeof import('./session')> | undefined;

function loadTerminal() {
  return terminalModule ??= import('./session').catch((error: unknown) => {
    terminalModule = undefined;
    throw error;
  });
}
const labels: Record<Status['type'], string> = {
  idle: '未连接', preparing: '正在准备', connecting: '正在连接', ready: '已连接',
  closing: '正在关闭', closeFailed: '关闭失败', cancelled: '已取消', disconnected: '已断开',
  closed: '会话已结束', error: '连接出错', unknownHost: '等待核对指纹', hostKeyChanged: '主机密钥已变更',
};

type Tab = { id: string; title: string; host?: HostProfile; status: Status['type']; draft?: boolean; returnTo?: string | null };

function tone(status: Status['type']) {
  if (status === 'ready') return 'good';
  if (status === 'error' || status === 'closeFailed' || status === 'hostKeyChanged') return 'bad';
  if (['preparing', 'connecting', 'closing', 'unknownHost'].includes(status)) return 'wait';
  return 'neutral';
}

function Mark() {
  return <svg aria-hidden="true" viewBox="0 0 28 28" width="20" height="20" fill="none">
    <path d="M6 8.5 11.5 14 6 19.5M14.5 19.5H22" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function App() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string[]>([]);
  const panes = useRef(new Map<string, Pick<SshWorkspace, 'close'>>());
  const draft = tabs.find((tab) => tab.draft);
  const showLibrary = selected === null || tabs.some((tab) => tab.id === selected && tab.draft);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const [editingHost, setEditingHost] = useState(false);
  const visibleTabs = tabs.filter((tab) => !tab.draft);
  const workspaceTabs = ['hosts', ...visibleTabs.map((tab) => tab.id)];

  function openTab(host?: HostProfile) {
    if (!desktop || editingHost) return;
    if (draft) { setSelected(draft.id); return; }
    if (tabs.length >= MAX_TABS) return;
    const id = crypto.randomUUID();
    setTabs((current) => [...current, { id, title: host?.name ?? '临时连接', status: 'idle', host, draft: true, returnTo: selected }]);
    setSelected(id);
  }

  async function removeTab(id: string) {
    if (removing.includes(id)) return;
    setRemoving((current) => [...current, id]);
    const ok = await (panes.current.get(id)?.close() ?? true);
    setRemoving((current) => current.filter((closing) => closing !== id));
    if (!ok) {
      setSelected(id);
      return;
    }
    const tab = tabs.find((item) => item.id === id);
    const remaining = tabs.filter((item) => item.id !== id);
    const fallback = tab?.draft ? remaining.find((item) => item.id === tab.returnTo)?.id : remaining.find((item) => !item.draft)?.id;
    setTabs((current) => current.filter((item) => item.id !== id));
    setSelected((current) => current === id ? fallback ?? null : current);
    if (selected === id && !fallback) window.requestAnimationFrame(() => tabButtons.current.get('hosts')?.focus());
  }

  const updateTab = useCallback((id: string, status: Status) => {
    setTabs((current) => current.map((tab) => {
      if (tab.id !== id) return tab;
      const title = tab.host?.name ?? ('address' in status ? addressLabel(status.address) : tab.title);
      const draft = tab.draft && status.type !== 'ready';
      return tab.status === status.type && tab.title === title && tab.draft === draft ? tab : { ...tab, status: status.type, title, draft };
    }));
  }, []);

  function tabNavigation(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index - 1 + workspaceTabs.length) % workspaceTabs.length; break;
      case 'ArrowRight': next = (index + 1) % workspaceTabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = workspaceTabs.length - 1; break;
      case 'Delete':
        if (index > 0) { event.preventDefault(); void removeTab(workspaceTabs[index]!); }
        return;
      default: return;
    }
    event.preventDefault();
    const id = workspaceTabs[next]!;
    setSelected(id === 'hosts' ? draft?.id ?? null : id);
    tabButtons.current.get(id)?.focus();
  }

  return <div className="application">
    <header className="masthead">
      <div className="masthead-start">
        <div className="brand"><span className="brand-mark"><Mark /></span><span>OpenShell</span></div>

      </div>
      <span className="brand-caption"><span className="status-dot" /> SSH 工作区</span>
    </header>
    <main className="workspace">
      <section className="session-area" aria-label="会话工作区">
        <div className="session-chrome">
          <div className="tab-strip" role="tablist" aria-label="SSH 工作区">
            <div className={`session-tab ${showLibrary ? 'selected' : ''}`}>
              <button type="button" role="tab" id="tab-hosts" aria-controls="panel-hosts" aria-selected={showLibrary} tabIndex={showLibrary ? 0 : -1}
                ref={(node) => { if (node) tabButtons.current.set('hosts', node); else tabButtons.current.delete('hosts'); }}
                onClick={() => setSelected(draft?.id ?? null)} onKeyDown={(event) => tabNavigation(event, 0)}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h1m-1 10h1"/></svg>
                主机
              </button>
            </div>
            {visibleTabs.map((tab, index) => <div className={`session-tab ${selected === tab.id ? 'selected' : ''}`} key={tab.id}>
              <button type="button" role="tab" id={`tab-${tab.id}`} aria-controls={`panel-${tab.id}`} aria-selected={selected === tab.id}
                aria-label={`${tab.title}，${labels[tab.status]}`} tabIndex={selected === tab.id ? 0 : -1} ref={(node) => {
                  if (node) tabButtons.current.set(tab.id, node);
                  else tabButtons.current.delete(tab.id);
                }} onClick={() => setSelected(tab.id)} onKeyDown={(event) => tabNavigation(event, index + 1)}>
                <span className={`tab-dot ${tone(tab.status)}`} aria-hidden="true" /><span className="tab-title">{tab.title}</span>
              </button>
              {desktop && <button className="tab-close" type="button" disabled={removing.includes(tab.id)} aria-label={`关闭 ${tab.title} 标签`} onClick={() => { void removeTab(tab.id); }}>×</button>}
            </div>)}
          </div>
          <button className="chrome-button new-session" type="button" disabled={!desktop || editingHost || tabs.length >= MAX_TABS} onClick={() => openTab()} aria-label="新建临时连接" title="新建临时连接">＋</button>
        </div>
        <div className="library-workspace" role="tabpanel" id="panel-hosts" aria-labelledby="tab-hosts" hidden={!showLibrary}>
          <HostLibrary onEditorChange={setEditingHost} desktop={desktop} openManual={() => openTab()} openHost={(host) => openTab(host)} connecting={!!draft}
            openHostIds={new Set(tabs.flatMap((tab) => tab.host ? [tab.host.id] : []))} atCapacity={tabs.length >= MAX_TABS} />
        </div>
        {tabs.map((tab) => <SessionPane key={tab.id} tab={tab} active={selected === tab.id} panes={panes.current} updateTab={updateTab}
          dismissDraft={() => { void removeTab(tab.id); }} />)}
      </section>
    </main>
  </div>;
}

function SessionPane({ tab, active, panes, updateTab, dismissDraft }: {
  tab: Tab; active: boolean; panes: Map<string, Pick<SshWorkspace, 'close'>>; updateTab: (id: string, status: Status) => void; dismissDraft: () => void;
}) {
  const { id, host } = tab;
  const [status, setStatus] = useState<Status>({ type: 'idle' });
  const [overflow, setOverflow] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const [method, setMethod] = useState<AuthMethod>(host?.authMethod ?? 'password');
  const useStored = host?.hasStoredCredential ?? false;
  const [secretVersion, setSecretVersion] = useState(0);
  const [monitorSession, setMonitorSession] = useState<string | null>(null);
  const [monitorExpanded, setMonitorExpanded] = useState(false);
  const [validation, setValidation] = useState('');
  const [reconnect, setReconnect] = useState(false);
  const terminalHost = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const workspace = useRef<SshWorkspace | null>(null);
  const fingerprintHeading = useRef<HTMLHeadingElement>(null);
  const connection = useRef<Connection | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const setSessionStatus = useCallback((next: Status) => {
    if (next.type === 'ready') { setHasHistory(true); setReconnect(false); }
    if (next.type === 'preparing') {
      setHasHistory(false);
      setMonitorSession(null);
      setMonitorExpanded(false);
    }
    if (next.type !== 'preparing' && next.type !== 'connecting' && next.type !== 'unknownHost') connection.current = null;
    if (next.type === 'ready' || next.type === 'hostKeyChanged' || next.type === 'cancelled') setSecretVersion((value) => value + 1);
    setStatus(next);
    updateTab(id, next);
  }, [id, updateTab]);

  const closeSession = useCallback(async () => {
    if (workspace.current) return workspace.current.close();
    if (connection.current) setSessionStatus({ type: 'cancelled', address: connection.current.address });
    return true;
  }, [setSessionStatus]);

  useEffect(() => {
    panes.set(id, { close: closeSession });
    return () => {
      panes.delete(id);
      connection.current = null;
      workspace.current?.dispose();
      workspace.current = null;
    };
  }, [closeSession, id, panes]);

  async function startConnection(next: Connection, fingerprint: string | null = null) {
    connection.current = next;
    if (!workspace.current) {
      setSessionStatus({ type: 'preparing', address: next.address });
      try {
        const { SshWorkspace } = await loadTerminal();
        if (connection.current !== next || !terminalHost.current) return;
        const controller = new SshWorkspace(terminalHost.current, setSessionStatus, setOverflow, mac);
        controller.setActive(activeRef.current);
        workspace.current = controller;
      } catch {
        if (connection.current === next) setSessionStatus({ type: 'error', address: next.address, message: '终端组件未能加载，请重试。' });
        return;
      }
    }
    await workspace.current.connect(next, fingerprint);
  }

  useEffect(() => { workspace.current?.setActive(active); }, [active]);

  const checkingFingerprint = status.type === 'unknownHost';
  useEffect(() => { if (active && checkingFingerprint) fingerprintHeading.current?.focus(); }, [active, checkingFingerprint]);

  const busy = status.type === 'preparing' || status.type === 'connecting' || status.type === 'ready'
    || status.type === 'closing' || status.type === 'closeFailed';
  const cancelLabel = status.type === 'ready' ? '断开连接' : status.type === 'closeFailed' ? '重试关闭' : '取消连接';
  const showConnection = tab.draft || status.type === 'unknownHost';
  const activeAddress = 'address' in status ? status.address : host;
  const previousAddress = activeAddress && !host ? activeAddress : undefined;

  function dismissConnection() {
    if (tab.draft) dismissDraft();
    else {
      if (checkingFingerprint) setSessionStatus({ type: 'cancelled', address: status.address });
      else if (busy) void closeSession();
      setReconnect(false);
    }
  }

  const drawerVisible = active && (showConnection || (reconnect && status.type !== 'ready'));
  useEffect(() => {
    if (!drawerVisible || checkingFingerprint || busy) return;
    formRef.current?.querySelector<HTMLElement>('input[name=host], input[name=password], input[name=privateKey], button[type=submit]')?.focus();
  }, [drawerVisible, checkingFingerprint, busy]);
  useEffect(() => {
    if (active && status.type === 'ready') workspace.current?.focus();
  }, [active, status.type]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!desktop || connection.current || busy || checkingFingerprint) return;
    try {
      const fields = new FormData(event.currentTarget);
      const next: Connection = host
        ? { type: 'saved', hostId: host.id, address: host, authMethod: host.authMethod, loadAuth: useStored ? async () => null : credentialLoader(fields, method) }
        : { type: 'manual', address: addressFrom(fields), loadAuth: credentialLoader(fields, method) };
      setValidation('');
      void startConnection(next);
    } catch (error) {
      setValidation(errorMessage(error, '请检查连接和认证信息。'));
    }
  }

  return <section className={`session-pane${tab.draft ? ' session-draft' : ''}`} role={tab.draft ? undefined : 'tabpanel'} aria-labelledby={tab.draft ? undefined : `tab-${id}`} id={`panel-${id}`} hidden={!active}>
    <div className={`session-grid ${monitorSession ? 'monitor-open' : ''} ${monitorSession && monitorExpanded ? 'monitor-expanded' : ''}`}>
      <aside className="connection side-drawer" aria-labelledby={`connection-title-${id}`} hidden={!drawerVisible} onKeyDown={(event) => {
        if (event.key === 'Escape' && status.type !== 'closing') { event.stopPropagation(); dismissConnection(); }
      }}>
        <div className="drawer-header">
          <div className="connection-heading">
            <p className="eyebrow">{host ? '已保存的主机' : '临时连接'}</p>
            <h2 id={`connection-title-${id}`}>{host?.name ?? '新建 SSH 连接'}</h2>
            <p>{host ? `${host.username}@${addressLabel(host)}` : '只连接，不保存为主机档案。'}</p>
          </div>
          <button className="drawer-close" type="button" aria-label="关闭连接面板" disabled={status.type === 'closing'} onClick={dismissConnection}>×</button>
        </div>
        <div className="drawer-body">
        <form ref={formRef} onSubmit={submit} hidden={checkingFingerprint} onChange={() => setValidation('')}>
          <fieldset className="form-fields" disabled={!desktop || busy || checkingFingerprint}>
            {!host && <><AddressFields initial={previousAddress} /><AuthMethods value={method} change={setMethod} /></>}
            {host && <p className="auth-description">认证方式：{method === 'password' ? '密码' : '私钥'}</p>}
            {useStored && <p className="auth-description">将使用系统凭据库中的凭据。要替换或移除凭据，请关闭此标签后编辑主机。</p>}
            {!useStored && <CredentialFields key={`${method}-${secretVersion}`} method={method} />}
          </fieldset>
          {validation && <p className="field-error" role="alert">{validation}</p>}
          {!busy && <div className="drawer-form-actions">
            <button className="button secondary" type="button" onClick={dismissConnection}>取消</button>
            <button className="button primary" type="submit" disabled={!desktop}>{status.type === 'idle' ? '连接' : '重试连接'} <span aria-hidden="true">↗</span></button>
          </div>}
        </form>
        {status.type === 'unknownHost' && <section className="notice warning" aria-labelledby={`fingerprint-title-${id}`}>
          <h2 ref={fingerprintHeading} id={`fingerprint-title-${id}`} tabIndex={-1}>确认主机指纹</h2>
          <p>首次连接 <b>{addressLabel(status.address)}</b>。请通过独立可信的渠道向管理员核对完整指纹，不一致就不要连接。</p>
          <code className="fingerprint">{status.fingerprint}</code>
          <div className="notice-actions">
            <button className="button primary" type="button" onClick={() => {
              if (connection.current) void startConnection(connection.current, status.fingerprint);
            }}>信任并重新连接</button>
            <button className="button secondary" type="button" onClick={() => {
              setValidation(''); setSessionStatus({ type: 'cancelled', address: status.address });
              window.requestAnimationFrame(() => formRef.current?.querySelector<HTMLInputElement>('input:not([disabled])')?.focus());
            }}>取消</button>
          </div>
        </section>}
        {status.type === 'hostKeyChanged' && <section className="notice danger" role="alert">
          <h2>连接已阻止</h2>
          <p>已信任的主机密钥与本次连接不符。请先向管理员核实地址和密钥变更；本应用不会覆盖原记录。</p>
          <dl><dt>已信任指纹</dt><dd><code className="fingerprint">{status.expected}</code></dd>
            <dt>本次收到的指纹</dt><dd><code className="fingerprint">{status.actual}</code></dd></dl>
        </section>}
        {(status.type === 'error' || status.type === 'closeFailed') && <p className="notice danger" role="alert">{status.message}</p>}
        {status.type === 'closed' && <p className="notice" role="status">远程会话已结束{status.code === null ? '。' : `，退出码 ${status.code}。`}</p>}
        {busy && <button className="button secondary action" type="button" disabled={status.type === 'closing'} onClick={() => { void closeSession(); }}>
          {status.type === 'closing' ? '正在关闭…' : cancelLabel}
        </button>}
        {!desktop && <p className="hint browser-note">浏览器无法连接 SSH。请打开 OpenShell 桌面应用。</p>}
        {busy && !checkingFingerprint && <p className="hint" role="status">{labels[status.type]}…</p>}
        {!useStored && <p className="local-note">此处输入的凭据仅用于本次连接。</p>}
        </div>
      </aside>
      <section className="terminal-panel" aria-labelledby={`terminal-title-${id}`} aria-hidden={tab.draft ? true : undefined}>
        <div className="terminal-toolbar">
          <div className="terminal-title"><Mark /><h2 id={`terminal-title-${id}`}>终端</h2>
            {activeAddress && <span className="target" title={`${activeAddress.username}@${addressLabel(activeAddress)}`}>
              {activeAddress.username}@{addressLabel(activeAddress)}
            </span>}
          </div>
          <div className="terminal-actions">
            {status.type === 'ready' && !monitorSession && <button className="terminal-button" type="button" onClick={() => setMonitorSession(status.id)}>主机监控</button>}
            {!busy && !tab.draft && <button className="terminal-button" type="button" onClick={() => setReconnect(true)}>重新连接</button>}
            {busy && !drawerVisible && <button className="terminal-button" type="button" disabled={status.type === 'closing'} onClick={() => { void closeSession(); }}>
              {status.type === 'closing' ? '正在关闭…' : cancelLabel}
            </button>}
            <span className={`status ${tone(status.type)}`} role="status"><span className="status-dot" />{desktop ? labels[status.type] : '浏览器预览'}</span>
          </div>
        </div>
        <div className="terminal-body">
          <div className="terminal-mount" ref={terminalHost} />
          {status.type === 'closed' && <p className="terminal-ended" role="status">远程会话已结束{status.code === null ? '。' : `，退出码 ${status.code}。`}</p>}
          {!hasHistory && ['preparing', 'connecting', 'closing'].includes(status.type) && <div className="terminal-empty" aria-hidden="true">
            <span className="waiting-ring" /><h3>{labels[status.type]}…</h3>
            <p>{status.type === 'connecting' ? '正在核对主机身份并等待远程终端。' : status.type === 'closing' ? '正在关闭本次连接。' : '正在准备本次连接所需的认证信息。'}</p>
          </div>}
          {overflow && <div className="input-notice" role="alert">
            <span>输入过大或缓冲已满，本次输入未发送。请等待后分段重试。</span>
            <button type="button" onClick={() => workspace.current?.dismissOverflow()}>知道了</button>
          </div>}
        </div>
        <footer className="terminal-footer">
          <span>交互式 SSH</span><span>{mac ? '⌘C 复制　⌘V 粘贴　Ctrl+C 中断' : 'Ctrl+C 复制选区／中断　Ctrl+V 粘贴'}</span>
        </footer>
      </section>
      {monitorSession && <section className="session-monitor" aria-labelledby={`monitor-title-${id}`}>
        <div className="session-monitor-bar">
          <h2 id={`monitor-title-${id}`}>主机监控</h2>
          <div className="dock-actions">
            <button className="button secondary small" type="button" aria-pressed={monitorExpanded} onClick={() => setMonitorExpanded((value) => !value)}>{monitorExpanded ? '还原监控' : '最大化监控'}</button>
            <button className="button secondary small" type="button" onClick={() => { setMonitorSession(null); setMonitorExpanded(false); }}>关闭监控</button>
          </div>
        </div>
        {active && <Suspense fallback={<p className="hint" role="status">正在加载主机监控…</p>}>
          <MonitorPanel key={monitorSession} sessionId={monitorSession} connected={status.type === 'ready' && status.id === monitorSession} />
        </Suspense>}
      </section>}
    </div>
  </section>;
}

createRoot(document.getElementById('root')!).render(<App />);
