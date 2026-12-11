import { Channel, invoke } from '@tauri-apps/api/core';
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { CredentialFields, credentialLoader } from './credentials';
import { addressLabel, errorMessage, type HostProfile } from './hosts';
import { Icon } from './icons';
import type { Auth } from './session';

type Side = 'left' | 'right';
type Entry = { name: string; kind: 'directory' | 'file' | 'other'; size: number | null; modified: number | null; hidden?: boolean };
type Directory = { path: string; parent?: string | null; entries: Entry[]; truncated: boolean };
type LocalRoot = { id: string; directory: Directory };
type ConnectResult =
  | { type: 'ready'; directory: Directory }
  | { type: 'unknownHost'; fingerprint: string }
  | { type: 'hostKeyChanged'; expected: string; actual: string };
type Credentials = { loadAuth: () => Promise<Auth | null>; passphrase?: string };
type Status =
  | { type: 'idle' | 'connecting' | 'ready' | 'closing' | 'cancelled' | 'disconnected' }
  | { type: 'error' | 'closeFailed'; message: string }
  | (Extract<ConnectResult, { type: 'unknownHost' }> & { credentials: Credentials })
  | Extract<ConnectResult, { type: 'hostKeyChanged' }>;
type Connection = { id: string; type: 'remote' | 'local'; issued: boolean };
type Endpoint = Pick<Connection, 'type' | 'id'> & { path: string };
type Location = { endpoint: Endpoint; side: Side; label: string };
type CopySource = { location: Location; names: string[] };
type EditSession = { id: string; location: Location; name: string };
type EditStatus = { changed: boolean; connected: boolean };
type Progress = { received: number; total: number | null; name?: string };
type Conflict = 'ask' | 'keepBoth' | 'replace';
type JobRequest =
  | { type: 'copy'; source: Location; target: Location; name: string; conflict: Conflict }
  | { type: 'upload'; target: Location }
  | { type: 'download'; source: Location; name: string };
type JobState = 'queued' | 'running' | 'cancelling' | 'conflict' | 'saved' | 'skipped' | 'cancelled' | 'error';
type Job = { id: string; request: JobRequest; state: JobState; name?: string; progress?: Progress; error?: string; canReplace?: boolean };
type TransferResult = { type: 'saved'; name?: string } | { type: 'cancelled' } | { type: 'conflict'; name: string; canReplace: boolean };
type Edit = { type: 'create' } | { type: 'rename'; name: string } | { type: 'delete'; names: string[] };
type SortKey = 'name' | 'size' | 'modified';
type History = { paths: string[]; index: number };
type Menu = { x: number; y: number; entries: Entry[]; trigger: HTMLElement };
type PaneHandle = SftpWorkspaceHandle & { refresh: (endpoint: Endpoint) => void; transportError: (endpoint: Endpoint, error: unknown) => void };

export type SftpWorkspaceHandle = { open: (host: HostProfile) => void };

const sides = { left: '左侧', right: '右侧' } as const;
const otherSide = { left: 'right', right: 'left' } as const;
const statusLabels: Record<Status['type'], string> = {
  idle: '未连接', connecting: '正在连接…', ready: '已连接', closing: '正在关闭…', closeFailed: '关闭失败',
  cancelled: '已取消连接', disconnected: '已断开', error: '连接失败', unknownHost: '等待核对指纹', hostKeyChanged: '主机密钥已变更',
};
const jobLabels: Record<JobState, string> = {
  queued: '等待中', running: '正在传输', cancelling: '正在取消', conflict: '名称冲突', saved: '已完成', skipped: '已跳过', cancelled: '已取消', error: '失败',
};
const sortLabels: Record<SortKey, string> = { name: '名称', size: '大小', modified: '修改时间' };
const entryLabels: Record<Entry['kind'], string> = { directory: '文件夹', file: '文件', other: '其他' };
const closedConnection = 'SFTP 连接已关闭。';
const internalDrag = 'application/x-openshell-sftp';
const sizeNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const modifiedDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const fullModifiedDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const nameOrder = new Intl.Collator('zh-CN', { numeric: true });
const sizeUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];

function fileSize(bytes: number) {
  let unit = 0;
  while (bytes >= 1024 && unit < sizeUnits.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${sizeNumber.format(bytes)} ${sizeUnits[unit]}`;
}

function modificationTime(seconds: number | null) {
  const date = new Date((seconds ?? NaN) * 1000);
  return Number.isNaN(date.valueOf()) ? '—' : <time dateTime={date.toISOString()}>{modifiedDate.format(date)}</time>;
}

function childPath(path: string, name: string) {
  const separator = /^(?:[A-Za-z]:\\|\\\\)/.test(path) ? '\\' : '/';
  return `${path.endsWith(separator) ? path : path + separator}${name}`;
}

function canWriteName(name: string) {
  return !!name && name !== '.' && name !== '..' && !/[/\\:\p{Cc}]/u.test(name);
}

function command(connection: Connection, action: 'list' | 'create_directory' | 'rename' | 'delete') {
  return `${connection.type === 'local' ? 'sftp_local' : 'sftp'}_${action}`;
}

function closeConnection(connection: Connection) {
  return invoke(connection.type === 'local' ? 'sftp_local_close' : 'sftp_disconnect', { id: connection.id });
}

function from(job: JobRequest) { return 'source' in job ? job.source : undefined; }
function to(job: JobRequest) { return 'target' in job ? job.target : undefined; }
function touches(job: JobRequest, side: Side) { return from(job)?.side === side || to(job)?.side === side; }
function waiting(job: Job) { return ['queued', 'running', 'cancelling', 'conflict'].includes(job.state); }
function matches(first: Endpoint | undefined, second: Endpoint) { return first?.id === second.id && first.type === second.type && first.path === second.path; }

export function SftpWorkspace({ active, desktop, openHosts, ref }: {
  active: boolean; desktop: boolean; openHosts: () => void; ref: Ref<SftpWorkspaceHandle>;
}) {
  const left = useRef<PaneHandle>(null);
  const right = useRef<PaneHandle>(null);
  const panes = { left, right };
  const locations = useRef<Partial<Record<Side, Location>>>({});
  const liveQueue = useRef<Job[]>([]);
  const running = useRef<Job | undefined>(undefined);
  const busySides = useRef(new Set<Side>());
  const pickerOpen = useRef(false);
  const mounted = useRef(true);
  const [endpoints, setEndpoints] = useState(locations.current);
  const [queue, setQueue] = useState<Job[]>([]);
  const [activity, setActivity] = useState(0);
  const [queueOpen, setQueueOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editSessions, setEditSessions] = useState<EditSession[]>([]);
  const [drag, setDrag] = useState<CopySource>();
  const dragSource = useRef<CopySource | undefined>(undefined);

  useImperativeHandle(ref, () => ({ open: (host) => right.current?.open(host) }));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (running.current) void cancelJob(running.current).catch(() => {});
      running.current = undefined;
    };
  }, []);

  function publish(side: Side, location: Location | undefined) {
    locations.current = { ...locations.current, [side]: location };
    setEndpoints(locations.current);
  }

  function beginWork(side: Side) {
    if (busySides.current.has(side) || (running.current && touches(running.current.request, side))) return;
    busySides.current.add(side);
    return () => {
      busySides.current.delete(side);
      setActivity((value) => value + 1);
    };
  }

  function reservePicker() {
    if (pickerOpen.current || running.current?.request.type === 'upload' || running.current?.request.type === 'download') return;
    pickerOpen.current = true;
    return () => {
      pickerOpen.current = false;
      setActivity((value) => value + 1);
    };
  }

  function replaceQueue(next: Job[]) {
    liveQueue.current = next;
    setQueue(next);
  }

  function updateJob(id: string, change: Partial<Job>) {
    replaceQueue(liveQueue.current.map((job) => job.id === id ? { ...job, ...change } : job));
  }

  function addJobs(requests: JobRequest[]) {
    replaceQueue([...liveQueue.current, ...requests.map((request): Job => ({
      id: crypto.randomUUID(), request, state: 'queued', name: 'name' in request ? request.name : undefined,
    }))]);
    setQueueOpen(true);
    setEditorOpen(false);
  }

  function copy(source: CopySource) {
    const current = locations.current[source.location.side];
    const target = locations.current[otherSide[source.location.side]];
    if (!current || !target || !matches(current.endpoint, source.location.endpoint) || matches(current.endpoint, target.endpoint)) return;
    addJobs(source.names.map((name) => ({ type: 'copy', source: current, target, name, conflict: 'ask' })));
  }

  function selectDrag(source: CopySource | undefined) {
    dragSource.current = source;
    setDrag(source);
  }

  async function cancelJob(job: Job) {
    const request = job.request;
    if (request.type === 'copy') await invoke('sftp_cancel_copy', { transferId: job.id });
    else await invoke('sftp_cancel_transfer', { transferId: job.id, id: (request.type === 'upload' ? request.target : request.source).endpoint.id });
  }

  async function cancel(job: Job) {
    if (job.state === 'queued') { updateJob(job.id, { state: 'cancelled' }); return; }
    if (job.state !== 'running' || running.current?.id !== job.id) return;
    updateJob(job.id, { state: 'cancelling', error: undefined });
    try { await cancelJob(job); }
    catch (error) {
      if (running.current?.id === job.id) updateJob(job.id, { state: 'running', error: errorMessage(error, '无法取消传输，请重试。') });
    }
  }

  function resolveConflict(job: Job, conflict: Conflict | 'skip') {
    if (job.request.type !== 'copy' || job.state !== 'conflict') return;
    if (conflict === 'skip') updateJob(job.id, { state: 'skipped' });
    else if (conflict !== 'replace' || job.canReplace) updateJob(job.id, { id: crypto.randomUUID(), state: 'queued', progress: undefined, canReplace: undefined, request: { ...job.request, conflict } });
  }

  async function run(job: Job) {
    const request = job.request;
    running.current = job;
    updateJob(job.id, { state: 'running' });
    let outcome: Partial<Job>;
    try {
      const onProgress = new Channel<Progress>((progress) => {
        if (running.current === job) updateJob(job.id, { progress, name: job.request.type === 'upload' ? progress.name ?? job.name : job.name });
      });
      const args = { transferId: job.id, onProgress };
      const reply = request.type === 'copy'
        ? await invoke<TransferResult>('sftp_copy', { ...args, source: request.source.endpoint, target: request.target.endpoint, name: request.name, conflict: request.conflict })
        : request.type === 'upload'
          ? await invoke<TransferResult>('sftp_upload', { ...args, id: request.target.endpoint.id, directory: request.target.endpoint.path })
          : await invoke<TransferResult>('sftp_download', { ...args, id: request.source.endpoint.id, path: childPath(request.source.endpoint.path, request.name) });
      outcome = { state: reply.type, error: undefined, ...('name' in reply && reply.name !== undefined ? { name: reply.name } : {}),
        ...(reply.type === 'conflict' ? { canReplace: reply.canReplace } : {}) };
    } catch (error) {
      outcome = { state: 'error', error: errorMessage(error, '未能传输，请重试。') };
      if (mounted.current && request.type === 'copy' && typeof error === 'string') {
        const sourceClosed = 'SFTP 源连接已关闭。';
        const targetClosed = 'SFTP 目标连接已关闭。';
        const source = error.startsWith(sourceClosed);
        const target = (source ? error.slice(sourceClosed.length) : error).startsWith(targetClosed);
        if (source) panes[request.source.side].current?.transportError(request.source.endpoint, closedConnection);
        if (target) panes[request.target.side].current?.transportError(request.target.endpoint, closedConnection);
      } else if (mounted.current && request.type !== 'copy') {
        const location = request.type === 'download' ? request.source : request.target;
        panes[location.side].current?.transportError(location.endpoint, error);
      }
    }
    if (running.current !== job) return;
    running.current = undefined;
    const target = to(request);
    if (target && outcome.state === 'saved') panes[target.side].current?.refresh(target.endpoint);
    updateJob(job.id, outcome);
  }

  useEffect(() => {
    if (running.current) return;
    const next = queue.find(waiting);
    if (!next || next.state !== 'queued') return;
    if (pickerOpen.current && next.request.type !== 'copy') return;
    for (const side of ['left', 'right'] as const) {
      if (touches(next.request, side) && busySides.current.has(side)) return;
    }
    const involved = [from(next.request), to(next.request)];
    if (involved.some((location) => location && locations.current[location.side]?.endpoint.id !== location.endpoint.id)) {
      updateJob(next.id, { state: 'error', error: '源或目标已断开，请重新连接后再次复制。' });
      return;
    }
    void run(next);
  }, [queue, activity]);

  function trackEdit(edit: EditSession) {
    setEditSessions((sessions) => sessions.some(({ id }) => id === edit.id) ? sessions : [...sessions, edit]);
    setEditorOpen(true);
    setQueueOpen(false);
  }

  const pending = queue.filter(waiting).length;
  const failed = queue.filter((job) => job.state === 'error').length;
  return <section className="vault-workspace sftp-workspace" role="tabpanel" id="panel-sftp" aria-labelledby="tab-sftp" hidden={!active}>
    <div className="workspace-toolbar sftp-toolbar"><h1 className="section-title">SFTP 文件</h1>
      {desktop && <div className="toolbar-end">
        {editSessions.length > 0 && <button className="tool-button" type="button" aria-expanded={editorOpen} aria-controls="sftp-edit-sessions"
          onClick={() => { setEditorOpen(!editorOpen); setQueueOpen(false); }}><Icon name="pencil" />编辑文件<span className="sftp-count">{editSessions.length}</span></button>}
        <button className="tool-button" type="button" aria-expanded={queueOpen} aria-controls="sftp-queue" onClick={() => { setQueueOpen(!queueOpen); setEditorOpen(false); }}>
          <Icon name="list" />传输队列{pending + failed > 0 && <span className="sftp-count" aria-label={`${pending} 项待处理，${failed} 项失败`}>{pending + failed}</span>}
        </button>
      </div>}
    </div>
    {!desktop ? <div className="sftp-web-empty workspace-empty">
      <span className="item-icon"><Icon name="folder" size={22} /></span><h2>在桌面应用中使用 SFTP</h2>
      <p>请打开 OpenShell 桌面应用以浏览本地和远程目录并传输文件。</p>
    </div> : <>
      <div className="sftp-panes">
        {(['left', 'right'] as const).map((side) => {
          const other = endpoints[otherSide[side]];
          const location = endpoints[side];
          const locked = queue.some((job) => (job.state === 'running' || job.state === 'cancelling') && touches(job.request, side));
          const reserved = queue.some((job) => waiting(job) && touches(job.request, side));
          const available = !!other && (!location || !matches(other.endpoint, location.endpoint));
          return <SftpPane key={side} ref={panes[side]} side={side} active={active} openHosts={openHosts} publish={publish}
            beginWork={beginWork} reservePicker={reservePicker} locked={locked} reserved={reserved}
            isReserved={() => liveQueue.current.some((job) => waiting(job) && touches(job.request, side))}
            canCopy={available && !!location} copy={copy} addJobs={addJobs} trackEdit={trackEdit} location={location} drag={drag}
            startDrag={selectDrag} canDrop={() => !!dragSource.current && dragSource.current.location.side !== side && available && !!location}
            drop={() => { if (dragSource.current?.location.side === otherSide[side]) copy(dragSource.current); selectDrag(undefined); }} />;
        })}
      </div>
      <section id="sftp-queue" className="sftp-queue" aria-labelledby="sftp-queue-title" hidden={!queueOpen}>
        <header><h2 id="sftp-queue-title">传输队列 <small role="status">{pending ? `${pending} 项待处理` : '没有待处理的传输'}</small></h2>
          {queue.some((job) => !waiting(job)) && <button className="tool-button" type="button" onClick={() => replaceQueue(liveQueue.current.filter(waiting))}>清除已结束</button>}
        </header>
        {queue.length ? <ul>{queue.map((job) => <TransferRow key={job.id} job={job} cancel={() => { void cancel(job); }} resolve={(mode) => resolveConflict(job, mode)} />)}</ul>
          : <p className="hint">把文件或文件夹拖到另一栏，也可以从右键菜单选择「复制到另一栏」。</p>}
      </section>
      <section id="sftp-edit-sessions" className="sftp-queue" aria-labelledby="sftp-edit-sessions-title" hidden={!editorOpen || !editSessions.length}>
        <header><h2 id="sftp-edit-sessions-title">远程编辑 <small>在外部编辑器保存，再手动回传。</small></h2></header>
        <ul>{editSessions.map((edit) => <EditorRow key={edit.id} edit={edit} active={active && editorOpen}
          locked={queue.some((job) => (job.state === 'running' || job.state === 'cancelling') && touches(job.request, edit.location.side))}
          beginWork={() => beginWork(edit.location.side)} onSaved={() => panes[edit.location.side].current?.refresh(edit.location.endpoint)}
          onClose={() => setEditSessions((sessions) => sessions.filter(({ id }) => id !== edit.id))} />)}</ul>
      </section>
    </>}
  </section>;
}

function EditorRow({ edit, active, locked, beginWork, onSaved, onClose }: {
  edit: EditSession; active: boolean; locked: boolean; beginWork: () => (() => void) | undefined;
  onSaved: () => void; onClose: () => void;
}) {
  const [status, setStatus] = useState<EditStatus>();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [saved, setSaved] = useState(false);
  const request = useRef<symbol | null>(null);
  const discardCancel = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!active || busy) return;
    function update() { void check(); }
    update();
    const timer = window.setInterval(update, 2500);
    window.addEventListener('focus', update);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update); };
  }, [active, busy, edit.id]);

  useEffect(() => { if (discard) discardCancel.current?.focus(); }, [discard]);

  async function check() {
    if (request.current) return;
    const token = Symbol();
    request.current = token;
    setChecking(true);
    try {
      const result = await invoke<EditStatus>('sftp_edit_status', { editId: edit.id });
      if (request.current !== token) return;
      setStatus(result);
      setCheckError('');
    } catch (error) {
      if (request.current === token) setCheckError(errorMessage(error, '无法检测本地副本。请勿关闭编辑器，可用「另存为」保存副本。'));
    } finally {
      if (request.current === token) { request.current = null; setChecking(false); }
    }
  }

  async function act(action: 'upload' | 'close') {
    if (busy || (action === 'upload' && (!status?.changed || !status.connected)) || (action === 'close' && !discard)) return;
    const release = action === 'upload' ? beginWork() : undefined;
    if (action === 'upload' && !release) return;
    const token = Symbol();
    request.current = token;
    setChecking(false);
    setBusy(true);
    setActionError('');
    let uploaded = false;
    try {
      if (action === 'upload') {
        setStatus(await invoke<EditStatus>('sftp_edit_upload', { editId: edit.id }));
        setSaved(true);
        uploaded = true;
      } else {
        await invoke('sftp_edit_close', { editId: edit.id });
        onClose();
      }
    } catch (error) {
      setActionError(errorMessage(error, action === 'upload' ? '无法回传；本地副本仍保留。' : '无法清理编辑副本。'));
    } finally {
      request.current = null;
      setBusy(false);
      release?.();
    }
    if (uploaded) onSaved();
  }

  return <li className="sftp-transfer">
    <Icon name="pencil" />
    <div className="sftp-transfer-info">
      <strong title={edit.name}><bdi>{edit.name}</bdi></strong>
      <small title={edit.location.endpoint.path}><bdi>{edit.location.label}</bdi> · <bdi>{edit.location.endpoint.path}</bdi></small>
      {status && !status.connected && <p>原连接已断开。请在仍打开的编辑器中用「另存为」保存本地副本。</p>}
      {discard && <p>清理将永久删除本地编辑副本，不会修改服务器上的文件。请先保存需要保留的更改。</p>}
      {(actionError || checkError) && <p className="field-error" role="alert">{actionError || checkError}</p>}
    </div>
    <div className="sftp-transfer-actions">
      <span className="sftp-badge" role="status">{busy ? discard ? '正在清理' : '正在回传' : !status ? checking ? '正在检测' : '未检测' : !status.connected ? '已断开' : status.changed ? '未回传更改' : saved ? '已回传' : '无更改'}</span>
      {discard ? <><button ref={discardCancel} className="button secondary small" type="button" disabled={busy} onClick={() => setDiscard(false)}>取消</button>
        <button className="button destructive small" type="button" disabled={busy} onClick={() => { void act('close'); }}>确认清理</button></>
        : <><button className="button primary small" type="button" disabled={busy || locked || !status?.connected || !status.changed} onClick={() => { void act('upload'); }}>回传修改</button>
          <button className="button secondary small" type="button" disabled={busy} onClick={() => setDiscard(true)}>结束编辑…</button></>}
    </div>
  </li>;
}

function TransferRow({ job, cancel, resolve }: { job: Job; cancel: () => void; resolve: (conflict: Conflict | 'skip') => void }) {
  const [replacing, setReplacing] = useState(false);
  const replaceCancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (replacing) replaceCancel.current?.focus(); }, [replacing]);
  const { request, state, progress } = job;
  const source = from(request);
  const target = to(request);
  const name = job.name ?? '选择本地文件';
  const route = `${source ? `${sides[source.side]} · ${source.label}` : '本地文件选择器'} → ${target ? `${sides[target.side]} · ${target.label}` : '本地保存位置'}`;
  const paths = `${source?.endpoint.path ?? '本地文件选择器'} → ${target?.endpoint.path ?? '本地保存位置'}`;
  return <li className="sftp-transfer" data-state={state}>
    <Icon name={request.type === 'copy' ? 'copy' : request.type} />
    <div className="sftp-transfer-info">
      <strong title={name}><bdi>{name}</bdi></strong><small title={paths}>{route}</small>
      {state === 'conflict' && <p>{replacing ? <>永久替换 <bdi>{target?.endpoint.path}</bdi> 中的 <bdi>{name}</bdi>？现有文件将无法恢复。</>
        : job.canReplace ? '目标位置已有同名文件。可跳过、保留两者，或替换现有文件。' : '目标位置已有同名条目。可跳过，或使用新名称保留两者。'}</p>}
      {(state === 'running' || state === 'cancelling') && <div className="sftp-progress">
        <progress aria-label={`传输 ${name}`} max={progress?.total || 1}
          value={!progress || progress.total === null ? undefined : progress.total === 0 ? 1 : Math.min(progress.received, progress.total)} />
        {progress && <small>{fileSize(progress.received)}{progress.total !== null && ` / ${fileSize(progress.total)}`}</small>}
      </div>}
      {job.error && <p className="field-error" role="alert">{job.error}</p>}
    </div>
    <div className="sftp-transfer-actions">
      <span className="sftp-badge" role="status">{jobLabels[state]}</span>
      {state === 'conflict' && (replacing ? <><button ref={replaceCancel} className="button secondary small" type="button" onClick={() => setReplacing(false)}>取消</button>
        <button className="button destructive small" type="button" onClick={() => resolve('replace')}>确认替换</button></>
        : <><button className="button secondary small" type="button" onClick={() => resolve('skip')}>跳过</button>
          <button className="button primary small" type="button" onClick={() => resolve('keepBoth')}>保留两者</button>
          {job.canReplace && <button className="button secondary small" type="button" onClick={() => setReplacing(true)}>替换…</button>}</>)}
      {(state === 'queued' || state === 'running' || state === 'cancelling') && <button className="icon-button" type="button" disabled={state === 'cancelling' || (request.type !== 'copy' && state === 'running' && !progress)}
        title={`取消 ${name}`} aria-label={`取消 ${name}`} onClick={cancel}><Icon name="close" /></button>}
    </div>
  </li>;
}

function SftpPane({ side, active, openHosts, ref, publish, beginWork, reservePicker, locked, reserved, isReserved, canCopy, copy, addJobs, trackEdit, location, drag, startDrag, canDrop, drop }: {
  side: Side; active: boolean; openHosts: () => void; ref: Ref<PaneHandle>;
  publish: (side: Side, location: Location | undefined) => void; beginWork: (side: Side) => (() => void) | undefined;
  reservePicker: () => (() => void) | undefined; locked: boolean; reserved: boolean; isReserved: () => boolean;
  canCopy: boolean; copy: (source: CopySource) => void; addJobs: (jobs: JobRequest[]) => void; trackEdit: (edit: EditSession) => void; location?: Location;
  drag?: CopySource; startDrag: (source: CopySource | undefined) => void; canDrop: () => boolean; drop: () => void;
}) {
  const [host, setHost] = useState<HostProfile>();
  const [nextHost, setNextHost] = useState<HostProfile>();
  const [status, setStatus] = useState<Status>({ type: 'idle' });
  const [directory, setDirectory] = useState<Directory>();
  const [root, setRoot] = useState('');
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState('');
  const [pathText, setPathText] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: 'name', descending: false });
  const [history, setHistory] = useState<History>({ paths: [], index: -1 });
  const [selected, setSelected] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string>();
  const anchor = useRef<string | undefined>(undefined);
  const [chooser, setChooser] = useState(false);
  const [hosts, setHosts] = useState<HostProfile[]>([]);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [hostError, setHostError] = useState('');
  const [hostQuery, setHostQuery] = useState('');
  const [localError, setLocalError] = useState('');
  const [pickingLocal, setPickingLocal] = useState(false);
  const [edit, setEdit] = useState<Edit>();
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState('');
  const [editNotice, setEditNotice] = useState('');
  const [menu, setMenu] = useState<Menu>();
  const [over, setOver] = useState(false);
  const [secretVersion, setSecretVersion] = useState(0);
  const mounted = useRef(true);
  const connection = useRef<Connection | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const fingerprintHeading = useRef<HTMLHeadingElement>(null);
  const connectForm = useRef<HTMLFormElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const editPanel = useRef<HTMLElement | null>(null);
  const editTrigger = useRef<HTMLElement | null>(null);
  const chooserButton = useRef<HTMLButtonElement>(null);
  const hostSearch = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLTableElement>(null);
  const rowNodes = useRef(new Map<string, HTMLTableRowElement>());
  const menuPanel = useRef<HTMLDivElement>(null);
  const prefix = `sftp-${side}`;
  const sideLabel = sides[side];

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const current = connection.current;
      connection.current = undefined;
      if (current?.issued) void closeConnection(current).catch(() => {});
    };
  }, []);

  function focus(element: HTMLElement | null | undefined) {
    window.requestAnimationFrame(() => {
      if (element?.isConnected && !element.closest('[hidden]')) element.focus();
    });
  }

  function resetSelection() {
    anchor.current = undefined;
    setSelected([]);
    setCursor(undefined);
  }

  function clearDirectory() {
    publish(side, undefined);
    setDirectory(undefined);
    setPathText('');
    setRoot('');
    setHistory({ paths: [], index: -1 });
    setSearch('');
    setListError('');
    setEdit(undefined);
    setEditError('');
    setEditNotice('');
    setMenu(undefined);
    resetSelection();
  }

  function selectHost(profile: HostProfile) {
    clearDirectory();
    setHost(profile);
    setNextHost(undefined);
    setChooser(false);
    setLocalError('');
    setSecretVersion((value) => value + 1);
    setStatus({ type: 'idle' });
    focus(heading.current);
  }

  function openHost(profile: HostProfile) {
    if (host?.id === profile.id && host.host === profile.host && host.port === profile.port && host.username === profile.username
      && host.authMethod === profile.authMethod && (connection.current || status.type === 'unknownHost')) {
      setNextHost(undefined);
      setChooser(false);
      focus(heading.current);
    } else if (connection.current || status.type === 'unknownHost' || status.type === 'closing' || pickingLocal) {
      setChooser(false);
      setNextHost(profile);
    } else selectHost(profile);
  }

  useImperativeHandle(ref, () => ({
    open: openHost,
    refresh(endpoint) {
      if (matches(location?.endpoint, endpoint)) void list(endpoint.path, 'refresh');
    },
    transportError(endpoint, error) {
      if (connection.current?.id === endpoint.id) connectionLost(connection.current, error);
    },
  }));

  useEffect(() => {
    if (active && status.type === 'unknownHost' && !nextHost) fingerprintHeading.current?.focus();
  }, [active, status.type, nextHost]);

  useEffect(() => {
    if (!active || !edit) return;
    const control = editPanel.current?.querySelector<HTMLInputElement | HTMLButtonElement>('input, .sftp-delete-cancel');
    control?.focus();
    if (edit.type === 'rename' && control instanceof HTMLInputElement) control.select();
  }, [active, edit]);

  useEffect(() => {
    if (!menu) return;
    if (!active) { dismissMenu(); return; }
    menuPanel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menuPanel.current?.contains(event.target)) setMenu(undefined);
    }
    window.addEventListener('pointerdown', outside);
    window.addEventListener('resize', dismissMenu);
    window.addEventListener('scroll', dismissMenu, true);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', dismissMenu);
      window.removeEventListener('scroll', dismissMenu, true);
    };
  }, [menu, active]);

  function dismissMenu() { setMenu(undefined); }

  async function loadHosts() {
    if (loadingHosts) return;
    setLoadingHosts(true);
    setHostError('');
    try { setHosts(await invoke<HostProfile[]>('hosts_list')); }
    catch (error) { setHostError(errorMessage(error, '无法加载已保存的主机。')); }
    finally { setLoadingHosts(false); }
  }

  function toggleChooser() {
    if (chooser) { setChooser(false); return; }
    setChooser(true);
    setHostQuery('');
    setLocalError('');
    void loadHosts();
  }

  useEffect(() => { if (chooser && active) hostSearch.current?.focus(); }, [chooser, active]);

  function attach(current: Connection, result: Directory, label: string) {
    setDirectory(result);
    setRoot(result.path);
    setHistory({ paths: [result.path], index: 0 });
    setPathText(result.path);
    setStatus({ type: 'ready' });
    publish(side, { endpoint: { type: current.type, id: current.id, path: result.path }, side, label });
  }

  async function connect(profile: HostProfile, credentials: Credentials, confirmedFingerprint: string | null = null) {
    if (connection.current || pickingLocal) return;
    const current: Connection = { id: crypto.randomUUID(), type: 'remote', issued: false };
    connection.current = current;
    setStatus({ type: 'connecting' });
    const isCurrent = () => connection.current === current;
    try {
      const auth = await credentials.loadAuth();
      if (!isCurrent()) return;
      const { id: hostId, host, port, username, authMethod } = profile;
      current.issued = true;
      const reply = await invoke<ConnectResult>('sftp_connect', {
        id: current.id, request: { hostId, host, port, username, authMethod, auth, passphrase: credentials.passphrase, confirmedFingerprint },
      });
      if (!isCurrent()) {
        if (reply.type === 'ready') void closeConnection(current).catch(() => {});
        return;
      }
      if (reply.type === 'ready') {
        setSecretVersion((value) => value + 1);
        attach(current, reply.directory, profile.name);
      } else {
        connection.current = undefined;
        if (reply.type === 'unknownHost') setStatus({ ...reply, credentials });
        else {
          setSecretVersion((value) => value + 1);
          setStatus(reply);
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      connection.current = undefined;
      setStatus({ type: 'error', message: errorMessage(error, '无法连接 SFTP，请重试。') });
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!host || connection.current || nextHost || status.type === 'unknownHost') return;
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

  async function chooseLocal() {
    if (isReserved() || pickingLocal || status.type === 'connecting' || status.type === 'closing') return;
    const release = beginWork(side);
    if (!release) return;
    const releasePicker = reservePicker();
    if (!releasePicker) {
      release();
      setLocalError('另一个文件选择器已打开，请先完成或取消选择。');
      return;
    }
    const previous = connection.current;
    setPickingLocal(true);
    setLocalError('');
    publish(side, undefined);
    let grant: Connection | undefined;
    try {
      const reply = await invoke<LocalRoot | null>('sftp_local_choose', {});
      if (!reply) return;
      grant = { id: reply.id, type: 'local', issued: true };
      if (!mounted.current) return;
      if (previous?.issued) await closeConnection(previous);
      if (!mounted.current) return;
      clearDirectory();
      connection.current = grant;
      attach(grant, reply.directory, '本地');
      grant = undefined;
      setHost(undefined);
      setChooser(false);
      focus(heading.current);
    } catch (error) {
      if (mounted.current) setLocalError(errorMessage(error, '无法打开本地文件夹。'));
    } finally {
      if (grant) void closeConnection(grant).catch(() => {});
      if (mounted.current) {
        if (connection.current === previous && location) publish(side, location);
        setPickingLocal(false);
      }
      releasePicker();
      release();
    }
  }

  async function disconnect(replacement?: HostProfile) {
    if (isReserved() || pickingLocal || status.type === 'closing') return;
    const current = connection.current;
    if (!current) { if (replacement) selectHost(replacement); return; }
    const release = beginWork(side);
    if (!release) return;
    const wasConnecting = status.type === 'connecting';
    connection.current = undefined;
    clearDirectory();
    setStatus({ type: 'closing' });
    try {
      if (current.issued) await closeConnection(current);
      if (!mounted.current) return;
      if (replacement) selectHost(replacement);
      else {
        setSecretVersion((value) => value + 1);
        setStatus({ type: wasConnecting ? 'cancelled' : 'disconnected' });
        focus(chooserButton.current);
      }
    } catch (error) {
      if (!mounted.current) return;
      connection.current = current;
      setStatus({ type: 'closeFailed', message: errorMessage(error, '无法关闭位置，请重试。') });
    } finally { release(); }
  }

  function connectionLost(current: Connection, error: unknown) {
    if (current.type !== 'remote' || typeof error !== 'string' || !error.startsWith(closedConnection)) return false;
    connection.current = undefined;
    clearDirectory();
    setStatus({ type: 'error', message: error });
    void closeConnection(current).catch(() => {});
    return true;
  }

  async function list(path: string, navigation: 'refresh' | 'new' | number = 'new', fromAddress = false) {
    const current = connection.current;
    if (!current || !directory || status.type !== 'ready') return;
    const release = beginWork(side);
    if (!release) return;
    setListing(true);
    setListError('');
    try {
      const result = await invoke<Directory>(command(current, 'list'), { id: current.id, path });
      if (connection.current !== current) return;
      setDirectory(result);
      setPathText(result.path);
      publish(side, { endpoint: { type: current.type, id: current.id, path: result.path }, side, label: host?.name ?? '本地' });
      if (typeof navigation === 'number') {
        setHistory({ paths: history.paths.map((item, index) => index === navigation ? result.path : item), index: navigation });
      } else if (result.path !== directory.path) {
        if (navigation === 'refresh') setHistory({ paths: history.paths.map((item, index) => index === history.index ? result.path : item), index: history.index });
        else setHistory({ paths: [...history.paths.slice(0, history.index + 1), result.path], index: history.index + 1 });
      }
      if (result.path !== directory.path) {
        setSearch('');
        setEditNotice('');
        resetSelection();
      } else {
        const names = new Set(result.entries.map((entry) => entry.name));
        setSelected((namesBefore) => namesBefore.filter((name) => names.has(name)));
      }
      if (navigation !== 'refresh') focus(grid.current ?? heading.current);
    } catch (error) {
      if (connection.current !== current) return;
      if (!connectionLost(current, error)) {
        setListError(errorMessage(error, '无法读取目录，请重试。'));
        if (fromAddress) focus(pathInput.current);
      }
    } finally {
      release();
      if (mounted.current) setListing(false);
    }
  }

  function travel(step: number) {
    const index = history.index + step;
    const path = history.paths[index];
    if (path !== undefined) void list(path, index);
  }

  function openEntry(entry: Entry | undefined) {
    if (!entry || !directory || browseBusy) return;
    if (entry.kind === 'directory') void list(childPath(directory.path, entry.name));
    else if (entry.kind === 'file') void editRemote(entry);
  }

  async function editRemote(entry: Entry, chooseEditor = false) {
    if (location?.endpoint.type !== 'remote' || browseBusy || !eligible([entry])) return;
    const release = beginWork(side);
    if (!release) return;
    const releasePicker = reservePicker();
    if (!releasePicker) {
      release();
      setListError('另一个文件选择器已打开，请先完成或取消选择。');
      return;
    }
    setEditing(true);
    setListError('');
    try {
      const result = await invoke<{ editId: string } | null>('sftp_edit_open', { id: location.endpoint.id, directory: location.endpoint.path, name: entry.name, chooseEditor });
      if (result && mounted.current) trackEdit({ id: result.editId, location, name: entry.name });
    } catch (error) {
      if (mounted.current) setListError(errorMessage(error, '无法在外部编辑器打开文件。'));
    } finally {
      releasePicker();
      release();
      if (mounted.current) setEditing(false);
    }
  }

  function startEdit(next: Edit, trigger: HTMLElement) {
    editTrigger.current = trigger;
    setEdit(next);
    setEditError('');
    setEditNotice('');
    dismissMenu();
  }

  function closeEdit() {
    setEdit(undefined);
    const trigger = editTrigger.current;
    focus(trigger?.isConnected ? trigger : grid.current ?? heading.current);
  }

  async function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const current = connection.current;
    if (!current || !directory || !edit || status.type !== 'ready') return;
    const name = String(new FormData(event.currentTarget).get('name') ?? '');
    if (edit.type !== 'delete' && !canWriteName(name)) {
      setEditError('请输入单个名称，不可使用斜杠、反斜杠、冒号、控制字符、「.」或「..」。');
      editPanel.current?.querySelector('input')?.focus();
      return;
    }
    if (edit.type === 'rename' && name === edit.name) { closeEdit(); return; }
    const release = beginWork(side);
    if (!release) return;
    setEditing(true);
    setEditError('');
    const args = { id: current.id, directory: directory.path };
    let changed = false;
    try {
      if (edit.type === 'delete') {
        const failures: string[] = [];
        let count = 0;
        for (const target of edit.names) {
          try { await invoke(command(current, 'delete'), { ...args, name: target }); count += 1; }
          catch (error) {
            if (!mounted.current || connectionLost(current, error)) return;
            failures.push(`${target}：${errorMessage(error, '无法删除')}`);
          }
          if (!mounted.current) return;
        }
        changed = count > 0;
        setEditNotice(`${count ? `已删除 ${count} 项。` : ''}${failures.length ? `未删除 ${failures.length} 项：${failures.join('；')}` : ''}`);
        closeEdit();
      } else {
        if (edit.type === 'create') await invoke(command(current, 'create_directory'), { ...args, name });
        else await invoke(command(current, 'rename'), { ...args, name: edit.name, newName: name });
        if (!mounted.current) return;
        changed = true;
        setEditNotice(edit.type === 'create' ? `已新建文件夹：${name}` : `已重命名为：${name}`);
        closeEdit();
      }
    } catch (error) {
      if (mounted.current && !connectionLost(current, error)) setEditError(errorMessage(error, '无法保存目录更改，请重试。'));
    } finally {
      release();
      if (mounted.current) setEditing(false);
    }
    if (changed) void list(directory.path, 'refresh');
  }

  const local = connection.current?.type === 'local';
  const connectionBusy = status.type === 'connecting' || status.type === 'closing' || status.type === 'closeFailed';
  const operationBusy = locked || listing || editing || pickingLocal || status.type !== 'ready';
  const browseBusy = operationBusy || !!edit || !!nextHost || chooser;
  const entries = directory?.entries ?? [];
  const query = search.trim().toLowerCase();
  const visible = entries.filter((entry) => (showHidden || !(entry.hidden || entry.name.startsWith('.'))) && entry.name.toLowerCase().includes(query));
  visible.sort((first, second) => {
    const folders = Number(second.kind === 'directory') - Number(first.kind === 'directory');
    if (folders) return folders;
    const primary = sort.key === 'name' ? nameOrder.compare(first.name, second.name) : (first[sort.key] ?? -1) - (second[sort.key] ?? -1);
    return (sort.descending ? -primary : primary) || nameOrder.compare(first.name, second.name);
  });
  const visibleSelected = visible.filter(({ name }) => selected.includes(name));
  const currentName = visible.some(({ name }) => name === cursor) ? cursor : visible[0]?.name;
  const parent = directory && (local ? directory.parent : directory.path === '/' ? null : directory.path.slice(0, directory.path.lastIndexOf('/')) || '/');
  const chosenHosts = hosts.filter((profile) => `${profile.name} ${profile.username}@${addressLabel(profile)}`.toLowerCase().includes(hostQuery.trim().toLowerCase()));
  const title = host?.name ?? (local ? '本地' : '选择位置');

  function selectEntry(entry: Entry, modifiers: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, moveOnly = false) {
    setCursor(entry.name);
    if (moveOnly) return;
    const toggle = modifiers.ctrlKey || modifiers.metaKey;
    if (modifiers.shiftKey) {
      const start = visible.findIndex(({ name }) => name === (anchor.current ?? currentName));
      const end = visible.indexOf(entry);
      if (start >= 0 && end >= 0) {
        const range = visible.slice(Math.min(start, end), Math.max(start, end) + 1).map(({ name }) => name);
        setSelected(toggle ? [...new Set([...selected, ...range])] : range);
        return;
      }
    }
    anchor.current = entry.name;
    setSelected(toggle ? (selected.includes(entry.name) ? selected.filter((name) => name !== entry.name) : [...selected, entry.name]) : [entry.name]);
  }

  function showMenu(event: { clientX: number; clientY: number }, trigger: HTMLElement, entry?: Entry) {
    if (!directory || edit || pickerOpenInPane() || nextHost) return;
    const targets = entry ? (selected.includes(entry.name) ? visibleSelected : [entry]) : [];
    if (entry && !selected.includes(entry.name)) {
      setSelected([entry.name]);
      setCursor(entry.name);
      anchor.current = entry.name;
    }
    setMenu({ x: event.clientX, y: event.clientY, trigger, entries: targets });
  }

  function pickerOpenInPane() { return pickingLocal || chooser; }

  function eligible(targets: Entry[]) {
    return targets.length > 0 && targets.every((entry) => entry.kind !== 'other' && canWriteName(entry.name));
  }

  function copyEntries(targets: Entry[]) {
    if (location && canCopy && eligible(targets)) copy({ location, names: targets.map(({ name }) => name) });
  }

  function gridKeys(event: KeyboardEvent<HTMLElement>) {
    const ctrl = event.ctrlKey || event.metaKey;
    const index = visible.findIndex(({ name }) => name === currentName);
    const entry = visible[index];
    const available = !browseBusy && !menu;
    let handled = true;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const box = event.currentTarget.getBoundingClientRect();
      showMenu({ clientX: box.left + 16, clientY: box.top + 22 }, event.currentTarget, entry);
    } else if (event.key === 'Escape') resetSelection();
    else if (ctrl && event.shiftKey && event.key.toLowerCase() === 'c') { if (available) copyEntries(visibleSelected); }
    else if (ctrl && event.key.toLowerCase() === 'a') setSelected(visible.map(({ name }) => name));
    else if (event.key === 'Enter') { if (available) openEntry(entry); }
    else if (event.key === ' ' && entry) selectEntry(entry, { shiftKey: event.shiftKey, ctrlKey: true, metaKey: false });
    else if (event.key === 'F2') {
      if (available && visibleSelected.length === 1 && visibleSelected[0] && eligible(visibleSelected)) startEdit({ type: 'rename', name: visibleSelected[0].name }, event.currentTarget);
    } else if (event.key === 'Delete' || (event.metaKey && event.key === 'Backspace')) {
      if (available && eligible(visibleSelected)) startEdit({ type: 'delete', names: visibleSelected.map(({ name }) => name) }, event.currentTarget);
    } else if (event.key === 'F5') { if (available && directory) void list(directory.path, 'refresh'); }
    else if (event.altKey && event.key === 'ArrowLeft') { if (available) travel(-1); }
    else if (event.altKey && event.key === 'ArrowRight') { if (available) travel(1); }
    else if ((event.altKey && event.key === 'ArrowUp') || event.key === 'Backspace') { if (available && parent) void list(parent); }
    else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : Math.max(0, Math.min(visible.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
      const target = visible[next];
      if (target) {
        selectEntry(target, event, ctrl && !event.shiftKey);
        rowNodes.current.get(target.name)?.focus();
      }
    } else handled = false;
    if (handled) { event.preventDefault(); event.stopPropagation(); }
  }

  return <section className="sftp-pane" aria-labelledby={`${prefix}-title`} data-drop={over && !!drag}
    onDragOver={(event) => {
      if (!canDrop() || browseBusy || !event.dataTransfer.types.includes(internalDrag)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setOver(true);
    }} onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(false);
    }} onDrop={(event) => {
      if (canDrop() && !browseBusy && event.dataTransfer.types.includes(internalDrag)) {
        event.preventDefault();
        drop();
      }
      setOver(false);
    }}>
    <header className="sftp-pane-header">
      <span className="sftp-pane-icon"><Icon name={host ? 'server' : 'computer'} size={18} /></span>
      <div className="sftp-pane-identity">
        <h2 id={`${prefix}-title`} ref={heading} tabIndex={-1}><span>{sideLabel}</span> · <bdi>{title}</bdi></h2>
        <p>{host ? <bdi>{host.username}@{addressLabel(host)}</bdi> : local ? '已授权的本地文件夹' : '本地文件夹或已保存主机'}</p>
      </div>
      {status.type !== 'idle' && <span className="sftp-badge sftp-connection-status" data-connected={status.type === 'ready'} role="status">{locked ? '传输中' : local && status.type === 'ready' ? '本地' : statusLabels[status.type]}</span>}
      <button ref={chooserButton} className="icon-button sftp-location-toggle" type="button" aria-expanded={chooser} aria-controls={`${prefix}-chooser`}
        title={`选择${sideLabel}位置`} aria-label={`选择${sideLabel}位置`} disabled={pickingLocal || status.type === 'closing'} onClick={toggleChooser}><Icon name="chevronDown" /></button>
    </header>
    <div className="sftp-pane-body">
      {chooser && <div className="sftp-chooser" id={`${prefix}-chooser`} aria-label={`选择${sideLabel}位置`} onKeyDown={(event) => {
        if (event.key === 'Escape' && !pickingLocal) { event.stopPropagation(); setChooser(false); focus(chooserButton.current); }
      }}>
        <button className="tool-button tool-primary" type="button" disabled={reserved || editing || !!edit || listing || pickingLocal || status.type === 'connecting'}
          onClick={() => { void chooseLocal(); }}><Icon name="computer" />{pickingLocal ? '等待选择文件夹…' : '选择本地文件夹'}</button>
        {localError && <p className="field-error" role="alert">{localError}</p>}
        <div className="sftp-host-search">
          <label className="sftp-search"><Icon name="search" /><input ref={hostSearch} type="search" aria-label="搜索已保存主机" placeholder="搜索已保存主机" value={hostQuery} onChange={(event) => setHostQuery(event.target.value)} /></label>
          <button className="icon-button" type="button" title="刷新主机" aria-label="刷新主机" disabled={loadingHosts} onClick={() => { void loadHosts(); }}><Icon name="refresh" /></button>
        </div>
        {loadingHosts ? <p className="hint" role="status">正在加载已保存主机…</p> : hostError ? <p className="field-error" role="alert">{hostError}</p>
          : chosenHosts.length ? <ul className="sftp-host-options">{chosenHosts.map((profile) => <li key={profile.id}>
            <button type="button" disabled={pickingLocal} onClick={() => openHost(profile)}><Icon name="server" /><span><strong><bdi>{profile.name}</bdi></strong>
              <small><bdi>{profile.username}@{addressLabel(profile)}</bdi></small></span></button>
          </li>)}</ul> : <p className="hint">{hosts.length ? '没有匹配的主机。' : '暂无已保存主机。'}</p>}
        <div className="sftp-chooser-footer"><button className="tool-button" type="button" disabled={pickingLocal} onClick={openHosts}>管理主机</button>
          {connection.current && <button className="tool-button" type="button" title={reserved ? '请先完成或取消相关传输' : undefined}
            disabled={reserved || listing || editing || !!edit || pickingLocal} onClick={() => { setChooser(false); void disconnect(); }}>
            <Icon name="unlink" />{status.type === 'connecting' ? '取消连接' : status.type === 'closeFailed' ? '重试关闭' : local ? '关闭本地文件夹' : '断开连接'}
          </button>}
        </div>
      </div>}
      {nextHost && <section className="notice warning sftp-pane-notice" aria-labelledby={`${prefix}-switch`}>
        <h3 id={`${prefix}-switch`}>切换到 <bdi>{nextHost.name}</bdi></h3>
        <p>{reserved ? '请先完成或取消与此栏相关的传输。' : editing || edit ? '请先完成或取消当前文件操作。' : '切换将关闭此栏的当前位置或连接请求。'}</p>
        <div className="notice-actions">
          <button className="button primary small" type="button" disabled={reserved || listing || editing || !!edit || pickingLocal || status.type === 'closing'} onClick={() => { void disconnect(nextHost); }}>确认切换</button>
          <button className="button secondary small" type="button" disabled={status.type === 'closing'} onClick={() => { setNextHost(undefined); focus(chooserButton.current); }}>保留当前位置</button>
        </div>
      </section>}
      {host && !directory && !connectionBusy && status.type !== 'unknownHost' && !nextHost && <form className="drawer-section sftp-connection" key={`${host.id}-${secretVersion}`} ref={connectForm} onSubmit={submit}>
        <fieldset className="form-fields" disabled={pickingLocal || !!chooser}>
          <legend className="section-title">SFTP 凭据</legend>
          <p className="auth-description">认证方式：{host.authMethod === 'password' ? '密码' : '私钥'}</p>
          {host.hasStoredCredential ? <p className="auth-description">将使用系统凭据库中的凭据。</p> : <CredentialFields method={host.authMethod} />}
          {host.hasStoredCredential && host.needsPassphrase && <label>私钥口令<input name="storedKeyPassphrase" type="password" autoComplete="off" required maxLength={256} placeholder="输入此次连接的口令" /></label>}
          {(!host.hasStoredCredential || host.needsPassphrase) && <p className="hint">此处输入的凭据仅用于本次连接。</p>}
        </fieldset>
        <button className="button primary" type="submit" disabled={pickingLocal || chooser}>{status.type === 'idle' ? '连接 SFTP' : '重新连接 SFTP'}</button>
      </form>}
      {host && status.type === 'unknownHost' && !nextHost && <section className="notice warning sftp-pane-notice" aria-labelledby={`${prefix}-fingerprint`}>
        <h3 id={`${prefix}-fingerprint`} ref={fingerprintHeading} tabIndex={-1}>确认主机指纹</h3>
        <p>首次连接 <bdi>{addressLabel(host)}</bdi>。请通过独立可信的渠道核对完整指纹，不一致就不要连接。</p>
        <code className="fingerprint">{status.fingerprint}</code>
        <div className="notice-actions">
          <button className="button primary small" type="button" disabled={pickingLocal || chooser} onClick={() => { void connect(host, status.credentials, status.fingerprint); }}>信任并重新连接</button>
          <button className="button secondary small" type="button" disabled={pickingLocal || chooser} onClick={() => {
            setSecretVersion((value) => value + 1);
            setStatus({ type: 'cancelled' });
            window.requestAnimationFrame(() => connectForm.current?.querySelector<HTMLElement>('input, button[type=submit]')?.focus());
          }}>取消</button>
        </div>
      </section>}
      {host && status.type === 'hostKeyChanged' && <section className="notice danger sftp-pane-notice" role="alert">
        <h3>连接已阻止</h3>
        <p><bdi>{addressLabel(host)}</bdi> 的主机密钥已变更。请向管理员核实，本应用不会覆盖已信任的指纹。</p>
        <dl><dt>已信任指纹</dt><dd><code className="fingerprint">{status.expected}</code></dd>
          <dt>本次收到的指纹</dt><dd><code className="fingerprint">{status.actual}</code></dd></dl>
      </section>}
      {(status.type === 'error' || status.type === 'closeFailed') && <p className="notice danger sftp-pane-notice" role="alert">{status.message}</p>}
      {(!directory && !host && !nextHost && !chooser && !connectionBusy) && <div className="sftp-empty sftp-location-empty">
        <Icon name="folder" size={28} /><h3>选择文件位置</h3><p>每一栏都可以独立浏览本地文件或远程主机。</p>
        <button className="button secondary small" type="button" onClick={toggleChooser}>选择位置</button>
      </div>}
      {directory && <>
        <div className="sftp-navigation">
          <div className="sftp-directory-actions" role="group" aria-label={`${sideLabel}目录操作`}>
            <button className="icon-button" type="button" title="后退 (Alt+←)" aria-label="后退" disabled={browseBusy || history.index <= 0} onClick={() => travel(-1)}><Icon name="arrowLeft" /></button>
            <button className="icon-button" type="button" title="前进 (Alt+→)" aria-label="前进" disabled={browseBusy || history.index + 1 >= history.paths.length} onClick={() => travel(1)}><Icon name="arrowRight" /></button>
            <button className="icon-button" type="button" title="上一级" aria-label="上一级" disabled={browseBusy || !parent} onClick={() => { if (parent) void list(parent); }}><Icon name="arrowUp" /></button>
            <button className="icon-button" type="button" title={local ? '返回所选根目录' : '主目录'} aria-label={local ? '返回所选根目录' : '主目录'} disabled={browseBusy || directory.path === root} onClick={() => { void list(root); }}><Icon name="home" /></button>
            <button className="icon-button" type="button" title="刷新 (F5)" aria-label="刷新" disabled={browseBusy} onClick={() => { void list(directory.path, 'refresh'); }}><Icon name="refresh" /></button>
            <button className="icon-button" type="button" title="新建文件夹" aria-label="新建文件夹" disabled={browseBusy} onClick={(event) => startEdit({ type: 'create' }, event.currentTarget)}><Icon name="folderPlus" /></button>
            <button className="icon-button" type="button" title="显示隐藏文件" aria-label="显示隐藏文件" aria-pressed={showHidden} onClick={() => { setShowHidden(!showHidden); resetSelection(); }}><Icon name="eye" /></button>
            {!local && location && <button className="icon-button" type="button" title="从本地选择文件上传" aria-label="从本地选择文件上传" disabled={browseBusy} onClick={() => addJobs([{ type: 'upload', target: location }])}><Icon name="upload" /></button>}
            <button className="icon-button sftp-more" type="button" title="更多文件操作" aria-label="更多文件操作" aria-haspopup="menu" disabled={!!edit || chooser || !!nextHost}
              onClick={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                showMenu({ clientX: box.left, clientY: box.bottom + 3 }, event.currentTarget, visibleSelected[0]);
              }}><Icon name="ellipsis" /></button>
          </div>
          <form className="sftp-path" onSubmit={(event) => {
            event.preventDefault();
            if (browseBusy) return;
            if (!pathText || (!local && pathText !== '.' && !pathText.startsWith('/'))) {
              setListError(local ? '请输入本地目录路径。' : '请输入以 / 开头的绝对路径，或用 . 前往主目录。');
              return;
            }
            void list(pathText, 'new', true);
          }}>
            <Icon name="folder" /><input ref={pathInput} aria-label={`${sideLabel}路径`} aria-describedby={listError ? `${prefix}-list-error` : undefined} dir="ltr" title={directory.path}
              spellCheck={false} autoCapitalize="none" autoComplete="off" value={pathText} disabled={browseBusy} onChange={(event) => setPathText(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') { setPathText(directory.path); setListError(''); } }} />
            <button className="icon-button" type="submit" title="前往路径" aria-label="前往路径" disabled={browseBusy}><Icon name="arrowRight" size={14} /></button>
          </form>
          <label className="sftp-search sftp-file-search"><Icon name="search" size={14} /><input type="search" aria-label="搜索当前目录" placeholder="搜索当前目录" value={search}
            onChange={(event) => { setSearch(event.target.value); resetSelection(); }} /></label>
        </div>
        {edit && <form className="sftp-edit" ref={(node) => { editPanel.current = node; }} onSubmit={(event) => { void submitEdit(event); }} onKeyDown={(event) => {
          if (event.key === 'Escape' && !editing) { event.preventDefault(); event.stopPropagation(); closeEdit(); }
        }}>
          {edit.type === 'delete' ? <>
            <h3>永久删除 {edit.names.length} 项？</h3>
            <p>位置：<bdi>{directory.path}</bdi>。只可删除普通文件或空文件夹，无法撤销。</p>
            <ul className="sftp-delete-list">{edit.names.map((name) => <li key={name}><bdi>{name}</bdi></li>)}</ul>
            <div className="notice-actions"><button className="button secondary small sftp-delete-cancel" type="button" disabled={editing} onClick={closeEdit}>取消</button>
              <button className="button destructive small" type="submit" disabled={editing || locked}>{editing ? '正在删除…' : '永久删除'}</button></div>
          </> : <>
            <label htmlFor={`${prefix}-edit-name`}>{edit.type === 'create' ? '新建文件夹' : <>重命名 <bdi>{edit.name}</bdi></>}</label>
            <div className="sftp-edit-fields"><input id={`${prefix}-edit-name`} name="name" spellCheck={false} autoCapitalize="none" required maxLength={4096}
              defaultValue={edit.type === 'rename' ? edit.name : ''} readOnly={editing} aria-describedby={editError ? `${prefix}-edit-error` : undefined} />
              <button className="button primary small" type="submit" disabled={editing || locked}>{editing ? '正在保存…' : '保存'}</button>
              <button className="button secondary small" type="button" disabled={editing} onClick={closeEdit}>取消</button></div>
          </>}
          {editError && <p className="field-error" id={`${prefix}-edit-error`} role="alert">{editError}</p>}
        </form>}
        {(listing || listError || directory.truncated || editNotice) && <div className="sftp-directory-notices">
          {listing && <p className="hint" role="status">正在读取目录…</p>}
          {listError && <p className="field-error" id={`${prefix}-list-error`} role="alert">{listError}</p>}
          {directory.truncated && <p className="notice warning" role="status">仅显示部分目录条目。</p>}
          {editNotice && <p className="hint" role="status"><bdi>{editNotice}</bdi></p>}
        </div>}
        <div className="sftp-table-wrap" aria-busy={listing} onContextMenu={(event) => { event.preventDefault(); showMenu(event, grid.current ?? event.currentTarget); }}>
          <table className="sftp-table" role="grid" aria-labelledby={`${prefix}-title`} aria-multiselectable="true" tabIndex={visible.length ? -1 : 0} ref={grid}
            onKeyDown={(event) => { if (event.target === event.currentTarget) gridKeys(event); }}>
            <thead><tr>{(['name', 'size', 'modified'] as const).map((key) => <th scope="col" key={key} aria-sort={sort.key === key ? sort.descending ? 'descending' : 'ascending' : undefined}>
              <button type="button" onClick={() => setSort({ key, descending: key === sort.key && !sort.descending })}>{sortLabels[key]}
                {sort.key === key && <span className={`sftp-sort-arrow${sort.descending ? ' descending' : ''}`}><Icon name="chevronDown" size={12} /></span>}</button>
            </th>)}</tr></thead>
            <tbody>{visible.map((entry) => <tr key={entry.name} ref={(node) => { if (node) rowNodes.current.set(entry.name, node); else rowNodes.current.delete(entry.name); }}
              aria-selected={selected.includes(entry.name)} tabIndex={entry.name === currentName ? 0 : -1} draggable={canCopy && !browseBusy && eligible([entry])}
              onClick={(event) => { if (!browseBusy) { selectEntry(entry, event); event.currentTarget.focus(); } }} onDoubleClick={() => openEntry(entry)} onKeyDown={gridKeys}
              onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); showMenu(event, event.currentTarget, entry); }}
              onDragStart={(event) => {
                const targets = selected.includes(entry.name) ? visibleSelected : [entry];
                if (!location || !eligible(targets) || !canCopy || browseBusy) { event.preventDefault(); return; }
                if (!selected.includes(entry.name)) selectEntry(entry, { shiftKey: false, ctrlKey: false, metaKey: false });
                event.dataTransfer.effectAllowed = 'copy';
                event.dataTransfer.setData(internalDrag, 'copy');
                startDrag({ location, names: targets.map(({ name }) => name) });
              }} onDragEnd={() => startDrag(undefined)}>
              <td><div className="sftp-entry" data-kind={entry.kind}>
                <Icon name={entry.kind === 'directory' ? 'folder' : entry.kind === 'file' ? 'file' : 'info'} />
                <bdi title={entry.name}>{entry.name}</bdi><span className="sftp-sr-only"> ({entryLabels[entry.kind]})</span>
              </div></td>
              <td>{entry.kind === 'file' && entry.size !== null ? fileSize(entry.size) : '—'}</td><td>{modificationTime(entry.modified)}</td>
            </tr>)}</tbody>
          </table>
          {!visible.length && <div className="sftp-empty"><Icon name={query ? 'search' : 'folder'} size={24} />
            <p>{listing ? '正在加载目录' : query ? '没有匹配的条目' : entries.length ? '此目录只有隐藏条目' : '此目录为空'}</p>
          </div>}
          {over && drag && <div className="sftp-drop-note">复制 {drag.names.length} 项到此目录</div>}
        </div>
        <footer className="sftp-directory-footer" role="status"><span>{visible.length} 项{visible.length !== entries.length && `（共 ${entries.length} 项）`}</span>
          {visibleSelected.length > 0 && <span>{visibleSelected.length} 项已选</span>}
          {locked && <span>传输中，目录操作暂不可用</span>}
        </footer>
      </>}
    </div>
    {menu && active && createPortal(<div className="sftp-context-menu menu-popover" role="menu" aria-label={`${sideLabel}文件操作`} ref={menuPanel}
      style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 218)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 280)) }}
      onKeyDown={(event) => {
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'Escape') { event.preventDefault(); dismissMenu(); focus(menu.trigger); }
        else if (event.key === 'Tab') { event.preventDefault(); dismissMenu(); focus(menu.trigger); }
        else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
        }
      }}>
      {menu.entries.length === 1 && menu.entries[0]?.kind === 'directory' && <button role="menuitem" type="button" disabled={browseBusy} onClick={() => { dismissMenu(); openEntry(menu.entries[0]); }}><Icon name="folder" />打开文件夹</button>}
      {!local && menu.entries.length === 1 && menu.entries[0]?.kind === 'file' && <>
        <button role="menuitem" type="button" disabled={browseBusy || !eligible(menu.entries)} onClick={() => { dismissMenu(); focus(menu.trigger); openEntry(menu.entries[0]); }}><Icon name="file" />打开</button>
        <button role="menuitem" type="button" disabled={browseBusy || !eligible(menu.entries)} onClick={() => {
          dismissMenu(); focus(menu.trigger); if (menu.entries[0]) void editRemote(menu.entries[0], true);
        }}><Icon name="external" />选择编辑器…</button>
      </>}
      {menu.entries.length > 0 && <>
        <button role="menuitem" type="button" disabled={browseBusy || !canCopy || !eligible(menu.entries)} onClick={() => { copyEntries(menu.entries); dismissMenu(); focus(menu.trigger); }}><Icon name="copy" />复制到另一栏</button>
        {!local && location && menu.entries.length === 1 && menu.entries[0]?.kind === 'file' && <button role="menuitem" type="button" disabled={browseBusy} onClick={() => {
          if (menu.entries[0]) addJobs([{ type: 'download', source: location, name: menu.entries[0].name }]);
          dismissMenu(); focus(menu.trigger);
        }}><Icon name="download" />下载到本地文件…</button>}
        <button role="menuitem" type="button" disabled={browseBusy || menu.entries.length !== 1 || !eligible(menu.entries)} onClick={() => {
          if (menu.entries[0]) startEdit({ type: 'rename', name: menu.entries[0].name }, menu.trigger);
        }}><Icon name="pencil" />重命名</button>
        <button role="menuitem" type="button" disabled={browseBusy || !eligible(menu.entries)} onClick={() => startEdit({ type: 'delete', names: menu.entries.map(({ name }) => name) }, menu.trigger)}><Icon name="trash" />删除…</button>
      </>}
      <button role="menuitem" type="button" disabled={browseBusy} onClick={() => startEdit({ type: 'create' }, menu.trigger)}><Icon name="folderPlus" />新建文件夹</button>
      <button role="menuitem" type="button" disabled={browseBusy} onClick={() => { dismissMenu(); focus(menu.trigger); if (directory) void list(directory.path, 'refresh'); }}><Icon name="refresh" />刷新</button>
    </div>, document.body)}
  </section>;
}
