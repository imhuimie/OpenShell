import { isTauri } from '@tauri-apps/api/core';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AuthMethods, CredentialFields, credentialLoader, type AuthMethod } from './credentials';
import { AddressFields, HostLibrary, addressFrom, addressLabel, errorMessage, type HostProfile, type LibraryView } from './hosts';
import { DismissibleDrawer } from './drawer';
import { Icon } from './icons';
import { SessionLogs } from './session-logs';
import { SftpWorkspace, type SftpWorkspaceHandle } from './sftp';
import { useSnippets, SnippetsView, TerminalSnippets, type Snippet } from './vault-tools';
import type { Address, SshWorkspace, Connection, Status } from './session';
import './styles.css';

const desktop = isTauri();
const mac = /Mac/.test(navigator.platform);
const windows = /Win/.test(navigator.platform);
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

type Tab = { id: string; title: string; host?: HostProfile; initial?: Partial<Address>; status: Status['type']; draft?: boolean; returnTo?: string | null };

function tone(status: Status['type']) {
  if (status === 'ready') return 'good';
  if (status === 'error' || status === 'closeFailed' || status === 'hostKeyChanged') return 'bad';
  if (['preparing', 'connecting', 'closing', 'unknownHost'].includes(status)) return 'wait';
  return 'neutral';
}

function WindowControls() {
  const [windowError, setWindowError] = useState('');
  if (!desktop || !windows) return null;
  function run(action: 'minimize' | 'toggleMaximize' | 'close') {
    setWindowError('');
    const current = getCurrentWindow();
    void current[action]().catch(() => setWindowError('无法执行窗口操作。'));
  }
  return <div className="window-controls" aria-label="窗口控制">
    {windowError && <span className="window-error" role="alert">{windowError}</span>}
    <button type="button" aria-label="最小化窗口" title="最小化" onClick={() => run('minimize')}><Icon name="minus" size={14} /></button>
    <button type="button" aria-label="最大化或还原窗口" title="最大化或还原" onClick={() => run('toggleMaximize')}><Icon name="maximize" size={14} /></button>
    <button className="window-close" type="button" aria-label="关闭窗口" title="关闭" onClick={() => run('close')}><Icon name="close" size={16} /></button>
  </div>;
}

function App() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string[]>([]);
  const panes = useRef(new Map<string, Pick<SshWorkspace, 'close'>>());
  const draft = tabs.find((tab) => tab.draft);
  const showLibrary = selected === null || tabs.some((tab) => tab.id === selected && tab.draft);
  const showSftp = selected === 'sftp';
  const sftp = useRef<SftpWorkspaceHandle>(null);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const [editingHost, setEditingHost] = useState(false);
  const [view, setView] = useState<LibraryView>('hosts');
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [draftMount, setDraftMount] = useState<HTMLDivElement | null>(null);
  const snippetStore = useSnippets();
  const visibleTabs = tabs.filter((tab) => !tab.draft);
  const workspaceTabs = ['hosts', 'sftp', ...visibleTabs.map((tab) => tab.id)];
  const draftTrigger = useRef<HTMLElement | null>(null);

  function navigate(next: LibraryView | 'sftp') {
    if (draft || editingHost) return;
    if (next !== 'sftp') setView(next);
    setSelected(next === 'sftp' ? 'sftp' : null);
  }

  function openFiles(host: HostProfile) {
    if (!desktop || draft || editingHost) return;
    setSelected('sftp');
    sftp.current?.open(host);
    tabButtons.current.get('sftp')?.focus();
  }

  function openTab(host?: HostProfile, initial?: Partial<Address>) {
    if (!desktop || editingHost) return;
    if (draft) { setSelected(draft.id); return; }
    if (tabs.length >= MAX_TABS) return;
    const id = crypto.randomUUID();
    draftTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setView('hosts');
    setTabs((current) => [...current, { id, title: host?.name ?? '临时连接', status: 'idle', host, initial, draft: true, returnTo: selected }]);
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
    const fallback = tab?.draft
      ? tab.returnTo === 'sftp' ? 'sftp' : remaining.find((item) => item.id === tab.returnTo)?.id
      : remaining.find((item) => !item.draft)?.id;
    setTabs((current) => current.filter((item) => item.id !== id));
    setSelected((current) => current === id ? fallback ?? null : current);
    if (selected === id) window.requestAnimationFrame(() => {
      const trigger = tab?.draft ? draftTrigger.current : null;
      if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus();
      else if (!fallback || fallback === 'sftp') tabButtons.current.get(fallback ?? 'hosts')?.focus();
    });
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
        if (index > 1) { event.preventDefault(); void removeTab(workspaceTabs[index]!); }
        return;
      default: return;
    }
    event.preventDefault();
    const id = workspaceTabs[next]!;
    if (id === 'hosts' || id === 'sftp') {
      if (!draft && !editingHost) navigate(id);
      else if (id === 'hosts') setSelected(draft?.id ?? null);
      else return;
    } else setSelected(id);
    tabButtons.current.get(id)?.focus();
  }

  const homeTab = showSftp ? 'sftp' : 'hosts';
  return <main className={`application${showLibrary || showSftp ? '' : ' terminal-mode'}${navCollapsed ? ' nav-collapsed' : ''}`}>
    <header className="session-chrome" aria-label="OpenShell">
      <button className="chrome-button" type="button" aria-pressed={navCollapsed} aria-label="折叠工作区导航" title="折叠工作区导航" disabled={!showLibrary} onClick={() => setNavCollapsed((value) => !value)}><Icon name="menu" /></button>
      <div className="tab-strip" role="tablist" aria-label="标签页">
        {(['hosts', 'sftp'] as const).map((id, index) => <div className={`session-tab home-tab ${(showLibrary || showSftp) && homeTab === id ? 'selected' : ''}`} key={id}>
          <button type="button" role="tab" id={`tab-${id}`} aria-controls={id === 'sftp' ? 'panel-sftp' : 'panel-library'} aria-selected={(showLibrary || showSftp) && homeTab === id} tabIndex={(showLibrary || showSftp) && homeTab === id ? 0 : -1}
            ref={(node) => { if (node) tabButtons.current.set(id, node); else tabButtons.current.delete(id); }} onClick={() => {
              if (id === 'hosts' && draft) setSelected(draft.id);
              else if (id === 'hosts' && editingHost) setSelected(null);
              else navigate(id);
            }} onKeyDown={(event) => tabNavigation(event, index)}>
            <Icon name={id === 'hosts' ? 'vault' : 'folder'} />{id === 'hosts' ? '工作区' : 'SFTP'}
          </button>
        </div>)}
        {visibleTabs.map((tab, index) => <div className={`session-tab remote-tab ${selected === tab.id ? 'selected' : ''}`} data-tone={tone(tab.status)} key={tab.id}>
          <button className="tab-close" type="button" disabled={removing.includes(tab.id)} aria-label={`关闭 ${tab.title} 标签`} onClick={() => { void removeTab(tab.id); }}><Icon name="close" size={15} /></button>
          <button type="button" role="tab" id={`tab-${tab.id}`} aria-controls={`panel-${tab.id}`} aria-selected={selected === tab.id}
            aria-label={`${tab.title}，${labels[tab.status]}`} tabIndex={selected === tab.id ? 0 : -1} ref={(node) => {
              if (node) tabButtons.current.set(tab.id, node);
              else tabButtons.current.delete(tab.id);
            }} onClick={() => setSelected(tab.id)} onKeyDown={(event) => tabNavigation(event, index + 2)}>
            <span className="tab-title">{tab.title}</span><Icon name="terminal" size={16} />
          </button>
        </div>)}
      </div>
      <button className="chrome-button new-session" type="button" disabled={!desktop || editingHost || tabs.length >= MAX_TABS} onClick={() => openTab()} aria-label="新建临时连接" title="新建临时连接"><Icon name="plus" size={18} /></button>
      <div className="titlebar-space" data-tauri-drag-region={windows && desktop ? true : undefined} />
      <WindowControls />
    </header>
    <section className="session-area" aria-label="会话工作区">
      <div className="library-workspace" role="tabpanel" id="panel-library" aria-labelledby="tab-hosts" hidden={!showLibrary}>
        <HostLibrary onEditorChange={setEditingHost} desktop={desktop} view={view} navigate={navigate} snippets={<SnippetsView {...snippetStore} />} logs={<SessionLogs desktop={desktop} />}
          openManual={(initial) => openTab(undefined, initial)} openHost={openTab} openFiles={openFiles} selectedHostId={draft?.host?.id} connecting={!!draft}
          openHostIds={new Set(tabs.flatMap((tab) => tab.host ? [tab.host.id] : []))} atCapacity={tabs.length >= MAX_TABS} />
        <div ref={setDraftMount} className="draft-slot" />
      </div>
      <SftpWorkspace ref={sftp} active={showSftp} desktop={desktop} openHosts={() => {
        navigate('hosts');
        tabButtons.current.get('hosts')?.focus();
      }} />
      {tabs.map((tab) => <SessionPane key={tab.id} tab={tab} active={selected === tab.id} panes={panes.current} updateTab={updateTab}
        draftMount={draftMount} snippets={snippetStore.snippets} onManageSnippets={() => navigate('snippets')} dismissDraft={() => { void removeTab(tab.id); }} />)}
    </section>
  </main>;
}

function SessionPane({ tab, active, panes, updateTab, dismissDraft, draftMount, snippets, onManageSnippets }: {
  tab: Tab; active: boolean; panes: Map<string, Pick<SshWorkspace, 'close'>>; updateTab: (id: string, status: Status) => void; dismissDraft: () => void;
  draftMount: HTMLElement | null; snippets: Snippet[]; onManageSnippets: () => void;
}) {
  const { id, host } = tab;
  const [status, setStatus] = useState<Status>({ type: 'idle' });
  const [overflow, setOverflow] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const [method, setMethod] = useState<AuthMethod>(host?.authMethod ?? 'password');
  const useStored = host?.hasStoredCredential ?? false;
  const needsPassphrase = useStored && !!host?.needsPassphrase;
  const [secretVersion, setSecretVersion] = useState(0);
  const [monitorSession, setMonitorSession] = useState<string | null>(null);
  const [monitorExpanded, setMonitorExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(true);
  const [tool, setTool] = useState<'snippets' | 'session'>('snippets');
  const [validation, setValidation] = useState('');
  const [logWarning, setLogWarning] = useState('');
  const [recordLog, setRecordLog] = useState(false);
  const [reconnect, setReconnect] = useState(false);
  const terminalHost = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const workspace = useRef<SshWorkspace | null>(null);
  const fingerprintHeading = useRef<HTMLHeadingElement>(null);
  const connection = useRef<Connection | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const setSessionStatus = useCallback((next: Status) => {
    if (next.type === 'ready') { setHasHistory(true); setReconnect(false); setRecordLog(false); }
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
    setLogWarning('');
    connection.current = next;
    if (!workspace.current) {
      setSessionStatus({ type: 'preparing', address: next.address });
      try {
        const { SshWorkspace } = await loadTerminal();
        if (connection.current !== next || !terminalHost.current) return;
        const controller = new SshWorkspace(terminalHost.current, setSessionStatus, setOverflow, mac, setLogWarning);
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
  const previousAddress = !host ? activeAddress ?? tab.initial : undefined;

  function dismissConnection() {
    if (tab.draft) dismissDraft();
    else {
      if (checkingFingerprint) setSessionStatus({ type: 'cancelled', address: status.address });
      else if (busy) void closeSession();
      setRecordLog(false);
      setReconnect(false);
    }
  }

  const drawerVisible = active && (showConnection || (reconnect && status.type !== 'ready'));
  useEffect(() => {
    if (!drawerVisible || checkingFingerprint || busy) return;
    const field = formRef.current?.querySelector<HTMLElement>('input[name=host], input[name=password], input[name=privateKey], input[name=storedKeyPassphrase]');
    (field ?? document.querySelector<HTMLElement>(`button[form="connection-form-${id}"]`))?.focus();
  }, [drawerVisible, checkingFingerprint, busy, draftMount, id]);
  useEffect(() => {
    if (active && status.type === 'ready') workspace.current?.focus();
  }, [active, status.type]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!desktop || connection.current || busy || checkingFingerprint) return;
    try {
      const fields = new FormData(event.currentTarget);
      const recordLog = fields.has('recordLog');
      const passphrase = needsPassphrase ? String(fields.get('storedKeyPassphrase') ?? '') : undefined;
      if (needsPassphrase && !passphrase) throw new Error('请输入此主机的私钥口令。');
      const next: Connection = host
        ? { type: 'saved', hostId: host.id, address: host, authMethod: host.authMethod, recordLog, passphrase, loadAuth: useStored ? async () => null : credentialLoader(fields, method) }
        : { type: 'manual', address: addressFrom(fields), recordLog, loadAuth: credentialLoader(fields, method) };
      setValidation('');
      void startConnection(next);
    } catch (error) {
      setValidation(errorMessage(error, '请检查连接和认证信息。'));
    }
  }

  const formId = `connection-form-${id}`;
  const connectionDrawer = <DismissibleDrawer className="connection side-drawer" aria-labelledby={`connection-title-${id}`} hidden={!drawerVisible}
    dismiss={dismissConnection} lockOutside={busy || checkingFingerprint}>
      <div className="drawer-header">
        <h2 id={`connection-title-${id}`}>{host ? '主机详情' : '新建 SSH 连接'}</h2>
        <button className="icon-button drawer-close" type="button" aria-label="关闭连接面板" disabled={status.type === 'closing'} onClick={dismissConnection}><Icon name="collapse" size={19} /></button>
      </div>
      <div className="drawer-body">
        <div className="drawer-vault"><Icon name="vault" />本地工作区</div>
        <form id={formId} ref={formRef} onSubmit={submit} hidden={checkingFingerprint} onChange={() => setValidation('')}>
          <fieldset className="form-fields" disabled={!desktop || busy || checkingFingerprint}>
            <div className="drawer-section"><h3>地址</h3>
              {host ? <div className="address-entry"><span className="item-icon"><Icon name="server" size={18} /></span><span className="field-display" title={addressLabel(host)}>{addressLabel(host)}</span></div> : <AddressFields initial={previousAddress} />}
            </div>
            {host && <div className="drawer-section"><h3>常规</h3>
              <div className="field-display"><Icon name="server" />{host.name}</div>
              {host.group && <div className="field-display"><Icon name="group" />{host.group}</div>}
              {!!host.tags?.length && <div className="field-display"><Icon name="tag" /><span className="host-tags tags-wrap">{host.tags.map((label) => <span key={label}>{label}</span>)}</span></div>}
              <div className="field-display"><Icon name="terminal" />SSH · {host.username} · 端口 {host.port}</div>
            </div>}
            <div className="drawer-section"><h3>SSH 凭据</h3>
              {!host && <AuthMethods value={method} change={setMethod} />}
              {host && <p className="auth-description">认证方式：{method === 'password' ? '密码' : '私钥'}</p>}
              {useStored ? <p className="auth-description">将使用系统凭据库中的凭据。</p> : <CredentialFields key={`${method}-${secretVersion}`} method={method} />}
              {needsPassphrase && <label>私钥口令<input key={secretVersion} name="storedKeyPassphrase" type="password" autoComplete="off" required maxLength={256} placeholder="输入此次连接的口令" /></label>}
              {(!useStored || needsPassphrase) && <p className="hint">此处输入的凭据仅用于本次连接。</p>}
            </div>
            <div className="drawer-section"><h3>会话日志</h3>
              <label className="check-control"><input type="checkbox" name="recordLog" aria-describedby={`record-note-${id}`} checked={recordLog} onChange={(event) => setRecordLog(event.target.checked)} />保存本次会话输出</label>
              <p className="hint" id={`record-note-${id}`}>明文保存在本机。不会单独记录键盘输入，但远端回显可能包含密码、令牌或其他敏感内容。</p>
            </div>
          </fieldset>
          {validation && <p className="field-error" role="alert">{validation}</p>}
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
        {busy && !checkingFingerprint && <p className="hint" role="status">{labels[status.type]}…</p>}
      </div>
      {!checkingFingerprint && <div className="drawer-footer">
        {busy ? <button className="button secondary drawer-wide" type="button" disabled={status.type === 'closing'} onClick={() => { void closeSession(); }}>
          {status.type === 'closing' ? '正在关闭…' : cancelLabel}
        </button> : <>
          <button className="button secondary" type="button" onClick={dismissConnection}>取消</button>
          <button className="button primary" type="submit" form={formId} disabled={!desktop}>{status.type === 'idle' ? '连接' : '重试连接'}</button>
        </>}
      </div>}
  </DismissibleDrawer>;

  const showTools = !tab.draft && toolsOpen && !monitorExpanded;
  return <section className={`session-pane${tab.draft ? ' session-draft' : ''}`} role={tab.draft ? undefined : 'tabpanel'} aria-labelledby={tab.draft ? undefined : `tab-${id}`} id={`panel-${id}`} hidden={!active}>
    <div className={`session-grid${monitorSession ? ' monitor-open' : ''}${monitorSession && monitorExpanded ? ' monitor-expanded' : ''}${showTools ? ' terminal-tools-open' : ''}`}>
      {tab.draft ? draftMount && createPortal(connectionDrawer, draftMount) : connectionDrawer}
      <section className="terminal-panel" aria-label="SSH 终端" aria-hidden={tab.draft ? true : undefined}>
        {!tab.draft && (status.type !== 'ready' || !toolsOpen) && <div className="terminal-toolbar">
          <span className={`status ${tone(status.type)}`} role="status"><span className="status-dot" />{labels[status.type]}</span>
          <div className="terminal-actions">
            {!busy && <button className="terminal-button" type="button" onClick={() => setReconnect(true)}>重新连接</button>}
            {status.type === 'closeFailed' && <button className="terminal-button" type="button" onClick={() => { void closeSession(); }}>重试关闭</button>}
            {!toolsOpen && <button className="terminal-button" type="button" aria-label="终端侧栏" title="打开终端侧栏" onClick={() => setToolsOpen(true)}><Icon name="panel" /></button>}
          </div>
        </div>}
        {logWarning && <div className="terminal-log-warning" role="alert"><span>{logWarning}</span><button className="terminal-button" type="button" onClick={() => setLogWarning('')}>知道了</button></div>}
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
      </section>
      {showTools && <aside className="terminal-tools" aria-label="终端工具">
        <div className="terminal-tools-bar">
          <button className="icon-button" type="button" aria-label="主机监控" title="主机监控" disabled={status.type !== 'ready'} aria-pressed={!!monitorSession} onClick={() => {
            if (monitorSession) { setMonitorSession(null); setMonitorExpanded(false); }
            else if (status.type === 'ready') setMonitorSession(status.id);
          }}><Icon name="monitor" /></button>
          <button className="icon-button" type="button" aria-label="命令片段" title="命令片段" aria-pressed={tool === 'snippets'} onClick={() => setTool('snippets')}><Icon name="snippet" /></button>
          <button className="icon-button" type="button" aria-label="会话详情" title="会话详情" aria-pressed={tool === 'session'} onClick={() => setTool('session')}><Icon name="info" /></button>
          <button className="icon-button tools-dismiss" type="button" aria-label="关闭终端侧栏" title="关闭终端侧栏" onClick={() => setToolsOpen(false)}><Icon name="collapse" /></button>
        </div>
        {tool === 'snippets' ? <TerminalSnippets snippets={snippets} onManage={onManageSnippets} /> : <div className="terminal-details">
          <h2>会话详情</h2>
          {activeAddress && <p>{activeAddress.username}@{addressLabel(activeAddress)}</p>}
          <p className={`status ${tone(status.type)}`} role="status"><span className="status-dot" />{labels[status.type]}</p>
          <p className="hint">{mac ? '⌘C 复制 · ⌘V 粘贴 · Ctrl+C 中断' : 'Ctrl+C 复制选区或中断 · Ctrl+V 粘贴'}</p>
          {status.type === 'ready' && <button className="terminal-button" type="button" onClick={() => { void closeSession(); }}><Icon name="unlink" />断开连接</button>}
        </div>}
      </aside>}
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
