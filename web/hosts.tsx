import { invoke } from '@tauri-apps/api/core';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DismissibleDrawer } from './drawer';
import { HostTransfer } from './host-transfer-panel';
import { proxyIdentity, staticHost } from './host-transfer';
import { hostKeepalive, keepaliveOptions, readKeepalive, saveHostKeepalive, type Keepalive, timeoutOptions, readSetupTimeout, saveSetupTimeout, type SetupTimeout } from './keepalive';
import { clearDirectory, defaultDirectory, saveDirectory } from './sftp-directory';
import { Icon } from './icons';
import { BadgeDrawer, HostBadge, type useHostPreferences } from './host-preferences';
import { KeychainView, type GeneratedKey } from './vault-tools';
import { AuthMethods, CredentialFields, credentialLoader, type AuthMethod } from './credentials';
import type { Address, Auth, SavedConnection, UpstreamProxy } from './session';

export type HostProfile = Address & { id: string; jumpHostId?: string; proxy?: UpstreamProxy; name: string; group?: string; tags?: string[]; authMethod: AuthMethod; hasStoredCredential: boolean; needsPassphrase?: boolean };
export type LibraryView = 'hosts' | 'keychain' | 'forwarding' | 'snippets' | 'known' | 'logs';
type CredentialAction = { type: 'keep' } | { type: 'clear' } | { type: 'replace'; secret: Auth } | { type: 'generated'; keyId: string };
type SaveResult = { profile: HostProfile; cleanupPending: boolean };

export function addressFrom(fields: FormData): Address {
  const host = String(fields.get('host') ?? '').trim();
  const username = String(fields.get('username') ?? '').trim();
  const port = Number(fields.get('port'));
  if (!host) throw new Error('请输入主机名或 IP 地址。');
  if (!username || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请输入 SSH 用户名和 1–65535 之间的整数端口。');
  }
  return { host, port, username };
}

export function quickAddress(input: string) {
  const value = input.trim().replace(/^ssh:\/\//i, '');
  const match = /^(?:([a-z\d_][a-z\d_.-]{0,254})@)?([^@\s]+)$/i.exec(value);
  if (!match) return;
  const [, username, target] = match;
  const withPort = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(target!);
  const port = withPort ? Number(withPort[2]) : 22;
  const host = staticHost(withPort?.[1] ?? target!);
  if (host && port >= 1 && port <= 65535) return { host, port, username };
}

export function addressLabel({ host, port }: Pick<Address, 'host' | 'port'>) {
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

export const maxJumpHosts = 4;

export function sameServer(a: Pick<Address, 'host' | 'port'>, b: Pick<Address, 'host' | 'port'>) {
  const normalize = (host: string) => host.toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');
  return a.port === b.port && normalize(a.host) === normalize(b.host);
}

export function jumpPath(hosts: HostProfile[], parentId?: string, target?: HostProfile) {
  const path: HostProfile[] = [];
  while (parentId) {
    const parent = hosts.find(h => h.id === parentId);
    if (!parent || path.length >= maxJumpHosts || path.some(h => sameServer(h, parent))
      || (target && (target.id === parent.id || sameServer(target, parent)))) return;
    path.unshift(parent);
    parentId = parent.jumpHostId;
  }
  return path;
}

export function proxyLabel(proxy: UpstreamProxy) {
  return `${proxy.kind === 'http' ? 'HTTP CONNECT' : 'SOCKS5'} · ${proxy.username ? `${proxy.username}@` : ''}${addressLabel(proxy)}`;
}

export function pathLabel(path?: HostProfile[]) {
  return path?.map(h => `${h.proxy ? `${proxyLabel(h.proxy)} → ` : ''}${h.name} · ${h.username}@${addressLabel(h)}`).join(' → ') ?? '跳板不可用';
}

export function errorMessage(error: unknown, fallback: string) {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : fallback;
}

export function AddressFields({ initial }: { initial?: Partial<Address> }) {
  return <>
    <div className="address-fields">
      <label>主机地址<span className="address-entry"><span className="item-icon"><Icon name="server" size={18} /></span><input name="host" required maxLength={255} defaultValue={initial?.host} placeholder="主机名或 IP" spellCheck={false} autoCapitalize="none" /></span></label>
      <label>端口<input type="number" name="port" defaultValue={initial?.port ?? 22} min={1} max={65535} step={1} required /></label>
    </div>
    <label>用户名<input name="username" required maxLength={255} defaultValue={initial?.username} placeholder="SSH 用户名" spellCheck={false} autoCapitalize="none" /></label>
  </>;
}

function groupPaths(name: string) {
  const parts = name.split('/');
  if (parts.some(part => !part || part !== part.trim())) return [name];
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

type EditorState = { type: 'transfer'; profile?: never; move?: { id: string; destination: string } } | { type: 'edit'; profile?: HostProfile; copy?: HostProfile; address?: Address } | { type: 'delete'; profile: HostProfile } | { type: 'badge'; profile: HostProfile };
type HostMenu = { id: string; x: number; y: number; trigger: HTMLElement };

export function useHosts(desktop: boolean) {
  const [hosts, setHosts] = useState<HostProfile[]>([]);
  const [loading, setLoading] = useState(desktop);
  const [loadError, setLoadError] = useState('');
  const pending = useRef(false);
  async function load() {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setLoadError('');
    try {
      setHosts(await invoke<HostProfile[]>('hosts_list'));
    } catch (error) {
      setLoadError(errorMessage(error, '无法读取主机列表。'));
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }
  useEffect(() => { if (desktop) void load(); }, [desktop]);
  return { hosts, setHosts, load, loading, loadError };
}

export type HostList = ReturnType<typeof useHosts>;

export function HostLibrary({ ref, hostList, preferences, desktop, view, navigate, snippets, logs, forwarding, openHost, openFiles, openManual, openHostIds, selectedHostId, slots, connectBatch, connecting, onEditorChange }: {
  ref?: React.Ref<{ newHost: (address?: Address) => void } | null>;
  slots: number;
  connectBatch: (profiles: HostProfile[]) => void;
  preferences: ReturnType<typeof useHostPreferences>;
  hostList: HostList;
  onEditorChange: (open: boolean) => void;
  desktop: boolean;
  view: LibraryView;
  navigate: (view: LibraryView) => void;
  snippets: ReactNode;
  logs: ReactNode;
  forwarding: ReactNode;
  openHost: (profile: HostProfile, intent?: SavedConnection | 'options') => void;
  openFiles: (profile: HostProfile) => void;
  openManual: (initial?: Partial<Address>) => void;
  openHostIds: Set<string>;
  selectedHostId?: string;
  connecting: boolean;
}) {
  const atCapacity = slots <= 0;
  const { hosts, setHosts, load, loading, loadError } = hostList;
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState<string | null>(null);
  const [tag, setTag] = useState('');
  const [list, setList] = useState(false);
  const [scope, setScope] = useState<'all' | 'favorite' | 'recent'>('all');
  const [selection, setSelection] = useState<string>();
  const [hostMenu, setHostMenu] = useState<HostMenu | null>(null);
  const menuPanel = useRef<HTMLDivElement>(null);
  const editorTrigger = useRef<HTMLElement | null>(null);
  const detailActions = useRef<HTMLDivElement>(null);
  const pendingSelection = useRef<number | undefined>(undefined);
  const drag = useRef<{ x: number; y: number; over?: HTMLElement | null } | null>(null);
  const moved = useRef(false);
  function clearDrag() {
    drag.current?.over?.removeAttribute('data-over');
    drag.current = null;
  }
  function moveHost(id: string, destination: string, trigger: HTMLElement) {
    if (!canCreate || openHostIds.has(id)) return;
    openEditor({ type: 'transfer', move: { id, destination } }, trigger);
  }

  useEffect(() => {
    const cancel = () => window.clearTimeout(pendingSelection.current);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('keydown', cancel, true);
    return () => {
      cancel();
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('keydown', cancel, true);
    };
  }, []);

  function openHostMenu(id: string, trigger: HTMLElement, x: number, y: number) {
    if (!desktop || loading || connecting || editor) return;
    setSelection(id);
    setHostMenu({ id, trigger, x, y });
  }

  useLayoutEffect(() => {
    const panel = menuPanel.current;
    if (!hostMenu || !panel) return;
    panel.style.left = `${Math.max(8, Math.min(hostMenu.x, window.innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(hostMenu.y, window.innerHeight - panel.offsetHeight - 8))}px`;
    panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [hostMenu]);

  useEffect(() => {
    if (!hostMenu) return;
    const dismiss = () => setHostMenu(null);
    const outside = (event: PointerEvent) => {
      if (!event.composedPath().includes(menuPanel.current!) && !event.composedPath().includes(hostMenu.trigger)) dismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [hostMenu]);

  function openEditor(next: EditorState, trigger: HTMLElement | null) {
    setHostMenu(null);
    editorTrigger.current = trigger;
    setEditor(next);
    onEditorChange(true);
  }

  function dismissEditor(restoreFocus = true) {
    setEditor(null);
    onEditorChange(false);
    if (restoreFocus) window.requestAnimationFrame(() => editorTrigger.current?.focus());
  }
  const query = search.trim().toLowerCase();
  const groups = new Map<string, { parent: string | null; count: number }>();
  const paths = new Map<string, string[]>();
  for (const host of hosts) {
    if (!host.group) continue;
    const path = groupPaths(host.group);
    paths.set(host.id, path);
    path.forEach((name, i) => groups.set(name, { parent: path[i - 1] ?? null, count: (groups.get(name)?.count ?? 0) + 1 }));
  }
  const currentGroup = group && groups.has(group) ? group : null;
  useEffect(() => { if (group && !currentGroup) setGroup(null); }, [group, currentGroup]);
  const groupColors = Array.from(groups.keys()).sort((a, b) => a.localeCompare(b));
  const children = groupColors.filter(name => groups.get(name)?.parent === currentGroup);
  const trail = currentGroup ? groupPaths(currentGroup) : [];
  function enterGroup(name: string | null) {
    setGroup(name);
    setSelection(undefined);
  }
  const tagChoices = new Map<string, string>();
  for (const host of hosts) for (const label of host.tags ?? []) {
    if (!tagChoices.has(label.toLowerCase())) tagChoices.set(label.toLowerCase(), label);
  }
  const currentTag = tagChoices.has(tag) ? tag : '';
  const favorites = new Set(preferences.favorites);
  const recent = new Map(preferences.recent.map((id, index) => [id, index]));
  const matching = hosts.filter((host) => (!currentGroup || paths.get(host.id)?.includes(currentGroup))
    && (!currentTag || host.tags?.some((label) => label.toLowerCase() === currentTag))
    && [host.name, host.username, addressLabel(host), host.group ?? '', ...(host.tags ?? [])].join(' ').toLowerCase().includes(query));
  const pinned = matching.filter((host) => favorites.has(host.id));
  const latest = matching.filter((host) => recent.has(host.id)).sort((a, b) => recent.get(a.id)! - recent.get(b.id)!);
  const visibleHosts = scope === 'recent' ? latest : scope === 'favorite' ? pinned : [...pinned, ...matching.filter((host) => !favorites.has(host.id))];
  const exactHosts = visibleHosts.filter((host) => [host.name, host.host, addressLabel(host), `${host.username}@${addressLabel(host)}`, `${host.username}@${host.host}`].some((value) => value.toLowerCase() === query));
  const address = quickAddress(search);
  const matchedHost = exactHosts.length === 1 ? exactHosts[0] : visibleHosts.length === 1 && !/[:@/]/.test(query) ? visibleHosts[0] : undefined;
  const ambiguous = exactHosts.length > 1 || (!matchedHost && visibleHosts.length > 1 && !query.includes('@'));
  const activeId = selectedHostId ?? editor?.profile?.id ?? selection;
  const canManage = desktop && !loading && !connecting && !editor;
  const canCreate = canManage && !loadError;
  useImperativeHandle(canCreate ? ref : null, () => ({
    newHost: (address?: Address) => openEditor({ type: 'edit', address }, document.activeElement instanceof HTMLElement ? document.activeElement : null),
  }), [canCreate, onEditorChange]);
  const canConnect = canManage && !atCapacity;
  const menuHost = hostMenu && visibleHosts.find(({ id }) => id === hostMenu.id);
  const chosen = canManage && visibleHosts.find(({ id }) => id === activeId);

  function connectHost(profile: HostProfile, options?: 'options') {
    if (!canConnect) return;
    setHostMenu(null);
    setSelection(profile.id);
    openHost(profile, options);
  }

  function quickConnect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canConnect || !query || ambiguous) return;
    if (matchedHost) { connectHost(matchedHost); return; }
    if (address) openManual(address);
  }

  function saved(result: SaveResult, connection?: SavedConnection | 'options', warning = '') {
    setHosts((current) => current.some(({ id }) => id === result.profile.id)
      ? current.map((profile) => profile.id === result.profile.id ? result.profile : profile)
      : [...current, result.profile]);
    setSelection(result.profile.id);
    dismissEditor(!connection);
    if (connection) openHost(result.profile, connection);
    setNotice('主机已保存。' + (result.cleanupPending ? '旧凭据未能立即清理，应用将在以后重试。' : '') + warning);
  }

  function deleted(id: string, cleanupPending: boolean) {
    preferences.forget(id);
    setHosts((current) => current.filter((profile) => profile.id !== id));
    dismissEditor();
    let message = cleanupPending ? '主机已删除。旧凭据未能立即清理，应用将在以后重试。' : '主机已删除。';
    try { clearDirectory(id); } catch { message += '无法清理本机 SFTP 目录偏好。'; }
    try { saveSetupTimeout('inherit', id); } catch { message += '无法清理本机 SSH 超时偏好。'; }
    try { saveHostKeepalive(id, 'inherit'); } catch { message += '无法清理本机 SSH 保活偏好。'; }
    setNotice(message);
  }

  return <div className="vault-layout">
    <nav className="vault-nav" aria-label="工作区">
      {([
        ['hosts', 'server', '主机'], ['keychain', 'key', '密钥库'], ['forwarding', 'forward', '端口转发'],
        ['snippets', 'snippet', '命令片段'], ['known', 'fingerprint', '已知主机'], ['logs', 'clock', '会话日志'],
      ] as const).map(([id, icon, label]) => <button className="nav-entry" type="button" key={id} title={label} disabled={connecting || !!editor}
        aria-current={view === id ? 'page' : undefined} onClick={() => { setHostMenu(null); navigate(id); }}><Icon name={icon} /><span>{label}</span></button>)}
    </nav>
    {view === 'hosts' ? <section className="host-library vault-workspace" aria-labelledby="host-library-title" data-drawer={!!editor || connecting || !!chosen} data-details={!!chosen}>
      <form className="library-search" onSubmit={quickConnect}>
        <input type="search" aria-label="查找主机或输入 SSH 地址" autoComplete="off" spellCheck={false} placeholder="查找主机，或输入 user@hostname…" value={search} onChange={(event) => setSearch(event.target.value)} />
        <button type="submit" disabled={!canConnect || !query || ambiguous || (!matchedHost && !address)}>连接</button>
      </form>
      <div className="workspace-toolbar">
        <button className="tool-button tool-primary" type="button" disabled={!canCreate} onClick={(event) => openEditor({ type: 'edit' }, event.currentTarget)}><Icon name="plus" />新建主机</button>
        <button className="tool-button" type="button" disabled={!canConnect} onClick={() => openManual()}><Icon name="terminal" />临时连接</button>
        <div className="toolbar-end">
          {tagChoices.size > 0 && <label className="tag-filter"><Icon name="tag" /><select aria-label="按主机标签筛选" value={currentTag} onChange={(event) => setTag(event.target.value)}>
            <option value="">全部标签</option>
            {[...tagChoices].sort(([, a], [, b]) => a.localeCompare(b)).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>}
          <button className="icon-button" type="button" aria-label="刷新主机" title="刷新主机" disabled={!desktop || loading} onClick={() => { void load(); }}><Icon name="refresh" /></button>
          <button className="icon-button" type="button" aria-label="网格视图" title="网格视图" aria-pressed={!list} onClick={() => setList(false)}><Icon name="grid" /></button>
          <button className="icon-button" type="button" aria-label="列表视图" title="列表视图" aria-pressed={list} onClick={() => setList(true)}><Icon name="list" /></button>
        </div>
      </div>
      <div className="library-content">
        {currentGroup && <nav className="breadcrumb" aria-label="分组路径">
          <button type="button" onClick={() => enterGroup(null)}>全部主机</button>
          {trail.map((name, index) => <span key={name}><Icon name="chevronRight" size={12} />
            {name === currentGroup ? <span aria-current="page">{name.slice(index ? trail[index - 1]!.length + 1 : 0)}</span>
              : <button type="button" data-group-path={name} onClick={() => enterGroup(name)}>{name.split('/').at(-1)}</button>}
          </span>)}
        </nav>}
        <div className="host-scopes" role="group" aria-label="主机范围">
          {([['all', '全部', matching.length], ['favorite', '收藏', pinned.length], ['recent', '最近连接', latest.length]] as const).map(([key, label, count]) =>
            <button type="button" key={key} aria-label={label} aria-pressed={scope === key} onClick={() => { setScope(key); setSelection(undefined); }}>
              {key !== 'all' && <Icon name={key === 'favorite' ? 'star' : 'clock'} size={14} />}{label}<small>{count}</small>
            </button>)}
          <button type="button" disabled={!canManage || !!loadError} onClick={(event) => openEditor({ type: 'transfer' }, event.currentTarget)}>导入与管理</button>
          {scope === 'recent' && preferences.recent.length > 0 && <button type="button" className="clear-recent" onClick={preferences.clearRecent}>清空最近记录</button>}
        </div>
        {preferences.unsaved && <p className="field-error" role="alert">本机无法保存主机偏好，本次更改仅在当前窗口有效。</p>}
        {scope === 'all' && !query && !currentTag && children.length > 0 && <section className="item-section" aria-labelledby="host-groups-title">
          <h2 className="section-title" id="host-groups-title">{currentGroup ? '子分组' : '分组'}</h2>
          <ul className={`item-grid ${list ? 'item-list' : ''}`}>
            {children.map((name) => <li className="item-card" key={name}>
              <button className="item-target" type="button" data-group-path={name} title={name} onClick={() => enterGroup(name)}>
                <span className="item-icon"><Icon name="group" size={22} /></span><span className="item-copy"><strong>{currentGroup ? name.slice(currentGroup.length + 1) : name}</strong><small>{groups.get(name)!.count} 台主机</small></span>
              </button>
            </li>)}
          </ul>
        </section>}
        <h1 className="section-title" id="host-library-title">主机</h1>
        {atCapacity && <p className="hint">已打开 16 个标签，请先关闭一个标签。</p>}
        {loading && <p className="hint" role="status">正在加载主机…</p>}
        {loadError && <p className="field-error" role="alert">{loadError}</p>}
        {notice && <p className="library-notice" role="status">{notice}</p>}
        {!address && !visibleHosts.length && /[:@/]/.test(query) && <p className="field-error" role="status">请输入 user@host 或 ssh://user@[IPv6]:端口，端口为 1–65535。不要包含密码、命令或路径。</p>}
        {!loading && !loadError && !visibleHosts.length && <div className="workspace-empty">
          <span className="item-icon"><Icon name={query ? 'search' : 'server'} size={22} /></span>
          <h2>{query || currentTag || currentGroup ? '没有匹配的主机' : scope === 'favorite' ? '还没有收藏主机' : scope === 'recent' ? '暂无最近连接' : '还没有主机'}</h2>
          <p>{!desktop ? '请打开 OpenShell 桌面应用连接 SSH。' : currentTag || query || currentGroup ? '请调整搜索条件或切换主机范围。' : scope === 'favorite' ? '点击主机卡片上的星标，即可收藏并置顶。' : scope === 'recent' ? (preferences.rememberRecent ? '已保存主机成功连接 SSH 后会显示在这里。' : '最近连接记录已暂停，可在应用设置的「隐私」中开启。') : '新建主机后，选中即可连接终端或打开 SFTP。'}</p>
        </div>}
        <ul className={`item-grid ${list ? 'item-list' : ''}`}>
          {visibleHosts.map((profile) => {
            const selected = activeId === profile.id;
            const menuOpen = hostMenu?.id === profile.id;
            return <li key={profile.id} className={`item-card host-card${selected ? ' card-selected' : ''}${menuOpen ? ' menu-open' : ''}`} onContextMenu={(event) => {
              if (!canManage) return;
              event.preventDefault();
              const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.item-target');
              if (trigger) openHostMenu(profile.id, trigger, event.clientX, event.clientY);
            }}>
              <button className="item-target" type="button" disabled={!canManage} title="选中查看操作，双击连接，拖到分组移动" aria-label={`主机 ${profile.name}`} aria-pressed={selected}
                data-movable={canCreate && !openHostIds.has(profile.id)}
                onPointerDown={event => {
                  if (event.button !== 0 || !event.isPrimary) return;
                  moved.current = false;
                  if (event.pointerType === 'touch' || !canCreate || openHostIds.has(profile.id)) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  drag.current = { x: event.clientX, y: event.clientY };
                }}
                onPointerMove={event => {
                  const start = drag.current;
                  if (!start || !event.isPrimary || !(event.buttons & 1)) return;
                  if (!moved.current && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
                  moved.current = true;
                  event.currentTarget.dataset.moving = '';
                  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-group-path]');
                  start.over?.removeAttribute('data-over');
                  start.over = target?.dataset.groupPath !== profile.group ? target : null;
                  start.over?.setAttribute('data-over', '');
                }}
                onPointerUp={event => {
                  const target = drag.current?.over;
                  clearDrag();
                  if (target?.dataset.groupPath && target.contains(document.elementFromPoint(event.clientX, event.clientY))) {
                    moveHost(profile.id, target.dataset.groupPath, event.currentTarget);
                  }
                }}
                onLostPointerCapture={event => { delete event.currentTarget.dataset.moving; clearDrag(); }}
                onPointerCancel={clearDrag}
                onClick={(event) => {
                  if (event.detail && moved.current) return;
                  setHostMenu(null);
                  if (event.detail === 0) {
                    setSelection(profile.id);
                    window.requestAnimationFrame(() => detailActions.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
                  } else if (event.detail === 1) {
                    // Keep the second click on the same card before the grid reflows.
                    pendingSelection.current = window.setTimeout(() => setSelection(profile.id), 300);
                  }
                }} onDoubleClick={() => { if (!moved.current) connectHost(profile); }} onKeyDown={(event) => {
                  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                  event.preventDefault();
                  const { left, bottom } = event.currentTarget.getBoundingClientRect();
                  openHostMenu(profile.id, event.currentTarget, left, bottom + 4);
                }}>
                <HostBadge badge={preferences.badges[profile.id]} groupColor={profile.group ? groupColors.indexOf(profile.group) % 5 : undefined} />
                <span className="item-copy"><strong title={profile.name}>{profile.name}</strong><small title={`${profile.username}@${addressLabel(profile)}`}>{profile.jumpHostId ? '经跳板' : profile.proxy ? '经代理' : 'SSH'} · {profile.username}@{profile.port === 22 ? profile.host : addressLabel(profile)}</small>
                  {!!profile.tags?.length && <span className="host-tags" title={profile.tags.join('、')}>{profile.tags.map((label) => <span key={label}>{label}</span>)}</span>}
                </span>
              </button>
              <div className="card-menu">
                <button className="icon-button host-star" type="button" aria-label={`收藏 ${profile.name}`} aria-pressed={favorites.has(profile.id)}
                  title={favorites.has(profile.id) ? '取消收藏' : '收藏并置顶'} disabled={!canManage} onClick={() => preferences.toggle(profile.id)}><Icon name="star" /></button>
                <button className="icon-button" type="button" title="主机操作" aria-label={`${profile.name} 的操作`} aria-haspopup="menu" aria-expanded={menuOpen}
                  disabled={!canManage} onClick={(event) => {
                    if (menuOpen) { setHostMenu(null); return; }
                    const { left, bottom } = event.currentTarget.getBoundingClientRect();
                    openHostMenu(profile.id, event.currentTarget, left, bottom + 4);
                  }}><Icon name="ellipsis" /></button>
              </div>
            </li>;
          })}
        </ul>
        {hostMenu && menuHost && canManage && createPortal(<div className="menu-popover host-context-menu" role="menu" aria-label={`${menuHost.name} 的操作`} ref={menuPanel}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== hostMenu.trigger) setHostMenu(null); }} onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              hostMenu.trigger.focus();
              setHostMenu(null);
            } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
              event.preventDefault();
              const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length;
              items[next]?.focus();
            }
          }}>
          <button type="button" role="menuitem" disabled={!canConnect} onClick={() => connectHost(menuHost)}><Icon name="terminal" />连接</button>
          <button type="button" role="menuitem" onClick={() => { setHostMenu(null); openFiles(menuHost); }}><Icon name="folder" />打开 SFTP</button>
          <button type="button" role="menuitem" disabled={!canConnect} onClick={() => connectHost(menuHost, 'options')}><Icon name="info" />连接选项</button>
          <div role="separator" />
          <button type="button" role="menuitem" onClick={() => openEditor({ type: 'edit', copy: menuHost }, hostMenu.trigger)}><Icon name="copy" />复制主机</button>
          <button type="button" role="menuitem" onClick={async () => {
            setHostMenu(null);
            try {
              await navigator.clipboard.writeText(`${menuHost.username}@${addressLabel(menuHost)}`);
              setNotice('已复制连接地址。');
            } catch { setNotice('无法写入剪贴板，请在主机详情中手动复制。'); }
          }}><Icon name="copy" />复制连接地址</button>
          <button type="button" role="menuitem" onClick={() => openEditor({ type: 'badge', profile: menuHost }, hostMenu.trigger)}><Icon name="grid" />主机图标</button>
          <button type="button" role="menuitem" disabled={!canCreate || openHostIds.has(menuHost.id)} onClick={() => moveHost(menuHost.id, '', hostMenu.trigger)}><Icon name="group" />移动到分组</button>
          <button type="button" role="menuitem" disabled={openHostIds.has(menuHost.id)} onClick={() => openEditor({ type: 'edit', profile: menuHost }, hostMenu.trigger)}><Icon name="pencil" />编辑主机</button>
          <button type="button" role="menuitem" disabled={openHostIds.has(menuHost.id)} onClick={() => openEditor({ type: 'delete', profile: menuHost }, hostMenu.trigger)}><Icon name="trash" />删除主机</button>
        </div>, document.body)}
      </div>
      {chosen ? <aside className="side-drawer host-summary" aria-label="主机详情" onKeyDown={event => {
        if (event.key === 'Escape') setSelection(undefined);
      }}>
        <div className="drawer-header">
          <h2>主机详情</h2>
          <button type="button" className="icon-button" aria-label="编辑主机" disabled={openHostIds.has(chosen.id)} onClick={event => openEditor({ type: 'edit', profile: chosen }, event.currentTarget)}><Icon name="pencil" /></button>
          <button type="button" className="icon-button" aria-label="更多主机操作" aria-haspopup="menu" aria-expanded={hostMenu?.id === chosen.id} onClick={event => {
            if (hostMenu) { setHostMenu(null); return; }
            const { left, bottom } = event.currentTarget.getBoundingClientRect();
            openHostMenu(chosen.id, event.currentTarget, left, bottom + 4);
          }}><Icon name="ellipsis" /></button>
          <button type="button" className="icon-button" aria-label="关闭主机详情" onClick={() => setSelection(undefined)}><Icon name="collapse" /></button>
        </div>
        <div className="drawer-body">
          <div className="drawer-section"><h3>{chosen.name}</h3><span>连接地址</span><bdi>{chosen.username}@{addressLabel(chosen)}</bdi></div>
          <div className="drawer-section"><h3>常规</h3><span>分组</span>{chosen.group || '未分组'}<span>标签</span>{chosen.tags?.join('、') || '无标签'}</div>
          {chosen.proxy && <div className="drawer-section"><h3>上游代理</h3><bdi>{pathLabel([chosen])}</bdi><span>SSH 和 SFTP 均经此代理，不回退直连。</span></div>}
          {chosen.jumpHostId && <div className="drawer-section"><h3>SSH 跳板</h3><bdi>{pathLabel(jumpPath(hosts, chosen.jumpHostId, chosen)?.concat(chosen))}</bdi><span>请从起点依次连接跳板，再连接终端或 SFTP。</span></div>}
          <div className="drawer-section"><h3>SSH 凭据</h3>{chosen.authMethod === 'password' ? '密码' : '私钥'}<span>{chosen.needsPassphrase ? '连接时输入口令' : chosen.hasStoredCredential ? '已保存到系统凭据库' : '连接时输入'}</span></div>
        </div>
        <div className="drawer-footer host-detail-actions" role="group" aria-label={`${chosen.name} 的连接操作`} ref={detailActions}>
          <button className="button primary small" type="button" disabled={!canConnect} onClick={() => connectHost(chosen)}><Icon name="terminal" />连接终端</button>
          <button className="button secondary small" type="button" onClick={() => openFiles(chosen)}><Icon name="folder" />打开 SFTP</button>
        </div>
      </aside> : <div className="host-action-bar"><Icon name="terminal" />选中主机查看操作，双击连接</div>}
    </section> : view === 'snippets' ? snippets : view === 'keychain' ? <KeychainView hosts={hosts} desktop={desktop} addressLabel={addressLabel} editHost={(profile) => {
      if (editor || loading || loadError) return;
      if (!openHostIds.has(profile.id)) openEditor({ type: 'edit', profile }, document.activeElement instanceof HTMLElement ? document.activeElement : null);
      else setNotice('请先关闭此主机的连接标签，再编辑凭据。');
    }} /> : view === 'known' ? <KnownHosts desktop={desktop} /> : view === 'logs' ? logs : forwarding}
    {notice && view === 'keychain' && <p className="vault-feedback" role="status">{notice}</p>}
    {editor && <datalist id="host-group-paths">{groupColors.map(name => <option key={name} value={name} />)}</datalist>}
    {editor?.type === 'transfer' ? <HostTransfer hosts={hosts} openHostIds={openHostIds} move={editor.move}
      preferences={preferences} currentGroup={currentGroup} paths={paths} slots={slots} connect={connectBatch}
      update={(profiles) => setHosts((current) => {
        const merged = new Map(current.map((profile) => [profile.id, profile]));
        for (const profile of profiles) merged.set(profile.id, profile);
        return [...merged.values()];
      })}
      dismiss={(message) => { if (message) setNotice(message); dismissEditor(); }} />
      : editor?.type === 'badge' ? <BadgeDrawer name={editor.profile.name} value={preferences.badges[editor.profile.id]}
      groupColor={editor.profile.group ? groupColors.indexOf(editor.profile.group) % 5 : undefined} close={() => dismissEditor()}
      save={(badge) => { preferences.setBadge(editor.profile.id, badge); dismissEditor(); }} />
      : editor && <HostEditor editor={editor} hosts={hosts} defaultGroup={currentGroup} atCapacity={atCapacity} dismiss={() => dismissEditor()} saved={saved} deleted={deleted} />}
  </div>;
}

type KnownHost = { endpoint: string; fingerprint: string };

function KnownHosts({ desktop }: { desktop: boolean }) {
  const [records, setRecords] = useState<KnownHost[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(desktop);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true);
    setError('');
    try { setRecords(await invoke<KnownHost[]>('known_hosts_list')); }
    catch (reason) { setError(errorMessage(reason, '无法读取已知主机。')); }
    finally { setLoading(false); }
  }
  useEffect(() => { if (desktop) void load(); }, [desktop]);
  const query = search.trim().toLowerCase();
  const visible = records.filter(({ endpoint, fingerprint }) => `${endpoint} ${fingerprint}`.toLowerCase().includes(query));
  return <section className="vault-workspace" aria-labelledby="known-hosts-title">
    <div className="workspace-toolbar">
      <h1 className="section-title" id="known-hosts-title">已知主机</h1>
      <div className="toolbar-end">
        <label className="known-search"><Icon name="search" /><input type="search" aria-label="搜索已知主机" placeholder="搜索主机或指纹" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <button type="button" className="icon-button" aria-label="刷新已知主机" title="刷新已知主机" disabled={!desktop || loading} onClick={() => { void load(); }}><Icon name="refresh" /></button>
      </div>
    </div>
    <div className="library-content">
      {loading && <p className="hint" role="status">正在读取主机指纹…</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
      {!loading && !error && !visible.length && <div className="workspace-empty">
        <span className="item-icon"><Icon name="fingerprint" size={22} /></span>
        <h2>{query ? '没有匹配的主机指纹' : '还没有已知主机'}</h2>
        <p>{desktop ? '首次连接时核对并确认的 SSH 指纹会显示在这里。' : '请在桌面应用中查看已信任的指纹。'}</p>
      </div>}
      <ul className="known-list">{!error && visible.map(({ endpoint, fingerprint }) => <li className="item-card" key={endpoint}>
        <span className="item-icon"><Icon name="fingerprint" size={21} /></span><div><strong>{endpoint}</strong><code>{fingerprint}</code></div>
      </li>)}</ul>
    </div>
  </section>;
}

function HostEditor({ editor, hosts, defaultGroup, atCapacity, dismiss, saved, deleted }: {
  hosts: HostProfile[];
  editor: Exclude<EditorState, { type: 'badge' | 'transfer' }>;
  defaultGroup: string | null;
  atCapacity: boolean;
  dismiss: () => void;
  saved: (result: SaveResult, connection?: SavedConnection | 'options', warning?: string) => void;
  deleted: (id: string, cleanupPending: boolean) => void;
}) {
  const profile = editor.profile;
  const creating = editor.type === 'edit' && !profile;
  const copy = editor.type === 'edit' ? editor.copy : undefined;
  const prefill = editor.type === 'edit' ? editor.address : undefined;
  const initial: Partial<HostProfile> | undefined = profile ?? copy ?? prefill;
  const [addressName, setAddressName] = useState(copy?.host ?? prefill?.host ?? '');
  const originalName = copy ? `${copy.name.slice(0, 115)} 副本` : profile?.name;
  const [customName, setCustomName] = useState(originalName);
  const [jumpHostId, setJumpHostId] = useState(initial?.jumpHostId ?? '');
  const [proxy, setProxyProfile] = useState(initial?.proxy ?? null);
  const [passwordChanged, setPasswordChanged] = useState(false);
  function setProxy(next: UpstreamProxy | null) {
    if (proxyIdentity(next ?? undefined) !== proxyKey) setPasswordChanged(false);
    setProxyProfile(next);
  }
  const proxyKey = proxyIdentity(proxy ?? undefined);
  const sameProxy = proxyKey === proxyIdentity(profile?.proxy);
  const dependents = profile ? hosts.filter(h => h.jumpHostId === profile.id) : [];
  const gateways = hosts.flatMap(h => {
    const path = jumpPath(hosts, h.id);
    return path && !path.some(item => item.id === profile?.id) ? [{ id: h.id, path }] : [];
  });
  const gateway = gateways.find(h => h.id === jumpHostId);
  const [method, setMethod] = useState<AuthMethod>(initial?.authMethod ?? 'password');
  const [fieldsChanged, setFieldsChanged] = useState(false);
  const [originalTimeout] = useState(() => profile ? readSetupTimeout(profile.id) : undefined);
  const [setupTimeout, setSetupTimeout] = useState<SetupTimeout | 'inherit'>(originalTimeout ?? 'inherit');
  const timeoutChanged = setupTimeout !== (originalTimeout ?? 'inherit');
  const [originalInterval] = useState(() => profile ? hostKeepalive(profile.id) : undefined);
  const [interval, setIntervalChoice] = useState<Keepalive | 'inherit'>(originalInterval ?? 'inherit');
  const [originalDirectory, setOriginalDirectory] = useState('');
  const [directoryInput, setDirectoryInput] = useState<string>();
  const [directoryReady, setDirectoryReady] = useState(!profile);
  useEffect(() => {
    if (!profile || editor.type !== 'edit') return;
    void defaultDirectory(profile, jumpPath(hosts, profile.jumpHostId, profile)).then(path => {
      setOriginalDirectory(path ?? '');
      setDirectoryReady(true);
    });
  }, [profile, editor.type, hosts]);
  const [credential, setCredential] = useState<CredentialAction['type']>(profile?.hasStoredCredential ? 'keep' : 'clear');
  const [sameEndpoint, setSameEndpoint] = useState(true);
  const [busy, setBusy] = useState(false);
  const [keys, setKeys] = useState<GeneratedKey[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState('');
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const editorForm = useRef<HTMLFormElement>(null);
  const canKeep = sameEndpoint && method === profile?.authMethod;
  const sameDirectoryTarget = sameProxy && sameEndpoint && jumpHostId === (profile?.jumpHostId ?? '');
  const directory = directoryInput ?? (sameDirectoryTarget ? originalDirectory : '');
  const directoryChanged = directory !== originalDirectory || (!!profile && !sameDirectoryTarget && !!directory);
  const intervalChanged = interval !== (originalInterval ?? 'inherit');
  const [keyId, setKeyId] = useState('');
  const selectedKey = keys.find((key) => key.id === keyId);

  useEffect(() => {
    const element = dialog.current;
    if (!element) { editorForm.current?.querySelector('input')?.focus(); return; }
    element.showModal();
    return () => { element.close(); };
  }, []);

  async function loadKeys() {
    setKeysLoading(true);
    setKeysError('');
    try { setKeys(await invoke<GeneratedKey[]>('keys_list')); }
    catch (reason) { setKeysError(errorMessage(reason, '无法读取独立密钥。')); }
    finally { setKeysLoading(false); }
  }
  useEffect(() => { if (credential === 'generated') void loadKeys(); }, [credential]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const connect = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'connect';
    if (busy || (connect && atCapacity) || (editor.type === 'delete' && dependents.length)) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (editor.type === 'delete') {
        const { cleanupPending } = await invoke<{ cleanupPending: boolean }>('hosts_delete', { id: editor.profile.id });
        deleted(editor.profile.id, cleanupPending);
        return;
      }
      const address = addressFrom(fields);
      const proxyPassword = proxy?.username ? String(fields.get('proxyPassword') ?? '') : '';
      if (proxy) {
        if (jumpHostId) throw new Error('上游代理和 SSH 跳板不能同时指定。');
        const normalized = staticHost(proxy.host);
        if (!normalized) throw new Error('请输入代理主机名或 IP，不含协议、账号和端口。');
        if (/^[\d.]+$/.test(normalized) && (normalized.split('.').length !== 4 || normalized.split('.').some(part => Number(part) > 255 || String(Number(part)) !== part))) {
          throw new Error('请使用标准的四段 IPv4 代理地址。');
        }
        if (sameServer({ host: normalized, port: proxy.port }, { host: staticHost(address.host) ?? address.host, port: address.port })) {
          throw new Error('代理与目标不能使用同一地址和端口。');
        }
        if (proxy.username) {
          const bytes = new TextEncoder();
          if (/[:\p{Cc}]/u.test(proxy.username) || bytes.encode(proxy.username).length > 255) throw new Error('代理用户名不能包含冒号、控制字符或超过 255 字节。');
          if (!sameProxy && !proxyPassword) throw new Error('请在高级设置中输入代理密码。');
          if (/\p{Cc}/u.test(proxyPassword) || bytes.encode(proxyPassword).length > 255) throw new Error('代理密码不能包含控制字符或超过 255 字节。');
        }
      }
      if (jumpHostId && !gateway) throw new Error('指定的跳板不可用，请在高级设置中重新选择。');
      if (gateway?.path[0]?.proxy && sameServer(gateway.path[0].proxy, address)) throw new Error('跳板的上游代理与目标不能使用同一地址和端口。');
      if (gateway?.path.some(h => sameServer(h, address))) {
        throw new Error('不能使用目标自身的地址和端口作为跳板。');
      }
      if (dependents.length && (!sameProxy || !sameEndpoint || method !== profile?.authMethod || jumpHostId !== (profile?.jumpHostId ?? ''))) {
        throw new Error('此主机正被用作跳板，请先解除引用再更改连接身份或路由。');
      }
      if (directoryChanged && directory && (!directory.startsWith('/') || directory.includes('\0'))) {
        throw new Error('SFTP 默认目录请填写以 / 开头的绝对路径，或留空使用主目录。');
      }
      const name = creating ? customName?.trim() || address.host : String(fields.get('name') ?? '').trim();
      if (!name) throw new Error('请输入便于辨识的主机名称。');
      if (profile && credential === 'keep' && (!canKeep || address.host !== profile.host || address.port !== profile.port || address.username !== profile.username)) {
        throw new Error('连接身份已变更，请明确选择移除或替换旧凭据。');
      }
      if (credential === 'generated' && (method !== 'privateKey' || !selectedKey)) {
        throw new Error('请选择一把已生成的密钥。');
      }
      const file = fields.get('privateKey');
      const hasTemporaryInput = fields.get('password') || fields.get('passphrase') || (file instanceof File && file.name);
      const temporaryAuth = connect && credential === 'clear' && hasTemporaryInput ? await credentialLoader(fields, method)() : null;
      const action: CredentialAction = credential === 'replace'
        ? { type: 'replace', secret: await credentialLoader(fields, method)() }
        : credential === 'generated' ? { type: 'generated', keyId } : { type: credential };
      const result = await invoke<SaveResult>('hosts_save', {
        request: { id: profile?.id ?? null, jumpHostId: jumpHostId || null, name, group: String(fields.get('group') ?? '').trim() || null,
          proxy, ...(profile?.proxy && !proxy && { clearProxy: true }), ...(proxyPassword && { proxyPassword }),
          tags: String(fields.get('tags') ?? '').split(/[,，]/).map((label) => label.trim()).filter(Boolean), ...address, authMethod: method, credential: action },
      });
      const savedHost = result.profile;
      const failed: string[] = [];
      if (timeoutChanged) {
        try { saveSetupTimeout(setupTimeout, savedHost.id); }
        catch { failed.push('SSH 连接超时'); }
      }
      if (intervalChanged) {
        try { saveHostKeepalive(savedHost.id, interval); }
        catch { failed.push('SSH 保活间隔'); }
      }
      if (directoryChanged) {
        try { await saveDirectory(savedHost, jumpPath(hosts, savedHost.jumpHostId, savedHost), directory); }
        catch { failed.push('SFTP 默认目录'); }
      }
      if (failed.length) {
        saved(result, undefined, `本机未能保存${failed.join('、')}，请重新编辑。${connect ? '未发起连接。' : ''}`);
        return;
      }
      const passphrase = savedHost.needsPassphrase ? String(fields.get('storedKeyPassphrase') ?? '') || undefined : undefined;
      if (!connect) { saved(result); return; }
      const prompt = savedHost.hasStoredCredential ? savedHost.needsPassphrase && !passphrase : !temporaryAuth;
      saved(result, prompt ? 'options' : {
        type: 'saved', address: savedHost, hostId: savedHost.id, authMethod: savedHost.authMethod, recordLog: false,
        loadAuth: async () => savedHost.hasStoredCredential ? null : temporaryAuth, passphrase,
      });
    } catch (reason) {
      setError(errorMessage(reason, '无法更新主机资料，请重试。'));
      setBusy(false);
    }
  }

  const title = editor.type === 'delete' ? '删除主机' : profile ? '编辑主机' : '新建主机';
  const heading = <h2 id="host-dialog-title">{title}</h2>;
  const discard = useRef<HTMLDialogElement>(null);
  const dirty = passwordChanged || proxyKey !== proxyIdentity(initial?.proxy) || jumpHostId !== (initial?.jumpHostId ?? '') || timeoutChanged || intervalChanged || directoryChanged || fieldsChanged || method !== (initial?.authMethod ?? 'password') || credential !== (profile?.hasStoredCredential ? 'keep' : 'clear');
  function requestClose() {
    if (busy) return;
    if (dirty) discard.current?.showModal();
    else dismiss();
  }
  const pending = busy || !directoryReady || (credential === 'generated' && (keysLoading || !!keysError || !selectedKey));
  const form = <form id="host-editor-form" ref={editorForm} onSubmit={(event) => { void save(event); }} onChange={(event) => {
      if (creating && event.target instanceof HTMLInputElement && event.target.name === 'host') {
        setAddressName(event.target.value.trim());
      }
      const fields = new FormData(event.currentTarget);
      const same = String(fields.get('host') ?? '').trim() === (initial?.host ?? '')
        && Number(fields.get('port')) === (initial?.port ?? 22) && String(fields.get('username') ?? '').trim() === (initial?.username ?? '');
      setSameEndpoint(same);
      const key = fields.get('privateKey');
      setFieldsChanged(!same || fields.get('name') !== (originalName ?? '')
        || fields.get('group') !== ((initial ? initial.group : defaultGroup) ?? '')
        || fields.get('tags') !== (initial?.tags ?? []).join('，')
        || !!fields.get('password') || !!fields.get('passphrase') || (key instanceof File && !!key.name));
    }}>
      <div className={editor.type === 'delete' ? undefined : 'drawer-body'}>
        {editor.type === 'delete' ? dependents.length ? <p role="alert">此主机被用作跳板，请先解除以下主机的引用：{dependents.map(h => h.name).join('、')}。</p> : <p>删除「{editor.profile.name}」的主机记录及其已保存的凭据？已信任的主机指纹不会随记录删除。</p> : <>
          <div className="drawer-vault"><Icon name="vault" />本地工作区</div>
          <fieldset className="form-fields" disabled={busy}>
            <div className="drawer-section"><h3>地址</h3><AddressFields initial={initial} /></div>
            <div className="drawer-section"><h3>常规</h3>
              <label>名称<input name="name" maxLength={120} required={!creating} value={customName ?? addressName}
                placeholder={creating ? '默认使用主机地址' : '例如：开发服务器'} onChange={(event) => setCustomName(event.target.value)}
                onBlur={() => { if (creating && !customName?.trim()) setCustomName(undefined); }} /></label>
              <label>分组<input name="group" list="host-group-paths" maxLength={80} defaultValue={initial ? initial.group : defaultGroup ?? undefined} placeholder="例如：生产环境/华东" /></label>
              <label>标签<input name="tags" maxLength={512} defaultValue={initial?.tags?.join('，')} placeholder="例如：生产，数据库" aria-describedby="host-tags-hint" /></label>
              <p className="hint" id="host-tags-hint">用逗号分隔，最多 12 个标签，每个最多 32 个字符。</p>
            </div>
            <div className="drawer-section"><h3>SSH 凭据</h3>
              <AuthMethods value={method} change={(next) => { setMethod(next); if (next !== 'privateKey' && credential === 'generated') setCredential('replace'); }} />
              <fieldset className="credential-options">
                <legend>凭据存储</legend>
                {profile?.hasStoredCredential && <label><input type="radio" name="credential" checked={credential === 'keep'} disabled={!canKeep} onChange={() => setCredential('keep')} />保留已保存的凭据</label>}
                <label><input type="radio" name="credential" checked={credential === 'clear'} onChange={() => setCredential('clear')} />{creating ? '仅用于本次连接，不保存' : profile?.hasStoredCredential ? '移除旧凭据，以后连接时输入' : '不保存，连接时输入'}</label>
                <label><input type="radio" name="credential" checked={credential === 'replace'} onChange={() => setCredential('replace')} />{profile?.hasStoredCredential ? '替换为新凭据' : '将凭据保存到系统凭据库'}</label>
                {method === 'privateKey' && <label><input type="radio" name="credential" checked={credential === 'generated'} onChange={() => setCredential('generated')} />使用已生成的密钥</label>}
                {profile?.hasStoredCredential && !canKeep && <p className="hint">连接身份已变更，请明确选择移除或替换旧凭据。</p>}
              </fieldset>
              {(credential === 'replace' || (creating && credential === 'clear')) && <CredentialFields key={method} method={method} required={credential === 'replace'} />}
              {credential === 'generated' && <>
                <label>独立密钥<select required disabled={keysLoading || !!keysError} value={keyId} onChange={(event) => setKeyId(event.target.value)}>
                  <option value="" disabled>{keysLoading ? '正在读取…' : '选择一把密钥'}</option>
                  {keys.map((key) => <option key={key.id} value={key.id}>{key.label} · {key.fingerprint}</option>)}
                </select></label>
                {creating && selectedKey?.encrypted && !selectedKey.hasSavedPassphrase && <label>私钥口令<input name="storedKeyPassphrase" type="password" maxLength={256} autoComplete="off" placeholder="仅用于本次连接" /></label>}
                {keysError ? <><p className="field-error" role="alert">{keysError}</p><button type="button" className="tool-button" onClick={() => { void loadKeys(); }}>重新读取密钥</button></>
                  : <p className="hint">{!keysLoading && !keys.length ? '请先在密钥库中生成密钥。' : '保存后，本主机在系统凭据库中持有独立副本。'}</p>}
              </>}
            </div>
            <details className="drawer-section host-advanced" open={copy?.proxy?.username ? true : undefined}>
              <summary>高级设置</summary>
              {copy?.proxy?.username && <p className="hint">副本需重新输入代理密码。</p>}
              <label>保存 SSH 跳板<select value={jumpHostId} disabled={!!dependents.length || !!proxy} onChange={e => setJumpHostId(e.target.value)}>
                <option value="">{proxy ? '不指定（已配置代理）' : '不指定（默认直连）'}</option>
                {jumpHostId && !gateway && <option disabled value={jumpHostId}>跳板不可用</option>}
                {gateways.map(h => <option key={h.id} value={h.id}>{pathLabel(h.path)}</option>)}
              </select></label>
              <p className="hint">{dependents.length ? `作为 ${dependents.length} 台主机的跳板，需先解除引用才能更改身份或路由。` : jumpHostId ? 'SSH 和 SFTP 仅能经完整路径匹配的已就绪标签连接。批量直连和导出不可用。复制档案保留此限制。' : `最多 ${maxJumpHosts} 个跳板。连接目标前请从起点依次连接跳板。`}</p>
              <label>上游代理<select value={proxy?.kind ?? ''} disabled={!!dependents.length || !!jumpHostId} onChange={event => {
                const kind = event.target.value as UpstreamProxy['kind'] | '';
                setProxy(kind ? { host: '', port: kind === 'http' ? 8080 : 1080, ...proxy, kind } : null);
              }}>
                <option value="">不使用代理</option><option value="socks5">SOCKS5</option><option value="http">HTTP CONNECT</option>
              </select></label>
              {proxy && <>
                <div className="address-fields">
                  <label>代理地址<input required maxLength={255} spellCheck={false} autoCapitalize="none" placeholder="代理主机名或 IP" disabled={!!dependents.length}
                    value={proxy.host} onChange={event => setProxy({ ...proxy, host: event.target.value.trim() })} /></label>
                  <label>代理端口<input type="number" required min={1} max={65535} step={1} disabled={!!dependents.length}
                    value={proxy.port || ''} onChange={event => setProxy({ ...proxy, port: Number(event.target.value) })} /></label>
                </div>
                <label>代理用户名<input autoComplete="off" maxLength={255} spellCheck={false} autoCapitalize="none" placeholder="留空不使用认证" disabled={!!dependents.length}
                  value={proxy.username ?? ''} onChange={event => setProxy(event.target.value ? { ...proxy, username: event.target.value } : { kind: proxy.kind, host: proxy.host, port: proxy.port })} /></label>
                {proxy.username && <label>代理密码<input key={proxyKey} type="password" name="proxyPassword" onChange={event => setPasswordChanged(!!event.target.value)} autoComplete="new-password" required={!sameProxy}
                  placeholder={sameProxy ? '留空保留原密码' : '请输入代理密码'} /></label>}
                <p className="hint">代理密码仅保存到系统凭据库，移除用户名会清除密码。HTTP Basic 和 SOCKS5 代理认证链路未加密，请仅使用可信网络。</p>
                <p className="hint">SSH 和 SFTP 均经代理，不回退直连。不能另选跳板、批量直连或导出。复制档案不复制密码。</p>
              </>}
              {profile?.proxy && !proxy && <p className="hint">保存后将移除代理及其凭据。{!jumpHostId && '此主机将改为直连。'}</p>}
              <label>SSH 连接超时<select value={setupTimeout} onChange={event => setSetupTimeout(event.target.value as SetupTimeout | 'inherit')}>
                <option value="inherit">继承全局 · {timeoutOptions[readSetupTimeout() ?? 'standard']}</option>
                {Object.entries(timeoutOptions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select></label>
              <p className="hint">限制单次 SSH 建连总时间，不影响已连接会话或 SFTP。</p>
              <label>SSH 保活间隔<select value={interval} onChange={event => setIntervalChoice(event.target.value as Keepalive | 'inherit')}>
                <option value="inherit">继承全局 · {keepaliveOptions[readKeepalive()]}</option>
                {Object.entries(keepaliveOptions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select></label>
              <p className="hint">仅影响此主机的新 SSH 终端，不改变 SFTP 保活。</p>
              <label>SFTP 默认目录<input value={directory} disabled={!directoryReady} placeholder="留空使用远端主目录" spellCheck={false} onChange={event => setDirectoryInput(event.target.value)} /></label>
              <p className="hint">填写绝对路径，例如 /var/log。下次连接 SFTP 时打开，无法访问则返回主目录。</p>
              {profile && !sameDirectoryTarget && originalDirectory && <p className="hint">连接身份已更改，原默认目录不会自动沿用。</p>}
              <p className="hint">超时、保活和默认目录仅保存在本机，不随主机导出或复制。</p>
            </details>
          </fieldset>
        </>}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {editor.type === 'delete' ? <div className="dialog-actions">
        <button className="button secondary" type="button" onClick={dismiss} disabled={busy}>取消</button>
        <button className="button destructive" type="submit" disabled={busy || !!dependents.length}>{busy ? '正在删除…' : '删除主机'}</button>
      </div> : <div className="drawer-footer">
        <p className="hint">{atCapacity ? '标签已满，仍可保存主机。' : '连接前将保存主机，临时凭据不会保存。'}</p>
        <button className="button primary" type="submit" value="connect" disabled={pending || atCapacity}>连接</button>
      </div>}
    </form>;

  if (editor.type === 'delete') return <dialog className="host-dialog" ref={dialog} aria-labelledby="host-dialog-title" onCancel={(event) => {
    event.preventDefault();
    if (!busy) dismiss();
  }}>{heading}{form}</dialog>;

  return <DismissibleDrawer className="side-drawer host-editor" aria-labelledby="host-dialog-title" dismiss={requestClose} lockOutside={busy}>
    <div className="drawer-header">
      {heading}
      <button className="button primary small" type="submit" form="host-editor-form" disabled={(!creating && !dirty) || pending}>{busy ? '正在保存…' : '保存'}</button>
      <button type="button" className="icon-button drawer-close" aria-label="关闭主机面板" disabled={busy} onClick={requestClose}><Icon name="collapse" size={19} /></button>
    </div>
    {form}
    <dialog className="host-dialog" ref={discard} aria-labelledby="discard-host-title" onKeyDown={event => event.stopPropagation()}>
      <h2 id="discard-host-title">放弃未保存的更改？</h2>
      <p>放弃后，本次输入的主机信息和凭据将丢失。</p>
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => discard.current?.close()}>继续编辑</button>
        <button type="button" className="button destructive" onClick={dismiss}>放弃更改</button>
      </div>
    </dialog>
  </DismissibleDrawer>;
}
