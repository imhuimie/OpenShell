import { Channel, invoke } from '@tauri-apps/api/core';
import { useEffect, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from 'react';
import { CredentialFields, credentialLoader } from './credentials';
import { addressLabel, errorMessage, type HostProfile } from './hosts';
import { Icon } from './icons';
import type { Auth } from './session';

type Entry = { name: string; kind: 'directory' | 'file' | 'other'; size: number | null };
type Directory = { path: string; entries: Entry[]; truncated: boolean };
type ConnectResult =
  | { type: 'ready'; directory: Directory }
  | { type: 'unknownHost'; fingerprint: string }
  | { type: 'hostKeyChanged'; expected: string; actual: string };
type Credentials = { loadAuth: () => Promise<Auth | null>; passphrase?: string };
type State =
  | { type: 'idle' | 'connecting' | 'ready' | 'closing' | 'cancelled' | 'disconnected' }
  | { type: 'error' | 'closeFailed'; message: string }
  | (Extract<ConnectResult, { type: 'unknownHost' }> & { credentials: Credentials })
  | Extract<ConnectResult, { type: 'hostKeyChanged' }>;
type Attempt = { id: string; phase: 'connecting' | 'ready' | 'closing' | 'closeFailed'; issued: boolean };
type Progress = { received: number; total: number | null };
type Transfer = { id: string; name: string; progress: Progress | null; cancelling: boolean; cancelError?: string };
type TransferResult = { type: 'saved' | 'cancelled' };
type TransferOutcome = TransferResult['type'] | 'error';

export type SftpWorkspaceHandle = { open: (host: HostProfile) => void };

const labels: Record<State['type'], string> = {
  idle: '未连接', connecting: '正在连接…', ready: '已连接', closing: '正在关闭…', closeFailed: '关闭失败',
  cancelled: '已取消连接', disconnected: '已断开', error: '连接失败', unknownHost: '等待核对指纹', hostKeyChanged: '主机密钥已变更',
};
const entryKinds: Record<Entry['kind'], string> = { directory: '文件夹', file: '文件', other: '其他' };
const transferLabels: Record<TransferOutcome, string> = { saved: '已保存', cancelled: '已取消下载', error: '下载失败' };
const closedConnection = 'SFTP 连接已关闭。';
const bytes = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'byte' });

function remoteChild(path: string, name: string) {
  return `${path.endsWith('/') ? path : `${path}/`}${name}`;
}

export function SftpWorkspace({ active, desktop, openHosts, ref }: {
  active: boolean; desktop: boolean; openHosts: () => void; ref: Ref<SftpWorkspaceHandle>;
}) {
  const [host, setHost] = useState<HostProfile>();
  const [nextHost, setNextHost] = useState<HostProfile>();
  const [status, setStatus] = useState<State>({ type: 'idle' });
  const [directory, setDirectory] = useState<Directory>();
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState('');
  const [transfer, setTransfer] = useState<Transfer>();
  const [result, setResult] = useState<{ name: string; type: TransferOutcome; message?: string }>();
  const [secretVersion, setSecretVersion] = useState(0);
  const attempt = useRef<Attempt | null>(null);
  const pendingList = useRef<symbol | null>(null);
  const pendingTransfer = useRef<Transfer | null>(null);
  const fingerprintHeading = useRef<HTMLHeadingElement>(null);
  const hostHeading = useRef<HTMLHeadingElement>(null);
  const connectForm = useRef<HTMLFormElement>(null);

  useEffect(() => () => {
    const current = attempt.current;
    attempt.current = null;
    if (current?.issued) void invoke('sftp_disconnect', { id: current.id }).catch(() => {});
  }, []);

  function selectHost(profile: HostProfile) {
    setHost(profile);
    setNextHost(undefined);
    setStatus({ type: 'idle' });
    setDirectory(undefined);
    setListError('');
    setResult(undefined);
    setSecretVersion((value) => value + 1);
    window.requestAnimationFrame(() => {
      const heading = hostHeading.current;
      if (heading && !heading.closest('[hidden]')) heading.focus();
    });
  }

  useImperativeHandle(ref, () => ({
    open(profile) {
      if (host?.id === profile.id && host.host === profile.host && host.port === profile.port && host.username === profile.username
        && host.authMethod === profile.authMethod) {
        if (!attempt.current && status.type !== 'unknownHost' && profile !== host) selectHost(profile);
        else setNextHost(undefined);
      } else if (attempt.current || status.type === 'unknownHost') setNextHost(profile);
      else selectHost(profile);
    },
  }));

  useEffect(() => {
    if (active && status.type === 'unknownHost' && !nextHost) fingerprintHeading.current?.focus();
  }, [active, status.type, nextHost]);

  async function connect(profile: HostProfile, credentials: Credentials, confirmedFingerprint: string | null = null) {
    if (attempt.current) return;
    const current: Attempt = { id: crypto.randomUUID(), phase: 'connecting', issued: false };
    attempt.current = current;
    setStatus({ type: 'connecting' });
    setResult(undefined);
    const isCurrent = () => attempt.current === current && current.phase === 'connecting';
    try {
      const auth = await credentials.loadAuth();
      if (!isCurrent()) return;
      const { id: hostId, host, port, username, authMethod } = profile;
      current.issued = true;
      const reply = await invoke<ConnectResult>('sftp_connect', {
        id: current.id, request: { hostId, host, port, username, authMethod, auth, passphrase: credentials.passphrase, confirmedFingerprint },
      });
      if (!isCurrent()) {
        if (reply.type === 'ready') void invoke('sftp_disconnect', { id: current.id }).catch(() => {});
        return;
      }
      if (reply.type === 'ready') {
        current.phase = 'ready';
        setDirectory(reply.directory);
        setSecretVersion((value) => value + 1);
        setStatus({ type: 'ready' });
      } else {
        attempt.current = null;
        if (reply.type === 'unknownHost') setStatus({ ...reply, credentials });
        else {
          setSecretVersion((value) => value + 1);
          setStatus(reply);
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      attempt.current = null;
      setStatus({ type: 'error', message: errorMessage(error, '无法连接 SFTP，请重试。') });
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!desktop || !host || attempt.current || nextHost || status.type === 'unknownHost') return;
    try {
      const fields = new FormData(event.currentTarget);
      const passphrase = host.hasStoredCredential && host.needsPassphrase ? String(fields.get('storedKeyPassphrase') ?? '') : undefined;
      if (host.needsPassphrase && host.hasStoredCredential && !passphrase) throw new Error('请输入此主机的私钥口令。');
      const loadAuth = host.hasStoredCredential ? async () => null : credentialLoader(fields, host.authMethod);
      void connect(host, { loadAuth, passphrase });
    } catch (error) {
      setStatus({ type: 'error', message: errorMessage(error, '请检查认证信息。') });
    }
  }

  async function disconnect(replacement?: HostProfile) {
    const current = attempt.current;
    if (pendingTransfer.current || current?.phase === 'closing') return;
    if (!current) {
      if (replacement) selectHost(replacement);
      return;
    }
    const wasConnecting = current.phase === 'connecting';
    current.phase = 'closing';
    pendingList.current = null;
    setListing(false);
    setListError('');
    setDirectory(undefined);
    setStatus({ type: 'closing' });
    try {
      if (current.issued) await invoke('sftp_disconnect', { id: current.id });
      if (attempt.current !== current) return;
      attempt.current = null;
      if (replacement) selectHost(replacement);
      else {
        setSecretVersion((value) => value + 1);
        setStatus({ type: wasConnecting ? 'cancelled' : 'disconnected' });
      }
    } catch (error) {
      if (attempt.current !== current) return;
      current.phase = 'closeFailed';
      setStatus({ type: 'closeFailed', message: errorMessage(error, '无法断开 SFTP，请重试。') });
    }
  }

  function connectionLost(current: Attempt) {
    attempt.current = null;
    setDirectory(undefined);
    setStatus({ type: 'error', message: closedConnection });
    void invoke('sftp_disconnect', { id: current.id }).catch(() => {});
  }

  async function list(path: string) {
    const current = attempt.current;
    if (current?.phase !== 'ready' || pendingList.current || pendingTransfer.current) return;
    const request = Symbol();
    pendingList.current = request;
    setListing(true);
    setListError('');
    try {
      const reply = await invoke<Directory>('sftp_list', { id: current.id, path });
      if (pendingList.current === request) setDirectory(reply);
    } catch (error) {
      if (pendingList.current !== request) return;
      if (error === closedConnection) connectionLost(current);
      else setListError(errorMessage(error, '无法读取目录，请重试。'));
    } finally {
      if (pendingList.current === request) {
        pendingList.current = null;
        setListing(false);
      }
    }
  }

  async function download(entry: Entry) {
    const current = attempt.current;
    if (current?.phase !== 'ready' || !directory || pendingList.current || pendingTransfer.current) return;
    const task: Transfer = { id: crypto.randomUUID(), name: entry.name, progress: null, cancelling: false };
    pendingTransfer.current = task;
    setTransfer({ ...task });
    setResult(undefined);
    try {
      const onProgress = new Channel<Progress>((progress) => {
        if (attempt.current !== current || pendingTransfer.current !== task) return;
        task.progress = progress;
        setTransfer({ ...task });
      });
      const { type } = await invoke<TransferResult>('sftp_download', {
        id: current.id, transferId: task.id, path: remoteChild(directory.path, entry.name), onProgress,
      });
      if (attempt.current === current) setResult({ name: entry.name, type });
    } catch (error) {
      if (attempt.current !== current) return;
      if (error === closedConnection) connectionLost(current);
      else setResult({ name: entry.name, type: 'error', message: errorMessage(error, '未能保存文件，请重试。') });
    } finally {
      if (pendingTransfer.current === task) {
        pendingTransfer.current = null;
        setTransfer(undefined);
      }
    }
  }

  async function cancelDownload() {
    const current = attempt.current;
    const task = pendingTransfer.current;
    if (current?.phase !== 'ready' || !task?.progress || task.cancelling) return;
    task.cancelling = true;
    task.cancelError = undefined;
    setTransfer({ ...task });
    try { await invoke('sftp_cancel_download', { id: current.id, transferId: task.id }); }
    catch (error) {
      if (attempt.current !== current || pendingTransfer.current !== task) return;
      task.cancelling = false;
      task.cancelError = errorMessage(error, '无法取消下载，请重试。');
      setTransfer({ ...task });
    }
  }

  const busy = ['connecting', 'ready', 'closing', 'closeFailed'].includes(status.type);
  const directoryBusy = listing || !!transfer;
  const entries = directory?.entries ?? [];
  return <section className="vault-workspace sftp-workspace" role="tabpanel" id="panel-sftp" aria-labelledby="tab-sftp" hidden={!active}>
    <div className="workspace-toolbar sftp-toolbar"><h1 className="section-title">SFTP 文件</h1>
      {host && <span className="status" role="status"><span className="status-dot" />{labels[status.type]}</span>}
      <div className="toolbar-end">
        {host && busy && <button className="tool-button" type="button" disabled={status.type === 'closing' || !!transfer}
          onClick={() => { void disconnect(); }}>{status.type === 'ready' ? '断开连接' : status.type === 'closeFailed' ? '重试关闭' : '取消连接'}</button>}
        {desktop && <button className="tool-button" type="button" onClick={openHosts}><Icon name="server" />选择主机</button>}
      </div>
    </div>
    <div className="library-content sftp-content">
      {!host ? <div className="workspace-empty">
        <span className="item-icon"><Icon name="folder" size={22} /></span><h2>{desktop ? '选择已保存的主机' : '在桌面应用中使用 SFTP'}</h2>
        <p>{desktop ? '从主机列表打开「文件」，无需先建立 SSH 终端连接。' : '请打开 OpenShell 桌面应用以连接主机、浏览文件和下载。'}</p>
      </div> : <>
        <header className="sftp-host">
          <h2 ref={hostHeading} tabIndex={-1}><bdi>{host.name}</bdi></h2><p><bdi>{host.username}@{addressLabel(host)}</bdi></p>
        </header>
        {nextHost && <section className="notice warning" aria-labelledby="sftp-switch-title">
          <h2 id="sftp-switch-title">切换到 {nextHost.name}</h2>
          <p>{transfer ? '当前下载尚未结束。请等待下载完成，或先取消下载。' : '切换将关闭当前主机的 SFTP 连接或连接请求。'}</p>
          <div className="notice-actions">
            <button className="button primary" type="button" disabled={!!transfer || status.type === 'closing'} onClick={() => { void disconnect(nextHost); }}>确认切换</button>
            <button className="button secondary" type="button" disabled={status.type === 'closing'} onClick={() => {
              setNextHost(undefined);
              hostHeading.current?.focus();
            }}>留在当前主机</button>
          </div>
        </section>}
        <form className="drawer-section sftp-connection" key={`${host.id}-${secretVersion}`} ref={connectForm} onSubmit={submit} hidden={busy || !!nextHost || status.type === 'unknownHost'}>
          <fieldset className="form-fields">
            <legend className="section-title">SFTP 凭据</legend>
            <p className="auth-description">认证方式：{host.authMethod === 'password' ? '密码' : '私钥'}</p>
            {host.hasStoredCredential ? <p className="auth-description">将使用系统凭据库中的凭据。</p> : <CredentialFields method={host.authMethod} />}
            {host.hasStoredCredential && host.needsPassphrase && <label>私钥口令<input name="storedKeyPassphrase" type="password" autoComplete="off" required maxLength={256} placeholder="输入此次连接的口令" /></label>}
            {(!host.hasStoredCredential || host.needsPassphrase) && <p className="hint">此处输入的凭据仅用于本次连接。</p>}
          </fieldset>
          <button className="button primary" type="submit">{status.type === 'idle' ? '连接 SFTP' : '重新连接 SFTP'}</button>
        </form>
        {status.type === 'unknownHost' && !nextHost && <section className="notice warning" aria-labelledby="sftp-fingerprint-title">
          <h2 id="sftp-fingerprint-title" ref={fingerprintHeading} tabIndex={-1}>确认主机指纹</h2>
          <p>首次连接 <bdi>{addressLabel(host)}</bdi>。请通过独立可信的渠道核对完整指纹，不一致就不要连接。</p>
          <code className="fingerprint">{status.fingerprint}</code>
          <div className="notice-actions">
            <button className="button primary" type="button" onClick={() => { void connect(host, status.credentials, status.fingerprint); }}>信任并重新连接</button>
            <button className="button secondary" type="button" onClick={() => {
              setSecretVersion((value) => value + 1);
              setStatus({ type: 'cancelled' });
              window.requestAnimationFrame(() => connectForm.current?.querySelector<HTMLElement>('input, button[type=submit]')?.focus());
            }}>取消</button>
          </div>
        </section>}
        {status.type === 'hostKeyChanged' && <section className="notice danger" role="alert">
          <h2>连接已阻止</h2>
          <p><bdi>{addressLabel(host)}</bdi> 的主机密钥已变更。请向管理员核实，本应用不会覆盖已信任的指纹。</p>
          <dl><dt>已信任指纹</dt><dd><code className="fingerprint">{status.expected}</code></dd>
            <dt>本次收到的指纹</dt><dd><code className="fingerprint">{status.actual}</code></dd></dl>
        </section>}
        {(status.type === 'error' || status.type === 'closeFailed') && <p className="notice danger" role="alert">{status.message}</p>}
        {transfer && <section className="notice sftp-transfer" aria-labelledby="sftp-transfer-name">
          <h2 id="sftp-transfer-name"><bdi>{transfer.name}</bdi></h2>
          <p role="status">{transfer.cancelling ? '正在取消下载…' : !transfer.progress ? '正在等待选择保存位置。' : '正在下载…'}</p>
          {transfer.progress && <>
            <progress aria-label={`下载 ${transfer.name}`} max={transfer.progress.total || 1}
              value={transfer.progress.total === null ? undefined : transfer.progress.total === 0 ? 1 : Math.min(transfer.progress.received, transfer.progress.total)} />
            <p>{bytes.format(transfer.progress.received)}{transfer.progress.total !== null && ` / ${bytes.format(transfer.progress.total)}`}</p>
            <div className="notice-actions"><button className="button secondary" type="button" disabled={transfer.cancelling} onClick={() => { void cancelDownload(); }}>取消下载</button></div>
          </>}
          {transfer.cancelError && <p className="field-error" role="alert">{transfer.cancelError}</p>}
        </section>}
        {result && <p className={`notice${result.type === 'error' ? ' danger' : ''}`} role={result.type === 'error' ? 'alert' : 'status'}>
          {transferLabels[result.type]}：<bdi>{result.name}</bdi>{result.message && `。${result.message}`}
        </p>}
        {status.type === 'ready' && directory && <section className="sftp-directory" aria-labelledby="sftp-directory-title">
          <div className="sftp-directory-bar">
            <h2 id="sftp-directory-title">远程目录 <code dir="ltr">{directory.path}</code></h2>
            <div className="sftp-directory-actions">
              <button className="button secondary small" type="button" disabled={directoryBusy} onClick={() => { void list('.'); }}>主目录</button>
              <button className="button secondary small" type="button" disabled={directoryBusy || directory.path === '/'} onClick={() => { void list(directory.path.slice(0, directory.path.lastIndexOf('/')) || '/'); }}>上一级</button>
              <button className="button secondary small" type="button" disabled={directoryBusy} onClick={() => { void list(directory.path); }}>刷新</button>
            </div>
          </div>
          {listing && <p className="hint" role="status">正在读取目录…</p>}
          {listError && <p className="field-error" role="alert">{listError}</p>}
          {directory.truncated && <p className="notice warning" role="status">仅显示部分目录条目。</p>}
          {entries.length === 0 ? <p className="hint">此目录没有可显示的条目。</p> : <div className="sftp-table-wrap" aria-busy={listing}>
            <table className="sftp-table" aria-labelledby="sftp-directory-title">
              <thead><tr><th scope="col">名称</th><th scope="col">类型</th><th scope="col">大小</th><th scope="col">操作</th></tr></thead>
              <tbody>{entries.map((entry) => <tr key={entry.name}>
                <td><bdi>{entry.name}</bdi></td><td>{entryKinds[entry.kind]}</td><td>{entry.size === null ? '—' : bytes.format(entry.size)}</td>
                <td>{entry.kind !== 'other' && <button className="button secondary small" type="button" disabled={directoryBusy}
                  aria-label={`${entry.kind === 'directory' ? '打开文件夹' : '下载'} ${entry.name}`}
                  onClick={() => { if (entry.kind === 'directory') void list(remoteChild(directory.path, entry.name)); else void download(entry); }}>
                  {entry.kind === 'directory' ? '打开' : '下载'}</button>}</td>
              </tr>)}</tbody>
            </table>
          </div>}
        </section>}
      </>}
    </div>
  </section>;
}
