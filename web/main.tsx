import { isTauri } from '@tauri-apps/api/core';
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { AuthMethods, CredentialFields, credentialLoader, type AuthMethod } from './credentials';
import { proxyIdentity } from './host-transfer';
import { AddressFields, HostLibrary, addressFrom, addressLabel, errorMessage, jumpPath, maxJumpHosts, pathLabel, proxyLabel, sameServer, useHosts, type HostProfile, type LibraryView } from './hosts';
import { DismissibleDrawer } from './drawer';
import { useHostPreferences } from './host-preferences';
import { AppMenu } from './app-menu';
import { CommandPalette, WorkspaceDialog } from './command-palette';
import { CommandInput, type CommandInputHandle } from './command-input';
import { AppearanceDialog, loadAppearance, useTerminalView, terminalOptions, type Appearance } from './terminal-appearance';
import { Icon } from './icons';
import { SessionLogs } from './session-logs';
import { SessionTab } from './session-tab';
import { SplitDivider } from './split-divider';
import { matchKey, shortcutName, type Bindings } from './shortcuts';
import { SystemSidebar, useSystemLayout, type SystemLayout } from './system-layout';
import { readTemplates, resolveTemplate, readyPanes, WorkspaceTemplates, type ResolvedLayout } from './workspace-templates';
import { Recovery, RecoveryCard, OnlineDuration, type Retry } from './recovery';
import { keepaliveOptions } from './keepalive';
import { Forwarding } from './forwarding';
import { SettingsDialog, useDisplay } from './settings';
import { SftpWorkspace, type SftpWorkspaceHandle } from './sftp';
import { useSnippets, SnippetsView, TerminalSnippets, type Snippet } from './vault-tools';
import type { Address, SshWorkspace, Connection, ConnectionStage, JumpSession, SavedConnection, Status } from './session';

const desktop = isTauri();
const mac = /Mac/.test(navigator.platform);
const windows = /Win/.test(navigator.platform);
const MAX_TABS = 16;
const shells = { powershell: 'Windows PowerShell', cmd: 'CMD', wsl: 'WSL', gitBash: 'Git Bash', bash: 'Bash', zsh: 'Zsh' };
type Shell = keyof typeof shells;
const localOptions: Shell[] = windows ? ['powershell', 'cmd', 'wsl', 'gitBash'] : mac ? ['zsh', 'bash'] : ['bash', 'zsh'];
const LocalPane = lazy(() => import('./local-pane'));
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

const stageLabels: Record<ConnectionStage | 'prepare', string> = {
  prepare: '准备终端和凭据', resolveAddress: '解析主机地址', connectTcp: '建立 TCP 连接',
  openJumpChannel: '打开 SSH 跳板通道', handshake: 'SSH 握手与主机密钥校验', authenticate: '验证登录凭据',
  openChannel: '打开 SSH 会话通道', requestPty: '分配远程终端（PTY）', startShell: '启动远程 Shell',
};

const stageAdvice: Record<ConnectionStage | 'prepare', string> = {
  prepare: '尚未收到 SSH 阶段信息。请核对凭据是否可用，并查看下方错误。',
  resolveAddress: '请核对域名拼写、DNS 和当前网络，内网域名可能需要先连接 VPN。',
  connectTcp: '请核对主机地址和 SSH 端口，确认网络可达且服务器正在监听该端口。',
  openJumpChannel: '请确认跳板会话仍已连接、允许 TCP 转发，且能访问目标主机和端口。',
  handshake: '请确认目标端口提供 SSH 服务，并与管理员核对握手配置及主机身份。',
  authenticate: '请核对用户名、认证方式和对应的密码或私钥。已保存的凭据需在主机编辑中更新。',
  openChannel: '请检查服务器的会话数量限制，以及该账号是否允许交互式登录。',
  requestPty: '请确认账号和所用密钥允许分配交互式终端（PTY）。',
  startShell: '请与管理员确认该账号的登录 Shell 可用，且允许启动交互式会话。',
};

type ConnectionStep = { stage: ConnectionStage | 'prepare'; time: number };

function endMessage(status: Status) {
  if (status.type === 'disconnected') return '已在本机断开连接。';
  if (status.type === 'closed') return status.code === null ? '远程会话已结束，未收到退出码。' : `远程会话已结束，退出码 ${status.code}。`;
  return '';
}

type Tab = { id: string; color?: number; local?: Shell; pinned?: boolean; recoveryLabel?: string; sessionId?: string; address?: Address; jump?: JumpSession; title: string; alias?: string; host?: HostProfile; initial?: Partial<Address>; status: Status['type']; draft?: boolean; returnTo?: string | null };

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

const positions = ['first', 'second', 'third', 'fourth'] as const;
type SplitLayout = { ids: string[]; axis: 'row' | 'column'; zoom?: string };

function App() {
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string[]>([]);
  const [layout, setLayout] = useState<SplitLayout | null>(null);
  const [width, setWidth] = useState(50);
  const [height, setHeight] = useState(50);
  const previousLayout = useRef(layout);
  useEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = layout;
    if (layout && previous && layout.ids.length < previous.ids.length && layout.ids.every(id => previous.ids.includes(id))) {
      setSelected(current => current && previous.ids.includes(current) && !layout.ids.includes(current) ? layout.ids[0]! : current);
    }
  }, [layout]);
  const split = selected && layout?.ids.includes(selected) ? layout : null;
  const zoomed = !!split && split.zoom === selected;
  const grid = !!split && split.ids.length > 2;
  function arrange(first: string, second: string, axis: 'row' | 'column', size = 50) {
    setLayout({ ids: [first, second], axis });
    setWidth(axis === 'row' ? size : 50);
    setHeight(axis === 'column' ? size : 50);
  }
  const systemLayout = useSystemLayout();
  const panes = useRef(new Map<string, Pick<SshWorkspace, 'close'>>());
  const draft = tabs.find((tab) => tab.draft);
  const showLibrary = selected === null || tabs.some((tab) => tab.id === selected && tab.draft);
  const showSftp = selected === 'sftp';
  const sftp = useRef<SftpWorkspaceHandle>(null);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const [editingHost, setEditingHost] = useState(false);
  const [hostActions, setHostActions] = useState<{ newHost: (address?: Address) => void } | null>(null);
  const [view, setView] = useState<LibraryView>('hosts');
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [draftMount, setDraftMount] = useState<HTMLDivElement | null>(null);
  const snippetStore = useSnippets();
  const visibleTabs = tabs.filter((tab) => !tab.draft).map((tab) => ({
    ...tab, title: tab.alias ?? tab.title,
    state: tab.local ? (tab.status === 'ready' ? '本机运行中' : tab.status === 'error' ? '本地终端错误' : `本机 · ${labels[tab.status]}`) : tab.recoveryLabel ?? labels[tab.status],
    target: tab.local ? `本机 · ${shells[tab.local]}` : tab.host ? `${tab.host.username}@${addressLabel(tab.host)}` : `${tab.initial?.username}@${tab.title}`,
  }));
  const readyIds = new Set(visibleTabs.filter(tab => tab.status === 'ready' && !removing.includes(tab.id)).map(tab => tab.sessionId));
  const jumpSessions = visibleTabs.flatMap((tab, i) => {
    const { sessionId, address, jump } = tab;
    const parents = jump?.hops ?? [];
    if (!sessionId || !address || !readyIds.has(sessionId) || parents.length >= maxJumpHosts
      || parents.some(h => !readyIds.has(h.sessionId) || sameServer(h, address))) return [];
    const hop = { sessionId, proxy: tab.host?.proxy, hostId: tab.host?.id, host: address.host, port: address.port, username: address.username };
    const label = `${jump ? `${jump.label} → ` : tab.host?.proxy ? `${proxyLabel(tab.host.proxy)} → ` : ''}${tab.host?.name ?? tab.title} · ${address.username}@${addressLabel(address)}`;
    return [{ sessionId, label, number: i + 1, hops: [...parents, hop] }];
  });
  function jumpOptions(host?: HostProfile, sessionId?: string) {
    const path = jumpPath(hosts, host?.jumpHostId, host);
    const candidates = jumpSessions.filter(({ hops }) => {
      if (host?.proxy || hops.some(h => h.sessionId === sessionId || (host && sameServer(h, host)))) return false;
      if (!host?.jumpHostId) return true;
      return path?.length === hops.length && hops.every((hop, index) => {
        const expected = path[index]!;
        return hop.hostId === expected.id && sameServer(hop, expected) && hop.username === expected.username
          && proxyIdentity(hop.proxy) === proxyIdentity(expected.proxy);
      });
    });
    return { gateway: pathLabel(path), jumpSessions: candidates };
  }
  const currentSession = visibleTabs.find((tab) => tab.id === selected && tab.status === 'ready' && !removing.includes(tab.id));
  const workspaceTabs = ['hosts', 'sftp', ...visibleTabs.map((tab) => tab.id)];
  const draftTrigger = useRef<HTMLElement | null>(null);
  const preparedConnections = useRef(new Map<string, SavedConnection>());

  const takePreparedConnection = useCallback((id: string) => {
    const connection = preparedConnections.current.get(id);
    preparedConnections.current.delete(id);
    return connection;
  }, []);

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

  function connectBatch(profiles: HostProfile[]) {
    if (!desktop || draft || profiles.length > MAX_TABS - tabs.length || profiles.some(host => host.jumpHostId || host.proxy || !host.hasStoredCredential || host.needsPassphrase)) return;
    for (const host of profiles) openTab(host, undefined, storedConnection(host));
  }

  function storedConnection(host: HostProfile): SavedConnection {
    return { type: 'saved', address: host, hostId: host.id, authMethod: host.authMethod, recordLog: false, loadAuth: async () => null };
  }

  function openTab(host?: HostProfile, initial?: Partial<Address>, intent?: SavedConnection | 'options', jump?: JumpSession) {
    if (!desktop || (editingHost && intent === undefined)) return;
    if (draft) { setSelected(draft.id); return; }
    if (tabs.length >= MAX_TABS) return;
    const id = crypto.randomUUID();
    const requiredJump = host?.jumpHostId;
    if (requiredJump && !jump) {
      const candidates = jumpOptions(host).jumpSessions;
      if (candidates.length === 1) jump = candidates[0];
    }
    const prepared = requiredJump && !jump ? undefined : typeof intent === 'object' ? intent
      : intent !== 'options' && host?.hasStoredCredential && !host.needsPassphrase ? storedConnection(host) : undefined;
    if (prepared) {
      preparedConnections.current.set(id, prepared);
      void loadTerminal().catch(() => {});
    } else {
      draftTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setView('hosts');
    setTabs((current) => [...current, {
      id, jump, title: host?.name ?? '临时连接', status: prepared ? 'preparing' : 'idle', host, initial, draft: !prepared, returnTo: selected,
    }]);
    setSelected(id);
  }

  const [keepId, setKeepId] = useState<string | null>(null);
  const [closingOthers, setClosingOthers] = useState(false);
  function otherTabs(keep: string) {
    const parents = new Set(visibleTabs.filter(tab => tab.pinned || tab.id === keep).flatMap(tab => tab.jump?.hops.map(h => h.sessionId) ?? []));
    return visibleTabs.filter(tab => !tab.pinned && tab.id !== keep && !(tab.sessionId && parents.has(tab.sessionId)))
      .sort((a, b) => (b.jump?.hops.length ?? 0) - (a.jump?.hops.length ?? 0));
  }
  const targets = keepId ? otherTabs(keepId) : [];
  async function closeOthers(keep: string) {
    setClosingOthers(true);
    setSelected(keep);
    for (const tab of targets) {
      if (!await removeTab(tab.id, keep)) break;
    }
    setKeepId(null);
    setClosingOthers(false);
  }

  async function removeTab(id: string, keep?: string) {
    if (removing.includes(id) || tabs.find(tab => tab.id === id)?.pinned) return false;
    setRemoving((current) => [...current, id]);
    takePreparedConnection(id);
    const ok = await (panes.current.get(id)?.close() ?? true);
    setRemoving((current) => current.filter((closing) => closing !== id));
    if (!ok) {
      setSelected(id);
      return false;
    }
    const tab = tabs.find((item) => item.id === id);
    const remaining = tabs.filter((item) => item.id !== id);
    const fallback = tab?.returnTo === 'sftp' ? 'sftp'
      : tab?.returnTo === null ? null
      : remaining.find((item) => item.id === tab?.returnTo)?.id ?? remaining.find((item) => !item.draft)?.id;
    setTabs((current) => current.filter((item) => item.id !== id));
    if (tab?.local) leaveLayout(id);
    if (keep) return true;
    const partner = layout?.ids.includes(id) ? layout.ids.find(other => other !== id && !removing.includes(other)) : null;
    setSelected((current) => current === id ? partner ?? fallback ?? null : current);
    if (selected === id && !partner) window.requestAnimationFrame(() => {
      const trigger = tab?.draft ? draftTrigger.current : null;
      if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus();
      else if (!fallback || fallback === 'sftp') tabButtons.current.get(fallback ?? 'hosts')?.focus();
    });
  }

  const preferences = useHostPreferences();
  const { connected } = preferences;
  const leaveLayout = useCallback((id: string) => setLayout(current => {
    if (!current?.ids.includes(id)) return current;
    const ids = current.ids.filter(member => member !== id);
    return ids.length < 2 ? null : { ids, axis: current.axis };
  }), []);
  const updateLocal = useCallback((id: string, status: 'ready' | 'closed' | 'error' | 'closeFailed') => {
    if (status !== 'ready') leaveLayout(id);
    setTabs(current => current.map(tab => tab.id === id ? { ...tab, status } : tab));
  }, [leaveLayout]);
  const updateTab = useCallback((id: string, status: Status, hostId?: string, jump?: JumpSession, recoveryLabel?: string) => {
    if (status.type === 'ready' && hostId) connected(hostId);
    if (status.type !== 'ready' && !recoveryLabel) leaveLayout(id);
    setTabs((current) => current.map((tab) => {
      if (tab.id !== id) return tab;
      const title = tab.host?.name ?? ('address' in status ? addressLabel(status.address) : tab.title);
      const draft = tab.draft && status.type === 'idle';
      if (tab.status === status.type && tab.title === title && tab.draft === draft && tab.recoveryLabel === recoveryLabel && (status.type !== 'ready' || status.id === tab.sessionId)) return tab;
      const initial = !tab.host && 'address' in status ? status.address : tab.initial;
      return { ...tab, recoveryLabel, jump: status.type === 'preparing' ? jump : tab.jump, status: status.type, sessionId: status.type === 'ready' ? status.id : undefined, address: status.type === 'ready' ? status.address : undefined, title, draft, initial };
    }));
  }, [connected, leaveLayout]);

  function togglePin(id: string) {
    setTabs(current => current.map(tab => tab.id === id ? { ...tab, pinned: !tab.pinned } : tab)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)));
  }

  function moveTab(id: string, to: string) {
    setTabs((current) => {
      const from = current.findIndex((tab) => tab.id === id);
      const dest = current.findIndex((tab) => tab.id === to);
      if (from < 0 || dest < 0 || from === dest || !!current[from]?.pinned !== !!current[dest]?.pinned) return current;
      const next = current.slice();
      next.splice(from, 1);
      next.splice(dest, 0, current[from]!);
      return next;
    });
    requestAnimationFrame(() => {
      const button = tabButtons.current.get(id);
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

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

  const hostList = useHosts(desktop);
  const { hosts } = hostList;
  const [appearance, setAppearance] = useState(loadAppearance);
  const display = useDisplay(!showLibrary && !showSftp);
  const [panel, setPanel] = useState<'commands' | 'appearance' | 'settings' | 'templates' | 'local' | null>(null);
  function openLocal(local: Shell) {
    if (!desktop || editingHost || draft || tabs.length >= MAX_TABS) return;
    const id = crypto.randomUUID();
    setPanel(null);
    setTabs(current => [...current, { id, local, title: `本地 · ${shells[local]}`, status: 'preparing', returnTo: selected }]);
    setSelected(id);
  }
  const chooseLocal = desktop && !editingHost && !draft && tabs.length < MAX_TABS ? () => setPanel('local') : undefined;
  const [firstTemplate, setFirstTemplate] = useState<string>();
  const [previewId, setPreviewId] = useState<string>();
  const blocked = !!draft || editingHost;
  const createHost = hostActions && !blocked ? (address?: Address) => {
    navigate('hosts');
    hostActions.newHost(address && { host: address.host, port: address.port, username: address.username });
  } : undefined;
  const newHost = createHost ? () => createHost() : undefined;
  const keys = display.bindings.keys;
  const [closeId, setCloseId] = useState<string>();
  const closingTab = visibleTabs.find(tab => tab.id === closeId);
  const openShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.altKey || blocked || panel ||
      !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
    const action = !event.shiftKey && event.key === ',' ? 'settings' : matchKey(event, mac, keys);
    if (!action || ['increase', 'decrease', 'reset', 'focus', 'find', 'clear'].includes(action)) return;
    const target = event.target instanceof Element ? event.target : null;
    const terminal = target?.closest('.terminal-mount');
    if (terminal && action === 'settings') return;
    if (!terminal && action !== 'settings' && target?.closest('input, textarea, select, [contenteditable=true]')) return;
    if (document.querySelector('dialog[open], [role=menu]:not([hidden]), .side-drawer:not(.host-summary):not([hidden]):not([hidden] *)')) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (action === 'settings' || action === 'commands' || action === 'templates') { setPanel(action); return; }
    if (action === 'create') { openTab(); return; }
    const available = visibleTabs.filter(tab => !removing.includes(tab.id));
    if (!available.length) return;
    const index = available.findIndex(tab => tab.id === selected);
    if (action === 'previous' || action === 'next') {
      const next = action === 'previous' ? (index < 0 ? available.length - 1 : index - 1) : index + 1;
      setSelected(available[(next + available.length) % available.length]!.id);
    } else if (action === 'close' && index >= 0 && !available[index]!.pinned) setCloseId(available[index]!.id);
    else if (action === 'leave' && split) setLayout(null);
    else if ((action === 'row' || action === 'column') && currentSession) {
      const partner = [...available.slice(index + 1), ...available.slice(0, index)].find(tab => tab.status === 'ready');
      if (partner) arrange(currentSession.id, partner.id, action);
    }
  });
  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => openShortcut(event);
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  }, []);

  const templatePanes = panel === 'commands' || panel === 'templates' ? visibleTabs.map(tab => ({
    ...tab, available: tab.status === 'ready' && !removing.includes(tab.id), viaJump: !!tab.jump,
  })) : [];
  const templateLayout = split ?? (selected && templatePanes.some(p => p.id === selected) ? { ids: [selected], axis: 'row' as const } : null);
  function applyWorkspace({ ids, axis, width, height, labels }: ResolvedLayout) {
    setTabs(current => current.map(tab => {
      const slot = labels.get(tab.id);
      return slot ? { ...tab, alias: slot.alias, color: slot.color } : tab;
    }));
    setLayout(ids.length > 1 ? { ids, axis } : null);
    setWidth(width);
    setHeight(height);
    setSelected(ids[0]!);
  }
  function workspaceCommands() {
    const ready = readyPanes(templatePanes, hosts);
    return readTemplates().map(template => {
      const { items, resolved } = resolveTemplate(template, ready);
      const switchTo = resolved && items.every(({ pane, slot }) => !pane?.viaJump && !pane?.host?.proxy && pane?.alias === slot.alias &&
        ready.filter(p => p.host?.id === slot.hostId && p.alias === slot.alias).length === 1)
        ? () => applyWorkspace(resolved) : undefined;
      return { ...template, switchTo };
    });
  }
  const homeTab = showSftp ? 'sftp' : 'hosts';
  return <main className={`application${showLibrary || showSftp ? '' : ' terminal-mode'}${navCollapsed ? ' nav-collapsed' : ''}`}>
    <header className="session-chrome" aria-label="OpenShell">
      <AppMenu mac={mac} commandKey={display.commandKey} blocked={blocked} panel={setPanel}
        navigate={next => { navigate(next); tabButtons.current.get(next)?.focus(); }}
        newHost={newHost} local={chooseLocal}
        connect={desktop && tabs.length < MAX_TABS ? () => openTab() : undefined}
        collapsed={navCollapsed} toggleNav={showLibrary ? () => setNavCollapsed(value => !value) : undefined} />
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
        {visibleTabs.map((tab, index) => <SessionTab key={tab.id} id={tab.id} title={tab.title} selected={selected === tab.id}
          target={tab.target}
          split={currentSession && currentSession.id !== tab.id && tab.status === 'ready' && !removing.includes(tab.id) && !blocked
            ? axis => { arrange(currentSession.id, tab.id, axis); setSelected(tab.id); } : undefined}
          addPane={layout && layout.ids.length < 4 && !layout.ids.includes(tab.id) && tab.status === 'ready' && !removing.includes(tab.id) && !blocked
            ? () => { setLayout({ axis: layout.axis, ids: [...layout.ids, tab.id] }); setSelected(tab.id); } : undefined}
          state={tab.state} tone={tab.recoveryLabel ? 'wait' : tone(tab.status)} buttons={tabButtons.current} closing={removing.includes(tab.id)}
          pinned={!!tab.pinned} togglePin={() => togglePin(tab.id)}
          closeOthers={!blocked && !removing.length && otherTabs(tab.id).length ? () => setKeepId(tab.id) : undefined}
          left={!!visibleTabs[index - 1]?.pinned === !!tab.pinned ? visibleTabs[index - 1]?.id : undefined}
          right={!!visibleTabs[index + 1]?.pinned === !!tab.pinned ? visibleTabs[index + 1]?.id : undefined} move={(to) => moveTab(tab.id, to)}
          color={tab.color} alias={tab.alias}
          rename={(alias, color) => setTabs(current => current.map(entry => entry.id === tab.id ? { ...entry, alias: alias || undefined, color } : entry))}
          canCopy={desktop && !blocked && tabs.length < MAX_TABS && !removing.includes(tab.id)} copy={() => tab.local ? openLocal(tab.local) : openTab(tab.host, tab.initial, tab.jump ? 'options' : undefined, tab.jump)}
          select={() => setSelected(tab.id)} navigate={(event) => tabNavigation(event, index + 2)} close={() => { void removeTab(tab.id); }} />)}
      </div>
      <button className="chrome-button new-session" type="button" disabled={!desktop || editingHost || tabs.length >= MAX_TABS} onClick={() => openTab()} aria-label="新建临时连接" title="新建临时连接"><Icon name="plus" size={18} /></button>
      <div className="titlebar-space" data-tauri-drag-region={windows && desktop ? true : undefined} />
      <button type="button" className="chrome-button" aria-label="命令面板" disabled={blocked} aria-haspopup="dialog"
        aria-keyshortcuts={display.commandKey === 'off' ? undefined : `${mac ? 'Meta' : 'Control'}+Shift+${display.commandKey}`} title={display.commandKey === 'off' ? '命令面板' : `命令面板（${mac ? '⌘⇧' : 'Ctrl+Shift+'}${display.commandKey}）`} onClick={() => setPanel('commands')}><Icon name="search" /></button>
      <button type="button" className="chrome-button" aria-label="终端外观" disabled={blocked} aria-haspopup="dialog" title="终端外观" onClick={() => setPanel('appearance')}><Icon name="computer" /></button>
      <WindowControls />
    </header>
    {closingTab && <WorkspaceDialog title="关闭当前终端" close={() => setCloseId(undefined)}>
      <section className="tab-batch">
        <h2>关闭「{closingTab.title}」？</h2>
        <p>{closingTab.target} · {closingTab.local ? '将结束本地 Shell。' : '将断开 SSH、关联转发和依赖此跳板的会话。'}</p>
        <footer><button className="button secondary" onClick={() => setCloseId(undefined)}>取消</button>
          <button className="button destructive" disabled={closingTab.pinned} onClick={() => { setCloseId(undefined); void removeTab(closingTab.id); }}>确认关闭</button></footer>
      </section>
    </WorkspaceDialog>}
    {keepId && <WorkspaceDialog title="关闭其他标签" close={() => { if (!closingOthers) setKeepId(null); }}>
      <section className="tab-batch">
        <h2>{closingOthers ? '正在关闭其他标签…' : `关闭以下 ${targets.length} 个标签？`}</h2>
        <ul>{targets.map(tab => <li key={tab.id}><strong>标签 {visibleTabs.indexOf(tab) + 1} · {tab.title}</strong>
          <small>{tab.target} · {tab.state}</small></li>)}</ul>
        <p>将结束列表中的本地 Shell、断开 SSH 会话并停止关联转发。保留所选标签、固定标签及其依赖的跳板。关闭失败时停止。</p>
        <footer>
          <button type="button" className="button secondary" disabled={closingOthers} onClick={() => setKeepId(null)}>取消</button>
          <button type="button" className="button destructive" disabled={closingOthers || !targets.length} onClick={() => { void closeOthers(keepId); }}>确认关闭</button>
        </footer>
      </section>
    </WorkspaceDialog>}
    {panel === 'commands' && <CommandPalette hosts={hosts} tabs={visibleTabs.filter(tab => !removing.includes(tab.id))}
      navigate={(next) => { navigate(next); tabButtons.current.get(next === 'sftp' ? 'sftp' : 'hosts')?.focus(); }} select={setSelected}
      newHost={newHost} local={chooseLocal} snippets={snippetStore.snippets} preview={id => { navigate('snippets'); setPreviewId(id); }}
      layouts={workspaceCommands()} templates={name => { setFirstTemplate(name); setPanel('templates'); }} connect={desktop && tabs.length < MAX_TABS ? openTab : undefined} settings={() => setPanel('settings')} appearance={() => setPanel('appearance')} close={() => setPanel(null)} />}
    {panel === 'templates' && <WorkspaceTemplates first={firstTemplate} hosts={hosts} layout={templateLayout} width={width} height={height} close={() => { setFirstTemplate(undefined); setPanel(null); }}
      panes={templatePanes} apply={applyWorkspace}
      connect={desktop && tabs.length < MAX_TABS ? host => openTab(host, undefined, 'options') : undefined} />}
    {panel === 'local' && <WorkspaceDialog title="新建本地终端" close={() => setPanel(null)}>
      <section className="local-choices"><h2>新建本地终端</h2>
        <small>在本机主目录启动已安装的 Shell，使用当前系统账号，不连接远程主机。关闭标签会结束 Shell。</small>
        {localOptions.map(shell => <button className="button secondary" key={shell} onClick={() => openLocal(shell)}><Icon name="terminal" />{shells[shell]}</button>)}
      </section>
    </WorkspaceDialog>}
    {panel === 'settings' && <SettingsDialog display={display} preferences={preferences} mac={mac} appearance={() => setPanel('appearance')} close={() => setPanel(null)} />}
    {panel === 'appearance' && <AppearanceDialog value={appearance} apply={setAppearance} close={() => setPanel(null)} />}
    <section className="session-area" aria-label="会话工作区" data-split={zoomed ? undefined : grid ? 'grid' : split?.axis} data-count={split?.ids.length}>
      <div className="library-workspace" role="tabpanel" id="panel-library" aria-labelledby="tab-hosts" hidden={!showLibrary}>
        <HostLibrary ref={setHostActions} hostList={hostList} preferences={preferences} onEditorChange={setEditingHost} desktop={desktop} view={view} navigate={navigate} snippets={<SnippetsView {...snippetStore} previewId={previewId} onPreview={() => setPreviewId(undefined)} />} logs={<SessionLogs desktop={desktop} />}
          forwarding={showLibrary && <Forwarding hosts={() => navigate('hosts')} sessions={visibleTabs.flatMap((tab, i) => tab.sessionId && !removing.includes(tab.id)
            ? [{ id: tab.sessionId, label: `标签 ${i + 1} · ${tab.title} · ${tab.target}` }] : [])} />}
          openManual={(initial) => openTab(undefined, initial)} openHost={(host, intent) => openTab(host, undefined, intent)} openFiles={openFiles} selectedHostId={draft?.host?.id} connecting={!!draft}
          openHostIds={new Set(tabs.flatMap((tab) => tab.host ? [tab.host.id] : []))} slots={MAX_TABS - tabs.length} connectBatch={connectBatch} />
        <div ref={setDraftMount} className="draft-slot" />
      </div>
      <SftpWorkspace ref={sftp} active={showSftp} desktop={desktop} jumpOptions={jumpOptions} hostList={hostList} openHosts={() => {
        navigate('hosts');
        tabButtons.current.get('hosts')?.focus();
      }} />
      {split && !zoomed && (grid || split.axis === 'row') && <SplitDivider axis="row" label={grid ? '调整分屏列宽' : '调整分屏比例'} ratio={width} setRatio={setWidth} />}
      {split && !zoomed && (grid || split.axis === 'column') && <SplitDivider axis="column" label={grid ? '调整分屏行高' : '调整分屏比例'} ratio={height} setRatio={setHeight} />}
      {tabs.map(tab => {
        const pane = {
          terminalKeys: display.value.terminalKeys, keys, appearance, active: selected === tab.id, panes: panes.current,
          tabNumber: workspaceTabs.indexOf(tab.id) - 1, position: split && (!zoomed || selected === tab.id) ? positions[split.ids.indexOf(tab.id)] : undefined,
          zoomed, toggleZoom: () => {
            if (!split) return;
            setSelected(tab.id);
            setLayout({ ...split, zoom: zoomed ? undefined : tab.id });
          },
          activate: () => setSelected(tab.id), exitSplit: () => { setLayout(null); setSelected(tab.id); },
        };
        if (tab.local) return <Suspense key={tab.id} fallback={<span>正在加载本地终端…</span>}>
          <LocalPane {...pane} id={tab.id} title={tab.alias ?? tab.title} shell={tab.local} mac={mac} update={updateLocal} />
        </Suspense>;
        return <SessionPane key={tab.id} {...pane} systemLayout={systemLayout} tab={tab} updateTab={updateTab}
          {...jumpOptions(tab.host, tab.sessionId)}
          draftMount={draftMount} takePreparedConnection={takePreparedConnection} snippets={snippetStore.snippets} onManageSnippets={() => navigate('snippets')}
          saveAsHost={createHost}
          openFiles={openFiles} filesAvailable={!draft && !editingHost} closeTab={() => { void removeTab(tab.id); }} removing={removing.includes(tab.id)} />;
      })}
    </section>
  </main>;
}

function SessionPane({ systemLayout, terminalKeys, keys, appearance: baseAppearance, tab, gateway, jumpSessions, tabNumber, active, position, zoomed, toggleZoom, activate, exitSplit, panes, updateTab, closeTab, removing, draftMount, takePreparedConnection, snippets, onManageSnippets, openFiles, filesAvailable, saveAsHost }: {
  saveAsHost?: (address: Address) => void;
  appearance: Appearance;
  terminalKeys: boolean; keys: Bindings;
  systemLayout: SystemLayout;
  gateway: string;
  jumpSessions: (JumpSession & { number: number })[];
  tabNumber: number; position?: typeof positions[number]; zoomed: boolean; toggleZoom: () => void; activate: () => void; exitSplit: () => void;
  tab: Tab; active: boolean; panes: Map<string, Pick<SshWorkspace, 'close'>>; updateTab: (id: string, status: Status, hostId?: string, jump?: JumpSession, recoveryLabel?: string) => void;
  takePreparedConnection: (id: string) => SavedConnection | undefined;
  draftMount: HTMLElement | null; snippets: Snippet[]; onManageSnippets: () => void; closeTab: () => void; removing: boolean;
  openFiles: (host: HostProfile) => void; filesAvailable: boolean;
}) {
  const { id, host } = tab;
  const commandInput = useRef<CommandInputHandle>(null);
  const sftpButton = useRef<HTMLButtonElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [noMatch, setNoMatch] = useState(false);

  function openSearch() {
    if (searchInput.current) {
      searchInput.current.focus();
      searchInput.current.select();
    } else {
      setNoMatch(false);
      setSearchOpen(true);
    }
  }

  function findOutput(backward = false) {
    const term = searchInput.current!.value;
    const found = workspace.current!.findOutput(term, backward);
    setNoMatch(!!term && !found);
  }

  function closeSearch() {
    if (searchInput.current?.value) workspace.current?.findOutput('', false);
    setSearchOpen(false);
    if (status.type === 'ready') workspace.current?.focus();
    else requestAnimationFrame(() => searchButton.current?.focus());
  }
  const [status, setStatus] = useState<Status>(() => tab.status === 'preparing' && host ? { type: 'preparing', address: host } : { type: 'idle' });
  const [stages, setStages] = useState<ConnectionStep[]>([]);
  const [finishedAt, setFinishedAt] = useState<number>();
  const [attempt, setAttempt] = useState(0);
  const [overflow, setOverflow] = useState(false);
  const [lastSessionId, setLastSessionId] = useState<string | null>(null);
  const hasHistory = lastSessionId !== null;
  const [method, setMethod] = useState<AuthMethod>(host?.authMethod ?? 'password');
  const useStored = host?.hasStoredCredential ?? false;
  const needsPassphrase = useStored && !!host?.needsPassphrase;
  const [secretVersion, setSecretVersion] = useState(0);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [sidebar, setSidebar] = useState<HTMLDivElement | null>(null);
  const [detail, setDetail] = useState<HTMLDivElement | null>(null);
  const expandSystem = useRef<HTMLButtonElement>(null);
  const [monitorExpanded, setMonitorExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(true);
  const [tool, setTool] = useState<'snippets' | 'session'>('snippets');
  const [validation, setValidation] = useState('');
  const [logWarning, setLogWarning] = useState('');
  const [recordLog, setRecordLog] = useState(false);
  const [reconnect, setReconnect] = useState(false);
  const [selectedJump, setSelectedJump] = useState(tab.jump);
  const unavailable = (jump?: JumpSession) => !!jump && !jumpSessions.some(item => item.sessionId === jump.sessionId);
  const jumpLost = unavailable(tab.jump);
  const selectionLost = unavailable(selectedJump) || (!!host?.jumpHostId && !selectedJump);
  const route = tab.jump ? `经 SSH 跳板${jumpLost ? '（已失效）' : ''} ${tab.jump.label}` : host?.proxy ? `经代理 ${proxyLabel(host.proxy)}` : '直连';
  const terminalHost = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const workspace = useRef<SshWorkspace | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const { appearance, showSize, shortcut } = useTerminalView(baseAppearance, mac, keys);
  const focusKey = terminalKeys && shortcutName('focus', keys, mac);
  const findKey = shortcutName('find', keys, mac);
  function toggleFocus() {
    setFocusMode(value => !value);
    workspace.current?.focus();
  }
  const appearanceRef = useRef(appearance);
  useEffect(() => {
    appearanceRef.current = appearance;
    workspace.current?.setAppearance(appearance);
  }, [appearance]);
  const connection = useRef<Connection | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const [retry, setRetry] = useState<Retry>();
  const [recovery] = useState(() => new Recovery(setRetry));
  const [automatic, setAutomatic] = useState(false);
  const [interruption, setInterruption] = useState<string>();
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const canRecover = host && !host.jumpHostId && !host.proxy && useStored && !needsPassphrase && !tab.jump;

  function connectStored(jump?: JumpSession) {
    if (host && useStored && !needsPassphrase && !connection.current) {
      void startConnection({ type: 'saved', jump, hostId: host.id, address: host, authMethod: host.authMethod, recordLog: false, loadAuth: async () => null });
    }
  }

  const setSessionStatus = useCallback((next: Status) => {
    const previous = recovery.retry;
    const wasAutomatic = recovery.enabled;
    if (next.type === 'error' && recovery.ready && next.retryable) setInterruption(new Date().toLocaleTimeString());
    recovery.observe(next, () => connectStored());
    if (recovery.retry) setMonitorExpanded(false);
    setAutomatic(recovery.enabled);
    if (next.type === 'ready' && previous) setRecoveryNotice(`已重新连接（第 ${previous.number} 次），未重放输入。请核对上次操作结果。`);
    else if (wasAutomatic && !recovery.retry && next.type === 'error') setRecoveryNotice('自动重连已停止，请检查连接后手动重试。');
    else setRecoveryNotice('');
    if (next.type !== 'preparing' && next.type !== 'connecting') {
      const now = performance.now();
      setFinishedAt(previous => previous ?? now);
    }
    if (next.type === 'ready') { setLastSessionId(next.id); setReconnect(false); setRecordLog(false); }
    if (next.type === 'error' || next.type === 'cancelled' || next.type === 'hostKeyChanged') setRecordLog(false);
    if (next.type === 'preparing') {
      setSearchOpen(false);
      setReconnect(false);
      setValidation('');
      setLastSessionId(null);
      setMonitorOpen(false);
      setMonitorExpanded(false);
    }
    if (next.type !== 'preparing' && next.type !== 'connecting' && next.type !== 'unknownHost') connection.current = null;
    if (next.type === 'ready' || next.type === 'hostKeyChanged' || next.type === 'cancelled') setSecretVersion((value) => value + 1);
    setStatus(next);
    updateTab(id, next, host?.id, connection.current?.jump, recovery.label);
  }, [id, updateTab, host, recovery]);

  const closeSession = useCallback(async () => {
    if (recovery.retry && recovery.retry.phase !== 'connecting' && host) {
      recovery.stop();
      setSessionStatus({ type: 'error', address: host, message: '网络中断，已取消自动重连。' });
    } else recovery.stop();
    if (workspace.current) return workspace.current.close();
    if (connection.current) setSessionStatus({ type: 'cancelled', address: connection.current.address });
    return true;
  }, [setSessionStatus, recovery, host]);

  useEffect(() => {
    panes.set(id, { close: closeSession });
    return () => {
      recovery.stop();
      panes.delete(id);
      connection.current = null;
      workspace.current?.dispose();
      workspace.current = null;
    };
  }, [closeSession, id, panes]);

  async function startConnection(next: Connection, fingerprint: string | null = null) {
    setLogWarning('');
    setRecoveryNotice('');
    setStages([{ stage: 'prepare', time: performance.now() }]);
    setFinishedAt(undefined);
    if (fingerprint === null) setAttempt(count => count + 1);
    connection.current = next;
    if (!workspace.current) {
      setSessionStatus({ type: 'preparing', address: next.address });
      try {
        const { SshWorkspace } = await loadTerminal();
        if (connection.current !== next || !terminalHost.current) return;
        const controller = new SshWorkspace(terminalHost.current, setSessionStatus,
          stage => {
            const step = { stage, time: performance.now() };
            setStages(current => [...current, step]);
          }, setOverflow, mac, setLogWarning, appearanceRef.current);
        controller.setActive(activeRef.current);
        workspace.current = controller;
      } catch {
        if (connection.current === next) setSessionStatus({ type: 'error', address: next.address, message: '终端组件未能加载，请重试。' });
        return;
      }
    }
    await workspace.current.connect(next, fingerprint);
  }

  const startPrepared = useEffectEvent(() => {
    const next = takePreparedConnection(id);
    if (next) void startConnection({ ...next, jump: tab.jump });
  });
  useEffect(() => { startPrepared(); }, [id]);
  useEffect(() => { workspace.current?.setActive(active); }, [active]);

  const checkingFingerprint = status.type === 'unknownHost';
  const busy = status.type === 'preparing' || status.type === 'connecting' || status.type === 'ready'
    || status.type === 'closing' || status.type === 'closeFailed';
  const connecting = status.type === 'preparing' || status.type === 'connecting' || status.type === 'closing';
  const activeAddress = 'address' in status ? status.address : host;
  const previousAddress = !host ? activeAddress ?? tab.initial : undefined;

  function dismissConnection() {
    if (tab.draft) closeTab();
    else {
      if (busy) void closeSession();
      setRecordLog(false);
      setSelectedJump(tab.jump);
      setReconnect(false);
    }
  }

  const drawerVisible = active && (tab.draft || (reconnect && !busy));
  const duration = finishedAt !== undefined && stages[0] ? Math.round(finishedAt - stages[0].time) : undefined;
  const ended = endMessage(status);
  const connectionError = status.type === 'error' || status.type === 'closeFailed' || status.type === 'hostKeyChanged';
  useEffect(() => {
    if (!drawerVisible || checkingFingerprint || busy) return;
    const field = formRef.current?.querySelector<HTMLElement>('input[name=host], input[name=password], input[name=privateKey], input[name=storedKeyPassphrase]');
    (field ?? document.querySelector<HTMLElement>(`button[form="connection-form-${id}"]`))?.focus();
  }, [drawerVisible, checkingFingerprint, busy, draftMount, id]);
  useEffect(() => {
    if (!active || (position && terminalHost.current?.closest('.session-pane')?.contains(document.activeElement))) return;
    if (searchInput.current) searchInput.current.focus();
    else if (status.type === 'ready') workspace.current?.focus();
  }, [active, status.type, position]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!desktop || connection.current || busy || checkingFingerprint || selectionLost) return;
    try {
      const fields = new FormData(event.currentTarget);
      const recordLog = fields.has('recordLog');
      const passphrase = needsPassphrase ? String(fields.get('storedKeyPassphrase') ?? '') : undefined;
      if (needsPassphrase && !passphrase) throw new Error('请输入此主机的私钥口令。');
      const next: Connection = host
        ? { type: 'saved', hostId: host.id, address: host, authMethod: host.authMethod, recordLog, passphrase, loadAuth: useStored ? async () => null : credentialLoader(fields, method) }
        : { type: 'manual', address: addressFrom(fields), recordLog, loadAuth: credentialLoader(fields, method) };
      if (selectedJump?.hops.some(h => sameServer(h, next.address))) throw new Error('不能使用目标自身的地址和端口作为跳板。');
      setValidation('');
      void startConnection({ ...next, jump: selectedJump });
    } catch (error) {
      setValidation(errorMessage(error, '请检查连接和认证信息。'));
    }
  }

  const formId = `connection-form-${id}`;
  const connectionDrawer = <DismissibleDrawer className="connection side-drawer" aria-labelledby={`connection-title-${id}`} hidden={!drawerVisible}
    dismiss={dismissConnection} lockOutside={busy}>
      <div className="drawer-header">
        <h2 id={`connection-title-${id}`}>{host ? '主机详情' : '新建 SSH 连接'}</h2>
        <button className="icon-button drawer-close" type="button" aria-label="关闭连接面板" disabled={status.type === 'closing'} onClick={dismissConnection}><Icon name="collapse" size={19} /></button>
      </div>
      <div className="drawer-body">
        <div className="drawer-vault"><Icon name="vault" />本地工作区</div>
        <form id={formId} ref={formRef} onSubmit={submit} onChange={() => setValidation('')}>
          <fieldset className="form-fields" disabled={!desktop || busy}>
            <div className="drawer-section"><h3>地址</h3>
              {host ? <div className="address-entry"><span className="item-icon"><Icon name="server" size={18} /></span><span className="field-display" title={addressLabel(host)}>{addressLabel(host)}</span></div> : <AddressFields initial={previousAddress} />}
            </div>
            {host && <div className="drawer-section"><h3>常规</h3>
              <div className="field-display"><Icon name="server" />{host.name}</div>
              {host.group && <div className="field-display"><Icon name="group" />{host.group}</div>}
              {!!host.tags?.length && <div className="field-display"><Icon name="tag" /><span className="host-tags tags-wrap">{host.tags.map((label) => <span key={label}>{label}</span>)}</span></div>}
              <div className="field-display"><Icon name="terminal" />SSH · {host.username} · 端口 {host.port}</div>
            </div>}
            {host?.proxy ? <div className="drawer-section"><h3>上游代理</h3><bdi>{route} → {host.username}@{addressLabel(host)}</bdi><p className="hint">不允许直连或改用临时跳板。</p></div> : <div className="drawer-section">
              <h3><label htmlFor={`jump-${id}`}>SSH 跳板</label></h3>
              <select className="jump-select" id={`jump-${id}`} value={selectedJump?.sessionId ?? ''} aria-describedby={`jump-note-${id}`}
                onChange={event => setSelectedJump(jumpSessions.find(item => item.sessionId === event.target.value))}>
                {host?.jumpHostId ? <option value="" disabled>选择指定路径的就绪标签</option> : <option value="">直连</option>}
                {selectedJump && selectionLost && <option disabled value={selectedJump.sessionId}>已失效 · {selectedJump.label}</option>}
                {jumpSessions.map(item => <option key={item.sessionId} value={item.sessionId}>标签 {item.number} · {item.label}</option>)}
              </select>
              <p id={`jump-note-${id}`} className={selectionLost ? 'field-error' : 'hint'} role="status">
                {host?.jumpHostId ? <>指定跳板：<bdi>{gateway}</bdi>。{!jumpSessions.length ? '请关闭此面板，先连接指定跳板路径的起点，再依次连接后续主机。' : selectionLost ? '请选择该跳板的一个已就绪标签。' : '请保持该标签连接。'}不允许回退直连。</>
                  : selectionLost ? '跳板会话已失效，请重新选择跳板或手动切换为直连。' : selectedJump ? <><bdi>{selectedJump.label}</bdi>。请保持沿途会话连接。跳板选择仅用于本标签。</> : `可选择已就绪的 SSH 标签，最多 ${maxJumpHosts} 个跳板。`}
              </p>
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
        {status.type === 'hostKeyChanged' && <section className="notice danger" role="alert">
          <h2>连接已阻止</h2>
          <p>已信任的主机密钥与本次连接不符。请先向管理员核实地址和密钥变更；本应用不会覆盖原记录。</p>
          <dl><dt>已信任指纹</dt><dd><code className="fingerprint">{status.expected}</code></dd>
            <dt>本次收到的指纹</dt><dd><code className="fingerprint">{status.actual}</code></dd></dl>
        </section>}
        {(status.type === 'error' || status.type === 'closeFailed') && <p className="notice danger" role="alert">{status.message}</p>}
        {ended && drawerVisible && <p className="notice" role="status">{ended}</p>}
        {reconnect && <p className="hint">将建立新会话，不恢复远端进程或重放输入。需要日志时请重新勾选。</p>}
      </div>
      <div className="drawer-footer">
        <button className="button primary" type="submit" form={formId} disabled={!desktop || busy || selectionLost}>
          {reconnect ? '重试连接' : '连接'}
        </button>
      </div>
  </DismissibleDrawer>;

  const showTransition = !retry && !hasHistory && (connecting || checkingFingerprint || connectionError || status.type === 'cancelled');
  const focused = focusMode && !position && status.type === 'ready';
  const showTools = !focused && !position && !tab.draft && toolsOpen && !monitorExpanded && !showTransition;
  const showMonitor = !focused && monitorOpen && !position;
  const canShowSystem = !focused && hasHistory && !position && !monitorExpanded;
  const showSystem = canShowSystem && systemLayout.visible;
  const monitorHost = (showSystem && sidebar) || (showMonitor && detail);
  return <section className={`session-pane${tab.draft ? ' session-draft' : ''}`} role={tab.draft ? undefined : 'tabpanel'} aria-labelledby={tab.draft ? undefined : `tab-${id}`} id={`panel-${id}`} hidden={!active && !position}
    data-position={position} onFocusCapture={() => { if (position && !active) activate(); }} onPointerDownCapture={() => { if (position && !active) activate(); }}>
    {showSystem && <SystemSidebar layout={systemLayout} content={setSidebar} collapse={() => {
      systemLayout.toggle();
      requestAnimationFrame(() => (expandSystem.current ?? searchInput.current)?.focus());
    }} />}
    {position && <div className="split-heading" data-active={active} onDoubleClick={event => {
      if (!(event.target as HTMLElement).closest('button')) { toggleZoom(); workspace.current?.focus(); }
    }}>
      <small>标签 {tabNumber}</small>
      <strong title={activeAddress && `${activeAddress.username}@${addressLabel(activeAddress)}`}>{tab.alias ?? tab.title}</strong>
      <button type="button" onClick={() => { toggleZoom(); workspace.current?.focus(); }} aria-label={zoomed ? '还原分屏' : '放大当前终端'} title={zoomed ? '还原分屏' : '放大当前终端'}><Icon name="maximize" size={13} />{zoomed && '还原'}</button>
      <button type="button" onClick={exitSplit} title="退出分屏，保留所有连接">退出分屏</button>
    </div>}
    <div className={`session-grid${showMonitor ? ' monitor-open' : ''}${showMonitor && monitorExpanded ? ' monitor-expanded' : ''}${showTools ? ' terminal-tools-open' : ''}`}>
      {tab.draft ? draftMount && createPortal(connectionDrawer, draftMount) : connectionDrawer}
      <section className="terminal-panel" aria-label="SSH 终端" aria-hidden={tab.draft ? true : undefined} onKeyDownCapture={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (terminalKeys && active && !drawerVisible && status.type === 'ready' && terminalHost.current?.contains(event.target as Node)) {
          shortcut(event, position ? toggleZoom : toggleFocus);
          if (event.defaultPrevented) return;
        }
        const action = matchKey(event.nativeEvent, mac, keys);
        if (action === 'clear' && hasHistory && active && !drawerVisible && terminalHost.current?.contains(event.target as Node)) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) workspace.current?.clearBuffer();
          return;
        }
        if (hasHistory && action === 'find' && !(event.target as HTMLElement).closest('input,select,textarea:not(.xterm-helper-textarea),[contenteditable=true]')) {
          event.preventDefault();
          event.stopPropagation();
          openSearch();
          return;
        }
        if (event.key !== 'F6' || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || !sftpButton.current || sftpButton.current.disabled) return;
        event.preventDefault();
        event.stopPropagation();
        sftpButton.current.focus();
      }}>
        {!tab.draft && !showTransition && !retry && <div className="terminal-toolbar">
          {searchOpen ? <div className="terminal-search" role="search" aria-label="终端输出" onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
            event.preventDefault();
            closeSearch();
          }}>
            <label><Icon name="search" size={15} />
              <input ref={searchInput} autoFocus aria-label="查找终端输出" placeholder="查找当前终端" autoComplete="off" spellCheck={false}
                onChange={() => findOutput()} onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  findOutput(event.shiftKey);
                }} />
              <span role="status">{noMatch ? '无匹配' : ''}</span>
            </label>
            <button className="terminal-button previous" type="button" aria-label="上一处" title="上一处（Shift+Enter）" onClick={() => findOutput(true)}><Icon name="chevronDown" /></button>
            <button className="terminal-button" type="button" aria-label="下一处" title="下一处（Enter）" onClick={() => findOutput()}><Icon name="chevronDown" /></button>
            <button className="terminal-button" type="button" aria-label="关闭查找" title="关闭查找（Esc）" onClick={closeSearch}><Icon name="close" /></button>
          </div> : <>
          {canShowSystem && !showSystem && <button ref={expandSystem} className="terminal-button system-toggle" type="button" aria-label="展开系统信息" title="展开系统信息" onClick={systemLayout.toggle}><Icon name="panel" /></button>}
          <span className={`status ${tone(status.type)}`} role="status"><span className="status-dot" />{labels[status.type]}</span>
          <span className="terminal-route" title={route}>{route}</span>
          <div className="terminal-actions">
            {!position && status.type === 'ready' && <button className="terminal-button focus-mode" type="button" aria-label="专注模式" aria-pressed={focused}
              aria-keyshortcuts={terminalKeys ? shortcutName('focus', keys, mac, true) : undefined}
              title={`${focused ? '退出' : '进入'}专注模式${focusKey ? `（${focusKey}）` : ''}`} onClick={toggleFocus}>
              <Icon name={focused ? 'restore' : 'focus'} size={16} />{focused && '退出专注'}
            </button>}
            {canRecover && status.type === 'ready' && <button type="button" className="terminal-button auto-retry" aria-label="自动重连" aria-pressed={automatic}
              title={`${automatic ? '关闭' : '开启'}本标签自动重连 · 仅网络中断时尝试，不恢复进程、日志或命令`}
              onClick={() => { recovery.enabled = !automatic; setAutomatic(!automatic); }}><Icon name="refresh" size={15} /><span>{automatic ? '自动重连开' : '自动重连关'}</span></button>}
            {status.type === 'ready' && !position && <button className="terminal-button" type="button" aria-label="命令输入" title="命令输入与智能补全" onClick={() => commandInput.current?.toggle()}><Icon name="terminal" size={16} /></button>}
            {hasHistory && <button ref={searchButton} className="terminal-button" type="button" aria-label="查找终端输出" aria-keyshortcuts={shortcutName('find', keys, mac, true)}
              title={`查找终端输出${findKey ? `（${findKey}）` : ''}`} onClick={openSearch}><Icon name="search" size={16} /></button>}
            {!host && !tab.jump && !removing && status.type === 'ready' && <button className="terminal-button" type="button" disabled={!saveAsHost}
              title="仅预填地址、端口和用户名，不复制凭据" onClick={() => saveAsHost?.(status.address)}><Icon name="plus" size={15} />另存为主机</button>}
            {host && (!tab.jump || host.jumpHostId) && status.type === 'ready' && <button ref={sftpButton} className="terminal-button" type="button" disabled={!filesAvailable}
              aria-keyshortcuts="Control+Shift+F6" title="打开 SFTP（Ctrl+Shift+F6 聚焦）" onClick={() => openFiles(host)}><Icon name="folder" size={15} />打开 SFTP</button>}
            {!busy && !checkingFingerprint && !removing && <button className="terminal-button reconnect-action" type="button" onClick={() => setReconnect(true)}>重新连接</button>}
            {hasHistory && !busy && !removing && host && useStored && !needsPassphrase && ['closed', 'disconnected', 'error'].includes(status.type) &&
              <button className="terminal-button" type="button" disabled={jumpLost} title={jumpLost ? '跳板已失效，请通过“重新连接”更改跳板。' : '新建会话，不恢复远端进程或日志授权'} onClick={() => connectStored(tab.jump)}>用已存凭据重连</button>}
            {status.type === 'closeFailed' && <button className="terminal-button" type="button" onClick={() => { void closeSession(); }}>重试关闭</button>}
            {!focused && !position && !toolsOpen && <button className="terminal-button" type="button" aria-label="终端侧栏" title="打开终端侧栏" onClick={() => setToolsOpen(true)}><Icon name="panel" /></button>}
          </div>
          </>}
        </div>}
        {logWarning && <div className="terminal-log-warning" role="alert"><span>{logWarning}</span><button className="terminal-button" type="button" onClick={() => setLogWarning('')}>知道了</button></div>}
        {recoveryNotice && <div className="terminal-log-warning" role="status"><span>{recoveryNotice}</span><button type="button" className="terminal-button" onClick={() => setRecoveryNotice('')}>知道了</button></div>}
        <div className="terminal-body" style={{ backgroundColor: terminalOptions(appearance).theme.background }}>
          <div className="terminal-mount" ref={terminalHost} inert={showTransition || !!retry} />
          {showSize && status.type === 'ready' && <span className="terminal-size" role="status">字号 {appearance.size} px</span>}
          {retry && <RecoveryCard key={retry.number} retry={retry} cancel={() => void closeSession()} now={() => recovery.now()} />}
          {ended && !drawerVisible && <p className="terminal-ended" role="status">{ended}</p>}
          {showTransition && activeAddress && <ConnectionTransition id={id} title={host?.name ?? 'SSH 连接'} address={activeAddress}
            status={status} stages={stages} finishedAt={finishedAt} attempt={attempt} active={active} removing={removing} close={tab.pinned ? undefined : closeTab}
            route={route} proxied={!!host?.proxy} jumpLost={jumpLost} retry={() => {
              if (checkingFingerprint && activeAddress) setSessionStatus({ type: 'cancelled', address: activeAddress });
              setReconnect(true);
            }}
            confirm={(fingerprint) => { if (connection.current) void startConnection(connection.current, fingerprint); }} />}
          {hasHistory && connectionError && !retry && !drawerVisible && <div className="terminal-connection-error"><ConnectionError status={status} /></div>}
          {overflow && <div className="input-notice" role="alert">
            <span>输入过大或缓冲已满，本次输入未发送。请等待后分段重试。</span>
            <button type="button" onClick={() => workspace.current?.dismissOverflow()}>知道了</button>
          </div>}
        </div>
        {status.type === 'ready' && !position && <CommandInput ref={commandInput} key={status.id} snippets={snippets}
          send={(text, submit) => active && !!workspace.current?.inputCommand(status.id, text, submit)}
          focusTerminal={() => workspace.current?.focus()} />}
      </section>
      {showTools && <aside className="terminal-tools" aria-label="终端工具">
        <div className="terminal-tools-bar">
          <button className="icon-button" type="button" aria-label="主机监控" title="主机监控" disabled={status.type !== 'ready'} aria-pressed={monitorOpen} onClick={() => setMonitorOpen(!monitorOpen)}><Icon name="monitor" /></button>
          <button className="icon-button" type="button" aria-label="命令片段" title="命令片段" aria-pressed={tool === 'snippets'} onClick={() => setTool('snippets')}><Icon name="snippet" /></button>
          <button className="icon-button" type="button" aria-label="会话详情" title="会话详情" aria-pressed={tool === 'session'} onClick={() => setTool('session')}><Icon name="info" /></button>
          <button className="icon-button tools-dismiss" type="button" aria-label="关闭终端侧栏" title="关闭终端侧栏" onClick={() => setToolsOpen(false)}><Icon name="collapse" /></button>
        </div>
        {tool === 'snippets' ? <TerminalSnippets snippets={snippets} onManage={onManageSnippets}
          onInsert={active && status.type === 'ready' ? command => commandInput.current?.insert(command) : undefined} /> : <div className="terminal-details">
          <h2>会话详情</h2>
          {activeAddress && <p>{activeAddress.username}@{addressLabel(activeAddress)}</p>}
          {tab.jump && <p className="hint">{route}。关闭跳板会同时断开本会话。{host?.jumpHostId ? 'SFTP 需按配置路径单独连接。' : 'SFTP 不沿用临时路由。'}</p>}
          <p className={`status ${tone(status.type)}`} role="status"><span className="status-dot" />{labels[status.type]}</p>
          <p className="hint">{mac ? '⌘C 复制 · ⌘V 粘贴 · Ctrl+C 中断' : 'Ctrl+C 复制选区或中断 · Ctrl+V 粘贴'}</p>
          {status.type === 'ready' && <>
            <p className="hint">{route} · 保活 {keepaliveOptions[status.keepalive]} · 自动重连{automatic ? '开启' : '关闭'}</p>
            {finishedAt !== undefined && <OnlineDuration key={status.id} since={finishedAt} />}
          </>}
          {interruption && <p className="hint">最近网络中断 {interruption}</p>}
          {hasHistory && duration !== undefined && <p className="hint">第 {attempt} 次连接 · 建立耗时 {duration} ms</p>}
          {hasHistory && status.type === 'error' && <p className="hint">会话在就绪后中断。重连前请核对上次操作是否完成，避免重复执行。</p>}
          {hasHistory && <button className="terminal-button" type="button" title="保留光标所在行，不影响远端和会话日志" onClick={() => { if (searchOpen) closeSearch(); workspace.current?.clearBuffer(); }}>清空滚动缓冲</button>}
          {status.type === 'ready' && <button className="terminal-button" type="button" onClick={() => { void closeSession(); }}><Icon name="unlink" />断开连接</button>}
        </div>}
      </aside>}
      {showMonitor && <section className="session-monitor" aria-labelledby={`monitor-title-${id}`}>
        <div className="session-monitor-bar">
          <h2 id={`monitor-title-${id}`}>主机监控</h2>
          <div className="dock-actions">
            <button className="button secondary small" type="button" aria-pressed={monitorExpanded} onClick={() => setMonitorExpanded((value) => !value)}>{monitorExpanded ? '还原监控' : '最大化监控'}</button>
            <button className="button secondary small" type="button" onClick={() => { setMonitorOpen(false); setMonitorExpanded(false); }}>关闭监控</button>
          </div>
        </div>
        <div className="session-monitor-content" ref={setDetail} />
      </section>}
    </div>
    {active && lastSessionId && activeAddress && (showSystem || showMonitor) && <Suspense fallback={
      monitorHost && createPortal(<p className="hint" role="status">正在加载主机监控…</p>, monitorHost)
    }>
      <MonitorPanel key={lastSessionId} sessionId={lastSessionId} connected={status.type === 'ready' && status.id === lastSessionId}
        sidebar={showSystem ? sidebar : null} detail={showMonitor ? detail : null} host={host?.name ?? activeAddress.host}
        address={addressLabel(activeAddress)} jump={tab.jump ? '跳板' : host?.proxy ? '代理' : undefined} openDetail={() => {
          setMonitorOpen(true);
          if (systemLayout.narrow) systemLayout.toggle();
        }} />
    </Suspense>}
  </section>;
}

function ConnectionTransition({ id, title, address, status, stages, finishedAt, attempt, active, removing, close, retry, confirm, route, proxied, jumpLost }: {
  route: string; proxied: boolean; jumpLost: boolean;
  id: string; title: string; address: Address; status: Status; stages: readonly ConnectionStep[];
  finishedAt?: number; attempt: number;
  active: boolean; removing: boolean; close?: () => void; retry: () => void; confirm: (fingerprint: string) => void;
}) {
  const [logsOpen, setLogsOpen] = useState(false);
  const fingerprintHeading = useRef<HTMLHeadingElement>(null);
  const checkingFingerprint = status.type === 'unknownHost';
  useEffect(() => { if (active && checkingFingerprint) fingerprintHeading.current?.focus(); }, [active, checkingFingerprint]);

  const failed = status.type === 'error' || status.type === 'closeFailed' || status.type === 'hostKeyChanged';
  const running = status.type === 'preparing' || status.type === 'connecting';
  const current = stages.at(-1)?.stage ?? 'prepare';
  const terminalStage = current === 'requestPty' || current === 'startShell';
  const currentLabel = running ? `正在${stageLabels[current]}`
    : status.type === 'error' && current !== 'prepare' ? `${stageLabels[current]}失败` : labels[status.type];
  const phaseState = failed ? 'failed' : checkingFingerprint ? 'waiting' : running ? 'running' : 'stopped';
  return <section className="connection-transition" aria-label="SSH 连接进度">
    <div className="connection-summary">
      <div className="connection-heading">
        <span className="connection-host-icon"><Icon name="server" size={23} /></span>
        <div className="connection-endpoint">
          <h3>{title}</h3>
          <p className="connection-target">SSH {addressLabel(address)}{attempt > 1 && ` · 第 ${attempt} 次连接`}</p>
          <p className="connection-target">{route}</p>
        </div>
        <button className="connection-button" type="button" aria-expanded={logsOpen} aria-controls={`connection-log-${id}`}
          onClick={() => setLogsOpen((open) => !open)}>{logsOpen ? '收起日志' : '显示日志'}</button>
      </div>
      <div className="connection-route" data-state={phaseState} data-terminal-stage={terminalStage} aria-hidden="true">
        <span className="connection-route-node" data-current={!terminalStage}>
          <Icon name={checkingFingerprint ? 'fingerprint' : failed && !terminalStage ? 'close' : terminalStage ? 'check' : 'unlink'} size={14} />
        </span>
        <span className="connection-route-line" />
        <span className="connection-route-node" data-current={terminalStage}>
          <Icon name={failed && terminalStage ? 'close' : 'terminal'} size={15} />
        </span>
      </div>
      <p className="connection-phase" data-state={phaseState} role="status">{currentLabel}</p>
      <div className="connection-actions">
        <button className="connection-button" type="button" disabled={!close || removing || status.type === 'closing'} onClick={close}>
          {!close ? '请先取消固定' : status.type === 'closeFailed' ? '重试关闭' : removing ? '正在关闭' : '关闭'}
        </button>
        {((failed && status.type !== 'closeFailed') || status.type === 'cancelled') && <button className="connection-button" type="button" disabled={removing} onClick={retry}>重新连接</button>}
      </div>
      {status.type === 'unknownHost' && <section className="notice warning connection-fingerprint" aria-labelledby={`fingerprint-title-${id}`}>
        <h4 ref={fingerprintHeading} id={`fingerprint-title-${id}`} tabIndex={-1}>确认主机指纹</h4>
        {route !== '直连' && <p><bdi>{route} → {address.username}@{addressLabel(address)}</bdi></p>}
        <p>请通过独立可信的渠道向管理员核对完整指纹，不一致就不要连接。确认前不会验证登录凭据。</p>
        <code className="fingerprint">{status.fingerprint}</code>
        {jumpLost && <p role="alert">原跳板已断开，请重新选择跳板并核对目标指纹。</p>}
        <button className="button primary" type="button" disabled={removing || jumpLost} onClick={() => confirm(status.fingerprint)}>信任并重新连接</button>
        {jumpLost && <button className="button secondary" type="button" disabled={removing} onClick={retry}>重新选择跳板</button>}
      </section>}
      {failed && <ConnectionError status={status} stage={current} proxied={proxied} />}
      <ol id={`connection-log-${id}`} className="connection-log" aria-label="连接阶段" hidden={!logsOpen}>
        {stages.map(({ stage, time }, index) => {
          const previous = index + 1 < stages.length;
          const end = stages[index + 1]?.time ?? finishedAt;
          return <li key={index} data-state={previous ? 'done' : phaseState} aria-current={previous ? undefined : 'step'}>
            <Icon name={previous ? 'check' : failed ? 'close' : checkingFingerprint ? 'fingerprint' : 'clock'} size={15} />
            <span>{stageLabels[stage]}</span><span className="connection-stage-label">{end !== undefined && `${Math.round(end - time)} ms · `}{previous ? '已完成' : running ? '进行中' : labels[status.type]}</span>
          </li>;
        })}
      </ol>
    </div>
  </section>;
}

function ConnectionError({ status, stage, proxied }: { proxied?: boolean; status: Extract<Status, { type: 'error' | 'closeFailed' | 'hostKeyChanged' }>; stage?: ConnectionStep['stage'] }) {
  const proxyFailure = proxied && (stage === 'resolveAddress' || stage === 'connectTcp');
  const interrupted = !stage && status.type === 'error';
  return <div className="connection-error" role="alert">
    <h4><Icon name="info" />{interrupted ? '会话已中断' : status.type === 'hostKeyChanged' ? '连接已阻止' : labels[status.type]}</h4>
    {status.type === 'error' && <p>{proxyFailure ? '请核对代理地址、端口及认证信息，并确认代理能访问目标 SSH 服务。' : stage ? stageAdvice[stage] : '请先核对上次操作是否完成。重新连接不会自动重放输入。'}</p>}
    {status.type === 'hostKeyChanged' ? <>
      <p>请向管理员核实主机密钥变更。OpenShell 不会覆盖已信任的指纹。</p>
      <dl><dt>已信任指纹</dt><dd><code>{status.expected}</code></dd><dt>本次收到的指纹</dt><dd><code>{status.actual}</code></dd></dl>
    </> : <p>{status.message}</p>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
