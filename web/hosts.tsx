import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AuthMethods, CredentialFields, credentialLoader, type AuthMethod } from './credentials';
import type { Address, Auth } from './session';

export type HostProfile = Address & { id: string; name: string; authMethod: AuthMethod; hasStoredCredential: boolean };
type CredentialAction = { type: 'keep' } | { type: 'clear' } | { type: 'replace'; secret: Auth };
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

export function addressLabel({ host, port }: Address) {
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

export function errorMessage(error: unknown, fallback: string) {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : fallback;
}

export function AddressFields({ initial }: { initial?: Address }) {
  return <>
    <div className="address-fields">
      <label>主机地址<input name="host" required maxLength={255} defaultValue={initial?.host} placeholder="主机名或 IP" spellCheck={false} autoCapitalize="none" /></label>
      <label>端口<input type="number" name="port" defaultValue={initial?.port ?? 22} min={1} max={65535} step={1} required /></label>
    </div>
    <label>用户名<input name="username" required maxLength={255} defaultValue={initial?.username} placeholder="SSH 用户名" spellCheck={false} autoCapitalize="none" /></label>
  </>;
}

type EditorState = { type: 'edit'; profile?: HostProfile } | { type: 'delete'; profile: HostProfile };

export function HostLibrary({ desktop, openHost, openManual, openHostIds, atCapacity }: {
  desktop: boolean;
  openHost: (profile: HostProfile) => void;
  openManual: () => void;
  openHostIds: Set<string>;
  atCapacity: boolean;
}) {
  const [hosts, setHosts] = useState<HostProfile[]>([]);
  const [loading, setLoading] = useState(desktop);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<EditorState | null>(null);

  async function load() {
    setLoading(true);
    setLoadError('');
    try {
      setHosts(await invoke<HostProfile[]>('hosts_list'));
    } catch (error) {
      setLoadError(errorMessage(error, '无法读取主机列表。'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { if (desktop) void load(); }, [desktop]);

  function saved(result: SaveResult) {
    setHosts((current) => current.some(({ id }) => id === result.profile.id)
      ? current.map((profile) => profile.id === result.profile.id ? result.profile : profile)
      : [...current, result.profile]);
    setEditor(null);
    setNotice(result.cleanupPending ? '主机已保存。旧凭据未能立即清理，应用将在以后重试。' : '主机已保存。');
  }

  function deleted(id: string, cleanupPending: boolean) {
    setHosts((current) => current.filter((profile) => profile.id !== id));
    setEditor(null);
    setNotice(cleanupPending ? '主机已删除。旧凭据未能立即清理，应用将在以后重试。' : '主机已删除。');
  }

  return <aside className="host-library" aria-labelledby="host-library-title">
    <div className="library-heading"><div><p className="eyebrow">工作区</p><h2 id="host-library-title">主机</h2></div>
      <button className="button secondary small" type="button" disabled={!desktop || loading || !!loadError} onClick={() => setEditor({ type: 'edit' })}>新建主机</button>
    </div>
    <button className="button primary action library-connect" type="button" disabled={!desktop || atCapacity} onClick={openManual}>临时连接 <span aria-hidden="true">＋</span></button>
    {atCapacity && <p className="hint">已打开 16 个标签，请先关闭一个标签。</p>}
    {desktop && <div className="library-list-heading"><p className="library-label">已保存的主机</p>
      {!loadError && <button className="button secondary small" type="button" disabled={loading} onClick={() => { void load(); }}>刷新</button>}
    </div>}
    {loading && <p className="hint" role="status">正在加载主机…</p>}
    {loadError && <><p className="field-error" role="alert">{loadError}</p><button className="button secondary small" type="button" onClick={() => { void load(); }}>重新加载</button></>}
    {desktop && !loading && !loadError && !hosts.length && <p className="hint">还没有保存的主机。</p>}
    {notice && <p className="library-notice" role="status">{notice}</p>}
    <ul className="host-list">
      {hosts.map((profile) => {
        const inUse = openHostIds.has(profile.id);
        return <li key={profile.id} className="host-card">
          <button className="host-target" type="button" disabled={loading || atCapacity} onClick={() => openHost(profile)} aria-label={`连接 ${profile.name}`}>
            <strong>{profile.name}</strong><span>{profile.username}@{addressLabel(profile)}</span>
          </button>
          <div className="host-actions">
            <span>{profile.hasStoredCredential ? '有已存凭据' : '需输入凭据'}</span>
            <button type="button" disabled={loading || inUse} title={inUse ? '请先关闭此主机的连接标签' : undefined} aria-label={`编辑 ${profile.name}`} onClick={() => setEditor({ type: 'edit', profile })}>编辑</button>
            <button type="button" disabled={loading || inUse} title={inUse ? '请先关闭此主机的连接标签' : undefined} aria-label={`删除 ${profile.name}`} onClick={() => setEditor({ type: 'delete', profile })}>删除</button>
          </div>
        </li>;
      })}
    </ul>
    {editor && <HostEditor editor={editor} dismiss={() => setEditor(null)} saved={saved} deleted={deleted} />}
  </aside>;
}

function HostEditor({ editor, dismiss, saved, deleted }: {
  editor: EditorState;
  dismiss: () => void;
  saved: (result: SaveResult) => void;
  deleted: (id: string, cleanupPending: boolean) => void;
}) {
  const profile = editor.profile;
  const [method, setMethod] = useState<AuthMethod>(profile?.authMethod ?? 'password');
  const [credential, setCredential] = useState<CredentialAction['type']>(profile?.hasStoredCredential ? 'keep' : 'clear');
  const [sameEndpoint, setSameEndpoint] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const canKeep = sameEndpoint && method === profile?.authMethod;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { element.close(); };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (editor.type === 'delete') {
        const { cleanupPending } = await invoke<{ cleanupPending: boolean }>('hosts_delete', { id: editor.profile.id });
        deleted(editor.profile.id, cleanupPending);
        return;
      }
      const name = String(fields.get('name') ?? '').trim();
      if (!name) throw new Error('请输入便于辨识的主机名称。');
      const address = addressFrom(fields);
      if (profile && credential === 'keep' && (!canKeep || address.host !== profile.host || address.port !== profile.port || address.username !== profile.username)) {
        throw new Error('连接身份已变更，请明确选择移除或替换旧凭据。');
      }
      const action: CredentialAction = credential === 'replace'
        ? { type: 'replace', secret: await credentialLoader(fields, method)() }
        : { type: credential };
      saved(await invoke<SaveResult>('hosts_save', {
        request: { id: profile?.id ?? null, name, ...address, authMethod: method, credential: action },
      }));
    } catch (reason) {
      setError(errorMessage(reason, '无法更新主机资料，请重试。'));
      setBusy(false);
    }
  }

  return <dialog className="host-dialog" ref={dialog} aria-labelledby="host-dialog-title" onCancel={(event) => {
    event.preventDefault();
    if (!busy) dismiss();
  }}>
    <h2 id="host-dialog-title">{editor.type === 'delete' ? '删除主机' : profile ? '编辑主机' : '新建主机'}</h2>
    <form onSubmit={(event) => { void save(event); }} onChange={(event) => {
      if (!profile?.hasStoredCredential) return;
      const fields = new FormData(event.currentTarget);
      setSameEndpoint(String(fields.get('host') ?? '').trim() === profile.host
        && Number(fields.get('port')) === profile.port && String(fields.get('username') ?? '').trim() === profile.username);
    }}>
      {editor.type === 'delete' ? <p>删除「{editor.profile.name}」的主机记录及其已保存的凭据？已信任的主机指纹不会随记录删除。</p> :
        <fieldset className="form-fields" disabled={busy}>
          <label>名称<input name="name" maxLength={120} required defaultValue={profile?.name} placeholder="例如：开发服务器" /></label>
          <AddressFields initial={profile} />
          <AuthMethods value={method} change={setMethod} />
          <fieldset className="credential-options">
            <legend>凭据存储</legend>
            {profile?.hasStoredCredential && <label><input type="radio" name="credential" checked={credential === 'keep'} disabled={!canKeep} onChange={() => setCredential('keep')} />保留已保存的凭据</label>}
            <label><input type="radio" name="credential" checked={credential === 'clear'} onChange={() => setCredential('clear')} />{profile?.hasStoredCredential ? '移除旧凭据，以后连接时输入' : '不保存，连接时输入'}</label>
            <label><input type="radio" name="credential" checked={credential === 'replace'} onChange={() => setCredential('replace')} />{profile?.hasStoredCredential ? '替换为新凭据' : '将凭据保存到系统凭据库'}</label>
            {profile?.hasStoredCredential && !canKeep && <p className="hint">连接身份已变更，请明确选择移除或替换旧凭据。</p>}
          </fieldset>
          {credential === 'replace' && <CredentialFields key={method} method={method} />}
        </fieldset>
      }
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" type="button" onClick={dismiss} disabled={busy}>取消</button>
        <button className={`button ${editor.type === 'delete' ? 'destructive' : 'primary'}`} type="submit" disabled={busy}>
          {editor.type === 'delete' ? busy ? '正在删除…' : '删除主机' : busy ? '正在保存…' : '保存主机'}
        </button>
      </div>
    </form>
  </dialog>;
}
