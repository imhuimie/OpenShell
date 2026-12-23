import { Channel, invoke } from '@tauri-apps/api/core';
import { WorkspaceDialog } from './command-palette';
import { useEffect, useEffectEvent, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { CredentialFields, credentialLoader } from './credentials';
import { proxyIdentity } from './host-transfer';
import { addressLabel, errorMessage, jumpPath, proxyLabel, type HostList, type HostProfile } from './hosts';
import { Icon } from './icons';
import { defaultDirectory, saveDirectory } from './sftp-directory';
import type { Auth, JumpSession } from './session';

type Routes = {
  hostList: HostList;
  jumpOptions: (host: HostProfile) => { gateway: string; jumpSessions: (JumpSession & { number: number })[] };
};

type Side = 'left' | 'right';
type Entry = { name: string; kind: 'directory' | 'file' | 'other'; size: number | null; modified: number | null; hidden?: boolean; symlink?: boolean; permissions?: number | null };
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
  | (Extract<ConnectResult, { type: 'unknownHost' }> & { credentials: Credentials; jumpSessionId?: string })
  | Extract<ConnectResult, { type: 'hostKeyChanged' }>;
type Connection = { id: string; issued: boolean } & ({ type: 'remote'; hostIdentity: string; jumpSessionId?: string } | { type: 'local' });
type Endpoint = Pick<Connection, 'type' | 'id'> & { path: string };
type Location = { endpoint: Endpoint; side: Side; label: string; hostIdentity?: string };
type CopySource = { location: Location; names: string[] };
type PointerDrag = { id: number; x: number; y: number; source: CopySource; started: boolean };
type DropEvent = { type: 'leave' } | ({ x: number; y: number } & ({ type: 'hover' | 'tooMany' } | { type: 'drop'; token: string }));
type DroppedEntry = { id: string; name: string };
type DeletePreview = { planId: string; files: number; directories: number };
type DeleteResult = { deleted: number; total: number; failure: { path: string; message: string; outcomeUnknown: boolean } | null };
type EditSession = { id: string; location: Location; name: string };
type EditStatus = { changed: boolean; connected: boolean };
type Progress = { received: number; total: number | null; name?: string; bytesPerSecond?: number };

type Conflict = 'ask' | 'keepBoth' | 'replace';
type JobRequest =
  | { type: 'copy'; source: Location; target: Location; name: string; conflict: Conflict }
  | { type: 'dropped'; sourceId: string; target: Location; name: string; conflict: Conflict }
  | { type: 'upload'; target: Location }
  | { type: 'download'; source: Location; name: string };
type JobState = 'queued' | 'running' | 'cancelling' | 'conflict' | 'saved' | 'skipped' | 'cancelled' | 'error';
type Job = { id: string; batchId: string; request: JobRequest; state: JobState; name?: string; progress?: Progress; error?: string; canReplace?: boolean; retryable?: boolean; retrying?: boolean };
type TransferResult = { type: 'saved'; name?: string } | { type: 'cancelled' } | { type: 'conflict'; name: string; canReplace: boolean }
  | { type: 'disconnected'; message: string; sourceClosed: boolean; targetClosed: boolean; retryable: boolean };
type Edit = { type: 'create' } | { type: 'rename'; name: string } | { type: 'delete'; names: string[]; recursive?: boolean; preview?: DeletePreview };
type SortKey = 'name' | 'size' | 'modified' | 'kind';
type History = { paths: string[]; index: number };
type Menu = { x: number; y: number; entries: Entry[]; trigger: HTMLElement };
type PaneHandle = SftpWorkspaceHandle & {
  refresh: (endpoint: Endpoint) => void; transportError: (endpoint: Endpoint, error: unknown) => void;
  acceptsDrop: () => boolean;
  acceptsPointerDrop: () => boolean;
};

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
const sortLabels: Record<SortKey, string> = { name: '名称', modified: '修改时间', size: '大小', kind: '类型' };
const entryLabels: Record<Entry['kind'], string> = { directory: '文件夹', file: '文件', other: '其他' };
const closedConnection = 'SFTP 连接已关闭。';
const sizeNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const modifiedDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const nameOrder = new Intl.Collator('zh-CN', { numeric: true });
const sizeUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];

function entryType(entry: Entry) {
  return entry.symlink ? '链接' : entryLabels[entry.kind];
}

function unixPermissions(mode: number) {
  return Array.from({ length: 9 }, (_, index) => {
    const bit = 8 - index;
    const granted = !!(mode & (1 << bit));
    if ((bit === 6 && (mode & 0o4000)) || (bit === 3 && (mode & 0o2000))) return granted ? 's' : 'S';
    if (bit === 0 && mode & 0o1000) return granted ? 't' : 'T';
    return granted ? 'rwx'[index % 3] : '-';
  }).join('');
}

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

function breadcrumbs(path: string) {
  const windowsRoot = /^(?:\\\\\?\\UNC\\[^\\]+\\[^\\]+\\|\\\\[^\\]+\\[^\\]+\\|(?:\\\\\?\\)?[A-Za-z]:\\)/i.exec(path)?.[0];
  const root = windowsRoot ?? '/';
  const separator = windowsRoot ? '\\' : '/';
  const crumbs = [{ name: root.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, ''), path: root }];
  let previous = root;
  for (const name of path.slice(root.length).split(separator).filter(Boolean)) {
    previous = childPath(previous, name);
    crumbs.push({ name, path: previous });
  }
  return crumbs;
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
function isCopy(request: JobRequest) { return request.type === 'copy' || request.type === 'dropped'; }
function releaseDropIds(ids: string[]) { if (ids.length) void invoke('sftp_release_dropped', { ids }).catch(() => {}); }
function matches(first: Endpoint | undefined, second: Endpoint) { return first?.id === second.id && first.type === second.type && first.path === second.path; }

function retryLocation(current: Location | undefined, original: Location) {
  if (!current || current.endpoint.path !== original.endpoint.path || current.endpoint.type !== original.endpoint.type) return;
  if (current.endpoint.id === original.endpoint.id || (original.hostIdentity && current.hostIdentity === original.hostIdentity)) return current;
}

function retryCopy(job: Job, locations: Partial<Record<Side, Location>>): JobRequest | undefined {
  const { request } = job;
  if (job.state !== 'error' || !job.retryable || request.type !== 'copy') return;
  const source = retryLocation(locations[request.source.side], request.source);
  const target = retryLocation(locations[request.target.side], request.target);
  if (source && target) return { ...request, source, target, conflict: 'ask' };
}

export function SftpWorkspace({ active, desktop, openHosts, ref, ...routes }: Routes & {
  active: boolean; desktop: boolean; openHosts: () => void; ref: Ref<SftpWorkspaceHandle>;
}) {
  const left = useRef<PaneHandle>(null);
  const right = useRef<PaneHandle>(null);
  const panes = { left, right };
  const locations = useRef<Partial<Record<Side, Location>>>({});
  const liveQueue = useRef<Job[]>([]);
  const running = useRef<Job | undefined>(undefined);
  const changes = useRef<Partial<Record<Side, { endpoint: Endpoint; batchId: string }>>>({});
  const busySides = useRef(new Set<Side>());
  const pickerOpen = useRef(false);
  const mounted = useRef(true);
  const [endpoints, setEndpoints] = useState(locations.current);
  const [queue, setQueue] = useState<Job[]>([]);
  const [activity, setActivity] = useState(0);
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueFilter, setQueueFilter] = useState('全部');
  const [queueSearch, setQueueSearch] = useState('');
  const [retryIds, setRetryIds] = useState<string[]>([]);
  function resetQueueFilter() {
    setQueueFilter('全部');
    setQueueSearch('');
  }
  const queueHeading = useRef<HTMLHeadingElement>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editSessions, setEditSessions] = useState<EditSession[]>([]);
  const [drag, setDrag] = useState<CopySource>();
  const pointerDrag = useRef<PointerDrag | undefined>(undefined);
  const [pointerOver, setPointerOver] = useState<Side>();
  const suppressDragClick = useRef(false);
  const [dropSide, setDropSide] = useState<Side>();
  const [dropError, setDropError] = useState('');
  const [dropEnabled, setDropEnabled] = useState(false);


  useImperativeHandle(ref, () => ({ open: (host) => right.current?.open(host) }));
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (running.current) void cancelJob(running.current).catch(() => {});
      releaseDropIds(liveQueue.current.flatMap((job) => waiting(job) && job.request.type === 'dropped' ? [job.request.sourceId] : []));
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

  function sideAt(x: number, y: number): Side | undefined {
    const side = document.elementFromPoint(x, y)?.closest<HTMLElement>('.sftp-pane[data-side]')?.dataset.side;
    return side === 'left' || side === 'right' ? side : undefined;
  }

  function pointerTarget(event: { clientX: number; clientY: number }, source: CopySource) {
    const side = sideAt(event.clientX, event.clientY);
    return side && side !== source.location.side && panes[side].current?.acceptsPointerDrop() ? side : undefined;
  }

  function clearPointerDrag() {
    pointerDrag.current = undefined;
    setPointerOver(undefined);
    selectDrag(undefined);
  }

  const receiveDrop = useEffectEvent(async (event: DropEvent) => {
    if (!mounted.current || !active) return;
    const side = event.type === 'leave' ? undefined : sideAt(event.x, event.y);
    const target = side && panes[side].current?.acceptsDrop() ? locations.current[side] : undefined;
    setDropSide(event.type === 'hover' ? target?.side : undefined);
    if (!target || target.endpoint.type !== 'remote') return;
    if (event.type === 'tooMany') { setDropError('一次最多拖入 128 项，请分批上传。'); return; }
    if (event.type !== 'drop') return;
    setDropError('');
    try {
      const entries = await invoke<DroppedEntry[]>('sftp_claim_drop', { token: event.token });
      if (!mounted.current || locations.current[target.side]?.endpoint.id !== target.endpoint.id) {
        releaseDropIds(entries.map(({ id }) => id));
        return;
      }
      addJobs(entries.map(({ id, name }) => ({ type: 'dropped', sourceId: id, name, target, conflict: 'ask' })));
    } catch (error) {
      if (mounted.current) setDropError(errorMessage(error, '无法读取拖入项，请重新拖入。'));
    }
  });

  useEffect(() => {
    if (!desktop || !active) return;
    setDropSide(undefined);
    const onEvent = new Channel<DropEvent>((event) => { void receiveDrop(event); });
    let listening = true;
    void invoke('sftp_watch_drops', { onEvent }).then(() => {
      if (listening) setDropEnabled(true);
    }).catch(() => {
      if (listening) setDropEnabled(false);
    });
    return () => { listening = false; };
  }, [active, desktop]);

  function replaceQueue(next: Job[]) {
    liveQueue.current = next;
    setQueue(next);
  }

  function updateJob(id: string, change: Partial<Job>) {
    const previous = liveQueue.current.find((job) => job.id === id);
    if (!previous) return;
    const next = { ...previous, ...change };
    if (previous.request.type === 'dropped' && waiting(previous) && !waiting(next)) releaseDropIds([previous.request.sourceId]);
    replaceQueue(liveQueue.current.map((job) => job.id === id ? next : job));
  }

  function addJobs(requests: JobRequest[]) {
    const batchId = crypto.randomUUID();
    replaceQueue([...liveQueue.current, ...requests.map((request): Job => ({
      id: crypto.randomUUID(), batchId, request, state: 'queued', name: 'name' in request ? request.name : undefined,
    }))]);
    resetQueueFilter();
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
    setDrag(source);
  }

  const cancelPointerDrag = useEffectEvent(() => { clearPointerDrag(); });
  useEffect(() => {
    if (!active) return;
    function blur() { cancelPointerDrag(); }
    function key(event: globalThis.KeyboardEvent) { if (event.key === 'Escape') cancelPointerDrag(); }
    function up() { if (pointerDrag.current) cancelPointerDrag(); }
    window.addEventListener('blur', blur);
    window.addEventListener('keydown', key);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('blur', blur);
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerup', up);
      cancelPointerDrag();
    };
  }, [active]);

  async function cancelJob(job: Job) {
    const request = job.request;
    if (request.type === 'copy' || request.type === 'dropped') await invoke('sftp_cancel_copy', { transferId: job.id });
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
    if ((job.request.type !== 'copy' && job.request.type !== 'dropped') || job.state !== 'conflict') return;
    if (conflict === 'skip') updateJob(job.id, { state: 'skipped' });
    else if (conflict !== 'replace' || job.canReplace) updateJob(job.id, { id: crypto.randomUUID(), state: 'queued', progress: undefined, canReplace: undefined, request: { ...job.request, conflict } });
  }

  function retry(ids: string[]) {
    const selected = new Set(ids);
    const batchId = crypto.randomUUID();
    const retrying: Job[] = [];
    for (const job of liveQueue.current) {
      if (!selected.has(job.id)) continue;
      const request = retryCopy(job, locations.current);
      if (!request) return;
      retrying.push({ id: crypto.randomUUID(), batchId, request, name: job.name, state: 'queued', retrying: true });
    }
    if (!retrying.length || retrying.length !== selected.size) return;
    replaceQueue([...liveQueue.current.filter(job => !selected.has(job.id)), ...retrying]);
    resetQueueFilter();
    setRetryIds([]);
    queueHeading.current?.focus();
  }

  async function run(job: Job) {
    const request = job.request;
    running.current = job;
    updateJob(job.id, { state: 'running' });
    let outcome: Partial<Job>;
    try {
      let first: { time: number; bytes: number } | undefined;
      const onProgress = new Channel<Progress>((progress) => {
        if (running.current !== job) return;
        const now = performance.now();
        if (!first || progress.received < first.bytes) first = { time: now, bytes: progress.received };
        const elapsed = now - first.time;
        const bytesPerSecond = elapsed >= 500 ? (progress.received - first.bytes) * 1000 / elapsed : undefined;
        updateJob(job.id, { progress: { ...progress, bytesPerSecond }, name: job.request.type === 'upload' ? progress.name ?? job.name : job.name });
      });
      const args = { transferId: job.id, onProgress };
      const reply = request.type === 'copy'
        ? await invoke<TransferResult>('sftp_copy', { ...args, source: request.source.endpoint, target: request.target.endpoint, name: request.name, conflict: request.conflict })
        : request.type === 'dropped'
          ? await invoke<TransferResult>('sftp_copy_dropped', { ...args, sourceId: request.sourceId, target: request.target.endpoint, conflict: request.conflict })
          : request.type === 'upload'
            ? await invoke<TransferResult>('sftp_upload', { ...args, id: request.target.endpoint.id, directory: request.target.endpoint.path })
            : await invoke<TransferResult>('sftp_download', { ...args, id: request.source.endpoint.id, path: childPath(request.source.endpoint.path, request.name) });
      if (reply.type === 'disconnected') {
        const source = from(request);
        const target = to(request);
        if (source && reply.sourceClosed) panes[source.side].current?.transportError(source.endpoint, closedConnection);
        if (target && reply.targetClosed) panes[target.side].current?.transportError(target.endpoint, closedConnection);
        outcome = { state: 'error', error: reply.message, retryable: reply.retryable };
      } else {
        outcome = { state: reply.type, error: undefined, ...('name' in reply && reply.name !== undefined ? { name: reply.name } : {}),
          ...(reply.type === 'conflict' ? { canReplace: reply.canReplace } : {}) };
      }
    } catch (error) {
      outcome = { state: 'error', error: errorMessage(error, request.type === 'copy' ? '未能确认传输结果。' : '未能传输。') };
      if (mounted.current) {
        const source = from(request);
        const target = to(request);
        if (request.type === 'dropped' && typeof error === 'string' && error.startsWith('SFTP 目标连接已关闭。')) {
          panes[request.target.side].current?.transportError(request.target.endpoint, closedConnection);
        } else if (!isCopy(request)) {
          const location = source ?? target!;
          panes[location.side].current?.transportError(location.endpoint, error);
        }
      }
    }
    if (running.current !== job) return;
    running.current = undefined;
    const target = to(request);
    if (target && (outcome.state === 'saved' || (outcome.state === 'error' && !outcome.retryable))) {
      changes.current[target.side] = { endpoint: target.endpoint, batchId: job.batchId };
    }
    updateJob(job.id, outcome);
  }

  useEffect(() => {
    if (running.current) return;
    const next = liveQueue.current.find(waiting);
    const ready = next?.state === 'queued' ? next : undefined;
    const involved = next && [from(next.request), to(next.request)];
    const disconnected = involved?.some((location) => location && locations.current[location.side]?.endpoint.id !== location.endpoint.id);
    const moved = ready?.retrying && involved?.some((location) => location && !matches(locations.current[location.side]?.endpoint, location.endpoint));
    if (next && (disconnected || moved)) {
      updateJob(next.id, { state: 'error', retryable: next.request.type === 'copy',
        error: moved ? '源或目标目录已变化，未开始重试。' : next.request.type === 'dropped' ? '目标已断开，请重新连接后重新拖入。' : '源或目标已断开。' });
      return;
    }
    const blocked = involved?.some((location) => location && busySides.current.has(location.side));
    const nextTarget = ready && !blocked && (!pickerOpen.current || isCopy(ready.request)) ? to(ready.request) : undefined;
    for (const side of ['left', 'right'] as const) {
      const changed = changes.current[side];
      if (!changed) continue;
      if (!matches(locations.current[side]?.endpoint, changed.endpoint)) {
        delete changes.current[side];
        continue;
      }
      if (nextTarget?.side === side && ready?.batchId === changed.batchId && matches(nextTarget.endpoint, changed.endpoint)) continue;
      if (!busySides.current.has(side)) {
        delete changes.current[side];
        panes[side].current?.refresh(changed.endpoint);
      }
    }
    if (!ready || (pickerOpen.current && !isCopy(ready.request))) return;
    if (involved?.some((location) => location && busySides.current.has(location.side))) return;
    void run(ready);
  }, [queue, activity, endpoints]);

  function trackEdit(edit: EditSession) {
    setEditSessions((sessions) => sessions.some(({ id }) => id === edit.id) ? sessions : [...sessions, edit]);
    setEditorOpen(true);
    setQueueOpen(false);
  }

  const conflicts = queue.filter((job) => job.state === 'conflict');
  const failures = queue.filter((job) => job.state === 'error');
  const pending = queue.filter((job) => waiting(job) && job.state !== 'conflict').length;
  const completed = queue.filter((job) => job.state === 'saved').length;
  const queueSummary = [pending && `${pending} 项待处理`, conflicts.length && `${conflicts.length} 项冲突`,
    failures.length && `${failures.length} 项失败`, completed && `${completed} 项已完成`].filter(Boolean).join(' · ');
  const needle = queueSearch.trim().toLowerCase();
  const displayedQueue = [...conflicts, ...failures, ...queue.filter(job => job.state !== 'conflict' && job.state !== 'error')].filter(job => {
    if (needle && ![job.name, job.error, from(job.request)?.label, to(job.request)?.label].some(text => text?.toLowerCase().includes(needle))) return false;
    switch (queueFilter) {
      case '进行中': return waiting(job) && job.state !== 'conflict';
      case '冲突': return job.state === 'conflict';
      case '失败': return job.state === 'error';
      case '可重试': return !!retryCopy(job, endpoints);
      case '已完成': return job.state === 'saved';
      case '取消或跳过': return job.state === 'skipped' || job.state === 'cancelled';
      default: return true;
    }
  });
  const retryable = displayedQueue.filter(job => retryCopy(job, endpoints));
  const clearing = new Set(displayedQueue.filter(job => !waiting(job)).map(job => job.id));
  const confirmedIds = new Set(retryIds);
  const confirmed = queue.filter(job => confirmedIds.has(job.id));
  const hiddenConflicts = conflicts.length - displayedQueue.filter(job => job.state === 'conflict').length;
  return <section className="vault-workspace sftp-workspace" role="tabpanel" id="panel-sftp" aria-labelledby="tab-sftp" hidden={!active}>
    <h1 className={desktop ? 'sftp-sr-only' : 'section-title'}>SFTP 文件</h1>

    {!desktop ? <div className="sftp-web-empty workspace-empty">
      <span className="item-icon"><Icon name="folder" size={22} /></span><h2>在桌面应用中使用 SFTP</h2>
      <p>请打开 OpenShell 桌面应用以浏览本地和远程目录并传输文件。</p>
    </div> : <>
      {dropError && <p className="field-error sftp-drop-error" role="alert">{dropError} <button className="tool-button" type="button" onClick={() => setDropError('')}>关闭提示</button></p>}
      <div className="sftp-panes" onPointerMove={(event) => {
        const candidate = pointerDrag.current;
        if (!candidate || candidate.id !== event.pointerId) return;
        if (!event.buttons) { clearPointerDrag(); return; }
        if (!candidate.started) {
          if (Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) < 6) return;
          // Windows native file drops replace WebView2’s HTML drag target.
          event.currentTarget.setPointerCapture(event.pointerId);
          candidate.started = true;
          selectDrag(candidate.source);
        }
        setPointerOver(pointerTarget(event, candidate.source));
      }} onPointerUp={(event) => {
        const candidate = pointerDrag.current;
        if (!candidate || candidate.id !== event.pointerId) return;
        if (candidate.started) {
          if (pointerTarget(event, candidate.source)) copy(candidate.source);
          suppressDragClick.current = true;
          window.setTimeout(() => { suppressDragClick.current = false; }, 0);
        }
        clearPointerDrag();
      }} onPointerCancel={clearPointerDrag} onClickCapture={(event) => {
        if (suppressDragClick.current) { event.preventDefault(); event.stopPropagation(); }
      }}>
        {(['left', 'right'] as const).map((side) => {
          const other = endpoints[otherSide[side]];
          const location = endpoints[side];
          const locked = queue.some((job) => (job.state === 'running' || job.state === 'cancelling') && touches(job.request, side));
          const reserved = queue.some((job) => waiting(job) && touches(job.request, side));
          const available = !!other && (!location || !matches(other.endpoint, location.endpoint));
          return <SftpPane {...routes} key={side} ref={panes[side]} side={side} active={active} nativeOver={dropSide === side} dropEnabled={dropEnabled} openHosts={openHosts} publish={publish}
            beginWork={beginWork} reservePicker={reservePicker} locked={locked} reserved={reserved}
            isReserved={() => liveQueue.current.some((job) => waiting(job) && touches(job.request, side))}
            canCopy={available && !!location} copy={copy} addJobs={addJobs} trackEdit={trackEdit} location={location}
            drag={pointerOver === side ? drag : undefined} startDrag={(event, source) => {
              pointerDrag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, source, started: false };
            }} />;
        })}
      </div>
      <div className="sftp-workspace-tools" aria-label="SFTP 工作区操作">
        {queueOpen && hiddenConflicts > 0 && <button className="tool-button" onClick={resetQueueFilter}>查看 {hiddenConflicts} 项冲突</button>}
        <p className="sftp-queue-summary" data-attention={conflicts.length > 0 || failures.length > 0} role="status" id="sftp-queue-summary">{queueSummary || (queue.length ? '没有待处理的传输' : '暂无传输')}</p>
        {editSessions.length > 0 && <button className="tool-button" type="button" aria-expanded={editorOpen} aria-controls="sftp-edit-sessions"
          onClick={() => { setEditorOpen(!editorOpen); setQueueOpen(false); }}><Icon name="pencil" />编辑文件<span className="sftp-count">{editSessions.length}</span></button>}
        <button className="tool-button" type="button" aria-expanded={queueOpen} aria-controls="sftp-queue" aria-describedby="sftp-queue-summary"
          onClick={() => { setQueueOpen(!queueOpen); setEditorOpen(false); }}><Icon name="list" />传输队列<Icon name="chevronDown" size={14} /></button>
      </div>
      <section id="sftp-queue" className="sftp-queue transfer-queue" aria-labelledby="sftp-queue-title" hidden={!queueOpen}>
        <header><h2 id="sftp-queue-title" ref={queueHeading} tabIndex={-1}>传输详情</h2>
          {!!queue.length && <>
            <select aria-label="筛选传输状态" value={queueFilter} onChange={e => setQueueFilter(e.target.value)}>
              {['全部', '进行中', '冲突', '失败', '可重试', '已完成', '取消或跳过'].map(label => <option key={label}>{label}</option>)}
            </select>
            <input type="search" aria-label="搜索传输任务" placeholder="文件、主机或错误" value={queueSearch} onChange={e => setQueueSearch(e.target.value)} />
            {retryable.length > 1 && <button className="tool-button" onClick={() => setRetryIds(retryable.map(job => job.id))}>重试 {retryable.length} 项</button>}
            {!!clearing.size && <button className="tool-button" type="button" onClick={() => {
              replaceQueue(liveQueue.current.filter(job => !clearing.has(job.id) || waiting(job)));
              resetQueueFilter();
            }}>{needle || queueFilter !== '全部' ? '清除筛选内已结束' : '清除已结束'}</button>}
          </>}
        </header>
        {active && !!retryIds.length && <WorkspaceDialog title="确认批量重试" close={() => setRetryIds([])}>
          <section className="tab-batch"><h2>重试以下 {retryIds.length} 项？</h2>
            <ul>{confirmed.map(job => <li key={job.id}><bdi>{job.name}</bdi><small>{from(job.request)?.label} · {from(job.request)?.endpoint.path} → {to(job.request)?.label} · {to(job.request)?.endpoint.path}</small></li>)}</ul>
            <p>仅重试已确认安全的复制，遇到同名条目时重新询问，不自动替换。</p>
            <footer><button className="button secondary" onClick={() => setRetryIds([])}>取消</button>
              <button className="button primary" disabled={confirmed.length !== retryIds.length || confirmed.some(job => !retryCopy(job, endpoints))} onClick={() => retry(retryIds)}>确认重试</button></footer>
          </section>
        </WorkspaceDialog>}
        {queue.length && !displayedQueue.length ? <p className="hint">没有匹配的传输。<button className="tool-button" onClick={resetQueueFilter}>显示全部</button></p>
          : queue.length ? <ul>{displayedQueue.map((job) => <TransferRow key={job.id} job={job} canRetry={!!retryCopy(job, endpoints)} retry={() => retry([job.id])}
          cancel={() => { void cancel(job); }} resolve={(mode) => resolveConflict(job, mode)} />)}</ul>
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
      if (request.current === token) {
        setStatus(undefined);
        setCheckError(errorMessage(error, '无法检测本地副本。请勿关闭编辑器，可用「另存为」保存副本。'));
      }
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
      {actionError && <p className="field-error" role="alert">{actionError} 请保留本地副本，核对远程文件后再操作。</p>}
      {checkError && <p className="field-error" role="alert">{checkError}</p>}
    </div>
    <div className="sftp-transfer-actions">
      <span className="sftp-badge" role="status">{busy ? discard ? '正在清理' : '正在回传' : checkError ? '检测失败' : actionError ? '操作失败' : !status ? checking ? '正在检测' : '未检测' : !status.connected ? '已断开' : status.changed ? '未回传更改' : saved ? '已回传' : '无更改'}</span>
      {discard ? <><button ref={discardCancel} className="button secondary small" type="button" disabled={busy} onClick={() => setDiscard(false)}>取消</button>
        <button className="button destructive small" type="button" disabled={busy} onClick={() => { void act('close'); }}>确认清理</button></>
        : <><button className="tool-button" type="button" disabled={busy || checking} onClick={() => void check()}>重新检测</button>
          <button className="button primary small" type="button" disabled={busy || locked || !status?.connected || !status.changed} onClick={() => { void act('upload'); }}>回传修改</button>
          <button className="button secondary small" type="button" disabled={busy} onClick={() => setDiscard(true)}>结束编辑…</button></>}
    </div>
  </li>;
}

function TransferRow({ job, canRetry, retry, cancel, resolve }: {
  job: Job; canRetry: boolean; retry: () => void; cancel: () => void; resolve: (conflict: Conflict | 'skip') => void;
}) {
  const [replacing, setReplacing] = useState(false);
  const replaceCancel = useRef<HTMLButtonElement>(null);
  const replaceTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (replacing) replaceCancel.current?.focus(); }, [replacing]);
  const { request, state, progress } = job;
  const source = from(request);
  const target = to(request);
  const name = job.name ?? '选择本地文件';
  const sourceLabel = source ? `${sides[source.side]} · ${source.label}` : request.type === 'dropped' ? '拖入的本机文件' : '本地文件选择器';
  const targetLabel = target ? `${sides[target.side]} · ${target.label}` : '本地保存位置';
  const route = `${sourceLabel} → ${targetLabel}`;
  const paths = `${sourceLabel}${source ? ` · ${source.endpoint.path}` : ''} → ${targetLabel}${target ? ` · ${target.endpoint.path}` : ''}`;
  const copyFailed = state === 'error' && request.type === 'copy';
  const statusLabel = !copyFailed ? jobLabels[state] : canRetry ? '可安全重试' : job.retryable ? '等待恢复原位置' : '不可从队列重试';
  return <li className="sftp-transfer" data-state={state} data-retryable={copyFailed && !!job.retryable}>
    <Icon name={request.type === 'dropped' ? 'upload' : request.type} />
    <div className="sftp-transfer-info">
      <strong title={name}><bdi>{name}</bdi></strong><small title={paths}>{route}</small>
      {state === 'conflict' && <p>{replacing ? <>永久替换 <bdi>{target?.endpoint.path}</bdi> 中的 <bdi>{name}</bdi>？现有文件将无法恢复。</>
        : job.canReplace ? '目标位置已有同名文件。可跳过、保留两者，或替换现有文件。' : '目标位置已有同名条目。可跳过，或使用新名称保留两者。'}</p>}
      {(state === 'running' || state === 'cancelling') && <div className="sftp-progress">
        <progress aria-label={`传输 ${name}`} max={progress?.total || 1}
          value={!progress || progress.total === null ? undefined : progress.total === 0 ? 1 : Math.min(progress.received, progress.total)} />
        {progress && <small>{fileSize(progress.received)}{progress.total !== null && ` / ${fileSize(progress.total)}`}
          {state === 'running' && !!progress.bytesPerSecond && <> · 平均 {fileSize(progress.bytesPerSecond)}/秒
            {progress.total !== null && progress.total > progress.received && ` · 约剩 ${Math.ceil((progress.total - progress.received) / progress.bytesPerSecond)} 秒`}</>}
        </small>}
      </div>}
      {job.error && <p className="field-error" role="alert">{job.error}</p>}
      {copyFailed && (job.retryable
        ? <p>{canRetry ? '可以手动重试，系统会重新检查名称冲突，不会自动覆盖。' : <>请让两栏回到原位置后重试：<bdi>{paths}</bdi>。原本机文件夹授权若已失效，请重新发起复制。</>}</p>
        : <p>如果无法确认写入结果，请先核对目标位置 <bdi>{target?.endpoint.path}</bdi> 的文件，再决定是否重新复制。</p>)}
    </div>
    <div className="sftp-transfer-actions">
      <span className="sftp-badge" role="status">{statusLabel}</span>
      {canRetry && <button className="button secondary small" type="button" aria-label={`重试 ${name}`} onClick={retry}>重试</button>}
      {state === 'conflict' && (replacing ? <><button ref={replaceCancel} className="button secondary small" type="button" onClick={() => {
        setReplacing(false);
        window.requestAnimationFrame(() => replaceTrigger.current?.focus());
      }}>取消</button>
        <button className="button destructive small" type="button" onClick={() => resolve('replace')}>确认替换</button></>
        : <><button className="button secondary small" type="button" onClick={() => resolve('skip')}>跳过</button>
          <button className="button primary small" type="button" onClick={() => resolve('keepBoth')}>保留两者</button>
          {job.canReplace && <button ref={replaceTrigger} className="button secondary small" type="button" onClick={() => setReplacing(true)}>替换…</button>}</>)}
      {(state === 'queued' || state === 'running' || state === 'cancelling') && <button className="icon-button" type="button" disabled={state === 'cancelling' || (!isCopy(request) && state === 'running' && !progress)}
        title={`取消 ${name}`} aria-label={`取消 ${name}`} onClick={cancel}><Icon name="close" /></button>}
    </div>
  </li>;
}

function SftpPane({ side, active, nativeOver, dropEnabled, openHosts, ref, publish, beginWork, reservePicker, locked, reserved, isReserved, canCopy, copy, addJobs, trackEdit, location, drag, startDrag, hostList, jumpOptions }: Routes & {
  side: Side; active: boolean; nativeOver: boolean; dropEnabled: boolean; openHosts: () => void; ref: Ref<PaneHandle>;
  publish: (side: Side, location: Location | undefined) => void; beginWork: (side: Side) => (() => void) | undefined;
  reservePicker: () => (() => void) | undefined; locked: boolean; reserved: boolean; isReserved: () => boolean;
  canCopy: boolean; copy: (source: CopySource) => void; addJobs: (jobs: JobRequest[]) => void; trackEdit: (edit: EditSession) => void; location?: Location;
  drag?: CopySource; startDrag: (event: { pointerId: number; clientX: number; clientY: number }, source: CopySource) => void;
}) {
  const [host, setHost] = useState<HostProfile>();
  const [nextHost, setNextHost] = useState<HostProfile>();
  const [status, setStatus] = useState<Status>({ type: 'idle' });
  const [directory, setDirectory] = useState<Directory>();
  const [root, setRoot] = useState('');
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState('');
  const [pathText, setPathText] = useState('');
  const [showFilter, setShowFilter] = useState(false);
  const [kind, setKind] = useState('');
  const [bookmarks, setBookmarks] = useState<string[]>([]);
  const [properties, setProperties] = useState<Entry>();
  const filterButton = useRef<HTMLButtonElement>(null);
  const [showAddress, setShowAddress] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: 'name', descending: false });
  const [history, setHistory] = useState<History>({ paths: [], index: -1 });
  const [selected, setSelected] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string>();
  const anchor = useRef<string | undefined>(undefined);
  const [chooser, setChooser] = useState(false);
  const { hosts, loading: loadingHosts, loadError: hostError, load: loadHosts } = hostList;
  const [hostQuery, setHostQuery] = useState('');
  const [localError, setLocalError] = useState('');
  const [pickingLocal, setPickingLocal] = useState(false);
  const [edit, setEdit] = useState<Edit>();
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState('');
  const [editNotice, setEditNotice] = useState('');
  const [menu, setMenu] = useState<Menu>();
  const [secretVersion, setSecretVersion] = useState(0);
  const mounted = useRef(true);
  const connection = useRef<Connection | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const switchHeading = useRef<HTMLHeadingElement>(null);
  const fingerprintHeading = useRef<HTMLHeadingElement>(null);
  const connectForm = useRef<HTMLFormElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const fileSearch = useRef<HTMLInputElement>(null);
  const editPanel = useRef<HTMLElement | null>(null);
  const editTrigger = useRef<HTMLElement | null>(null);
  const chooserButton = useRef<HTMLButtonElement>(null);
  const hostSearch = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLTableElement>(null);
  const rowNodes = useRef(new Map<string, HTMLTableRowElement>());
  const menuPanel = useRef<HTMLDivElement>(null);
  const prefix = `sftp-${side}`;
  const sideLabel = sides[side];
  const [selectedJump, setSelectedJump] = useState('');
  const profile = host && hosts.find(item => item.id === host.id);
  const stale = !!host && (!profile || host.host !== profile.host || host.port !== profile.port || host.username !== profile.username
    || host.authMethod !== profile.authMethod || host.jumpHostId !== profile.jumpHostId || proxyIdentity(host.proxy) !== proxyIdentity(profile.proxy));
  const { gateway, jumpSessions } = host?.jumpHostId ? jumpOptions(host) : { gateway: '', jumpSessions: [] };
  const jump = jumpSessions.length === 1 ? jumpSessions[0] : jumpSessions.find(item => item.sessionId === selectedJump);
  const current = connection.current;
  const boundId = status.type === 'unknownHost' ? status.jumpSessionId : current?.type === 'remote' ? current.jumpSessionId : undefined;
  const bound = jumpSessions.find(item => item.sessionId === boundId);
  const invalidRoute = stale || (!!boundId && !bound);
  const routeError = stale ? '主机配置已变化，请重新选择主机。' : '原 SSH 跳板已失效，请核对路径后重新连接。';

  useEffect(() => {
    if (selectedJump && !jumpSessions.some(item => item.sessionId === selectedJump)) setSelectedJump('');
    if (!invalidRoute || status.type === 'closeFailed') return;
    if (current?.type === 'remote' && current === connection.current) connectionLost(current, `${closedConnection}${routeError}`);
    else if (status.type === 'unknownHost') setStatus({ type: 'error', message: routeError });
  }, [invalidRoute, current, status.type, routeError, selectedJump, jumpSessions]);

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
    setShowAddress(false);
    setShowFilter(false);
    setKind('');
    setProperties(undefined);
    setBookmarks([]);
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
    setSelectedJump('');
    setNextHost(undefined);
    setChooser(false);
    setLocalError('');
    setSecretVersion((value) => value + 1);
    setStatus({ type: 'idle' });
    focus(heading.current);
  }

  function openHost(profile: HostProfile) {
    if (host?.id === profile.id && host.host === profile.host && host.port === profile.port && host.username === profile.username
      && host.authMethod === profile.authMethod && host.jumpHostId === profile.jumpHostId && proxyIdentity(host.proxy) === proxyIdentity(profile.proxy)
      && (connection.current || status.type === 'unknownHost')) {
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
    acceptsDrop: () => active && location?.endpoint.type === 'remote' && status.type === 'ready' && !edit && !editing && !listing && !chooser && !nextHost && !menu,
    acceptsPointerDrop: () => active && canCopy && !browseBusy && !menu,
  }));

  useEffect(() => {
    if (active && nextHost) switchHeading.current?.focus();
  }, [active, nextHost]);

  useEffect(() => {
    if (active && status.type === 'unknownHost' && !nextHost) fingerprintHeading.current?.focus();
  }, [active, status.type, nextHost]);

  useEffect(() => {
    if (!active || !edit) return;
    const control = editPanel.current?.querySelector<HTMLInputElement | HTMLButtonElement>(edit.type === 'delete' ? '.sftp-delete-cancel' : 'input');
    control?.focus();
    if (edit.type === 'rename' && control instanceof HTMLInputElement) control.select();
  }, [active, edit?.type, edit?.type === 'delete' && edit.preview?.planId]);

  useEffect(() => {
    if (!menu) return;
    if (!active) { dismissMenu(); return; }
    const anchor = menu.trigger.getBoundingClientRect();
    menuPanel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menuPanel.current?.contains(event.target)) setMenu(undefined);
    }
    function onScroll() {
      const rect = menu?.trigger.getBoundingClientRect();
      if (!rect || rect.x !== anchor.x || rect.y !== anchor.y) dismissMenu();
    }
    window.addEventListener('pointerdown', outside);
    window.addEventListener('resize', dismissMenu);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', dismissMenu);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu, active]);

  function dismissMenu() { setMenu(undefined); }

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
    publish(side, { endpoint: { type: current.type, id: current.id, path: result.path }, side, label,
      hostIdentity: current.type === 'remote' ? current.hostIdentity : undefined });
  }

  async function connect(profile: HostProfile, credentials: Credentials, confirmedFingerprint: string | null = null) {
    const route = status.type === 'unknownHost' ? bound : jump;
    if (connection.current || pickingLocal || invalidRoute || (profile.jumpHostId && !route)) return;
    const { id: hostId, host, port, username, authMethod } = profile;
    const jumpSessionId = route?.sessionId;
    const hops = route?.hops.map(hop => [hop.hostId, hop.host, hop.port, hop.username, proxyIdentity(hop.proxy)]);
    const current: Connection = { id: crypto.randomUUID(), type: 'remote', issued: false, jumpSessionId,
      hostIdentity: JSON.stringify([hostId, host, port, username, proxyIdentity(profile.proxy), hops]) };
    connection.current = current;
    setStatus({ type: 'connecting' });
    const isCurrent = () => connection.current === current;
    try {
      const auth = await credentials.loadAuth();
      if (!isCurrent()) return;
      current.issued = true;
      const reply = await invoke<ConnectResult>('sftp_connect', {
        id: current.id, request: { hostId, host, port, username, authMethod, auth, passphrase: credentials.passphrase, confirmedFingerprint,
          ...(profile.proxy && { proxy: profile.proxy }),
          ...(jumpSessionId ? { jumpSessionId } : {}) },
      });
      if (!isCurrent()) {
        if (reply.type === 'ready') void closeConnection(current).catch(() => {});
        return;
      }
      if (reply.type === 'ready') {
        setSecretVersion((value) => value + 1);
        const path = await defaultDirectory(profile, jumpPath(hosts, profile.jumpHostId, profile));
        if (!isCurrent()) return;
        let initial = reply.directory;
        if (path && path !== initial.path) {
          try { initial = await invoke<Directory>('sftp_list', { id: current.id, path }); }
          catch (error) {
            if (!isCurrent() || connectionLost(current, error)) return;
            setListError(`无法打开默认目录 ${path}，已返回主目录。${errorMessage(error, '请检查路径与权限。')}`);
          }
          if (!isCurrent()) return;
        }
        attach(current, initial, profile.name);
        setRoot(reply.directory.path);
      } else {
        connection.current = undefined;
        if (reply.type === 'unknownHost') setStatus({ ...reply, credentials, jumpSessionId });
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
    if (current.issued) void closeConnection(current).catch(() => {});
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
      publish(side, { endpoint: { type: current.type, id: current.id, path: result.path }, side, label: host?.name ?? '本地',
        hostIdentity: current.type === 'remote' ? current.hostIdentity : undefined });
      if (typeof navigation === 'number') {
        setHistory({ paths: history.paths.map((item, index) => index === navigation ? result.path : item), index: navigation });
      } else if (result.path !== directory.path) {
        if (navigation === 'refresh') setHistory({ paths: history.paths.map((item, index) => index === history.index ? result.path : item), index: history.index });
        else setHistory({ paths: [...history.paths.slice(0, history.index + 1), result.path], index: history.index + 1 });
      }
      if (result.path !== directory.path) {
        setProperties(undefined);
        setKind('');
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
      if (edit.type === 'delete' && edit.recursive) {
        if (!edit.preview) {
          const preview = await invoke<DeletePreview>('sftp_preview_delete_tree', { location: { type: current.type, id: current.id, path: directory.path }, names: edit.names });
          if (mounted.current && connection.current === current) setEdit({ ...edit, preview });
          return;
        }
        const result = await invoke<DeleteResult>('sftp_execute_delete_tree', { planId: edit.preview.planId });
        if (!mounted.current || connection.current !== current) return;
        changed = result.deleted > 0 || !!result.failure;
        const failure = result.failure;
        setEditNotice(failure
          ? `已确认删除 ${result.deleted} / ${result.total} 项；在 ${failure.path} 停止：${failure.message}${failure.outcomeUnknown ? ' 该项结果未确认，请重新连接后核对。' : ''}`
          : `已永久删除 ${result.deleted} 项。`);
        closeEdit();
      } else if (edit.type === 'delete') {
        const failures: string[] = [];
        let count = 0;
        for (const target of edit.names) {
          try { await invoke(command(current, 'delete'), { ...args, name: target }); count += 1; }
          catch (error) {
            if (connection.current !== current || connectionLost(current, error)) return;
            failures.push(`${target}：${errorMessage(error, '无法删除')}`);
          }
          if (connection.current !== current) return;
        }
        changed = count > 0;
        setEditNotice(`${count ? `已删除 ${count} 项。` : ''}${failures.length ? `未删除 ${failures.length} 项：${failures.join('；')}` : ''}`);
        closeEdit();
      } else {
        if (edit.type === 'create') await invoke(command(current, 'create_directory'), { ...args, name });
        else await invoke(command(current, 'rename'), { ...args, name: edit.name, newName: name });
        if (connection.current !== current) return;
        changed = true;
        setEditNotice(edit.type === 'create' ? `已新建文件夹：${name}` : `已重命名为：${name}`);
        closeEdit();
      }
    } catch (error) {
      if (connection.current === current && !connectionLost(current, error)) {
        if (edit.type === 'delete' && edit.preview) setEdit({ ...edit, preview: undefined });
        setEditError(errorMessage(error, '无法保存目录更改，请重试。'));
      }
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
  const pathParts = directory ? breadcrumbs(directory.path) : [];
  const firstCrumb = local ? pathParts.findIndex((crumb) => crumb.path === root) : 0;
  const crumbs = firstCrumb < 0 && directory ? [{ name: directory.path, path: directory.path }] : pathParts.slice(firstCrumb);
  const visible = entries.filter(entry => (showHidden || !(entry.hidden || entry.name.startsWith('.'))) &&
    (!kind || entryType(entry) === kind) && entry.name.toLowerCase().includes(query));
  visible.sort((first, second) => {
    const folders = Number(second.kind === 'directory') - Number(first.kind === 'directory');
    if (folders) return folders;
    const primary = sort.key === 'name' ? nameOrder.compare(first.name, second.name)
      : sort.key === 'kind' ? nameOrder.compare(entryType(first), entryType(second)) : (first[sort.key] ?? -1) - (second[sort.key] ?? -1);
    return (sort.descending ? -primary : primary) || nameOrder.compare(first.name, second.name);
  });
  const selectedNames = new Set(selected);
  const visibleSelected = visible.filter(({ name }) => selectedNames.has(name));
  const selectedFiles = visibleSelected.filter(entry => entry.kind === 'file' && !entry.symlink && entry.size !== null);
  const selectedSize = selectedFiles.reduce((sum, entry) => sum + entry.size!, 0);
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
    setSelected(toggle ? (selectedNames.has(entry.name) ? selected.filter((name) => name !== entry.name) : [...selected, entry.name]) : [entry.name]);
  }

  function showMenu(event: { clientX: number; clientY: number }, trigger: HTMLElement, entry?: Entry) {
    if (!directory || edit || pickerOpenInPane() || nextHost) return;
    const targets = entry ? (selectedNames.has(entry.name) ? visibleSelected : [entry]) : [];
    if (entry && !selectedNames.has(entry.name)) {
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

  async function copyPaths(targets: Entry[]) {
    if (!directory) return;
    const paths = targets.length ? targets.map(entry => childPath(directory.path, entry.name)) : [directory.path];
    const current = connection.current;
    if (paths.some(path => /[\p{Cc}\u2028\u2029]/u.test(path))) {
      setEditNotice('路径含控制字符或换行，未复制。');
      return;
    }
    try {
      await navigator.clipboard.writeText(paths.join('\n'));
      if (connection.current === current) setEditNotice(`已复制 ${paths.length} 条路径。`);
    } catch {
      if (connection.current === current) setEditNotice('无法访问剪贴板，请检查系统权限。');
    }
  }

  function closeFilter() {
    setSearch(''); setKind(''); setShowFilter(false); resetSelection();
    filterButton.current?.focus({ preventScroll: true });
  }

  function gridKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const ctrl = event.ctrlKey || event.metaKey;
    const index = visible.findIndex(({ name }) => name === currentName);
    const entry = visible[index];
    const available = !browseBusy && !menu;
    let handled = true;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const box = event.currentTarget.getBoundingClientRect();
      showMenu({ clientX: box.left + 16, clientY: box.top + 22 }, event.currentTarget, entry);
    } else if (event.key === 'Escape') resetSelection();
    else if (ctrl && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      if (available) { setShowFilter(true); focus(fileSearch.current); }
    } else if (ctrl && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
      if (available && !event.repeat && (visibleSelected.length || entry)) void copyPaths(visibleSelected.length ? visibleSelected : [entry!]);
    } else if (event.altKey && event.key === 'Enter') {
      if (available && entry) setProperties(entry);
    } else if (ctrl && event.shiftKey && event.key.toLowerCase() === 'c') { if (available) copyEntries(visibleSelected); }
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

  return <section className="sftp-pane" data-side={side} data-remote={!!host} aria-labelledby={`${prefix}-title`} data-drop={!!drag || nativeOver}>
    <header className="sftp-pane-header">
      <span className="sftp-pane-icon"><Icon name={host ? 'server' : 'computer'} size={18} /></span>
      <div className="sftp-pane-identity">
        <h2 id={`${prefix}-title`} ref={heading} tabIndex={-1}><span>{sideLabel}</span> · <bdi>{title}</bdi></h2>
        <p>{host ? <bdi>{host.username}@{addressLabel(host)}</bdi> : local ? '已授权的本地文件夹' : '本地文件夹或已保存主机'}</p>
      </div>
      {!directory && status.type !== 'idle' && <span className="sftp-badge sftp-connection-status" role="status">{statusLabels[status.type]}</span>}
      {directory && <>
        <button ref={filterButton} className="sftp-header-button" type="button" title="筛选当前目录（Ctrl/⌘+F）" aria-expanded={showFilter} aria-controls={`${prefix}-filter`} onClick={() => {
          if (showFilter) closeFilter();
          else { setShowFilter(true); focus(fileSearch.current); }
        }}><Icon name="search" />筛选{showHidden && <span className="sftp-filter-mark" aria-label="显示隐藏文件已开启" />}</button>
        <button className="sftp-header-button" type="button" aria-label="更多文件操作" aria-haspopup="menu" disabled={!!edit || chooser || !!nextHost} onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          showMenu({ clientX: box.right - 202, clientY: box.bottom + 3 }, event.currentTarget, visibleSelected[0]);
        }}>操作<Icon name="chevronDown" size={14} /></button>
      </>}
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
              <small><bdi>{profile.username}@{addressLabel(profile)}</bdi>{profile.jumpHostId && ' · 需跳板，无法直连'}{profile.proxy && ' · 需代理，无法直连'}</small></span></button>
          </li>)}</ul> : <p className="hint">{hosts.length ? '没有匹配的主机。' : '暂无已保存主机。'}</p>}
        <div className="sftp-chooser-footer"><button className="tool-button" type="button" disabled={pickingLocal} onClick={openHosts}>管理主机</button>
          {connection.current && <button className="tool-button" type="button" title={reserved ? '请先完成或取消相关传输' : undefined}
            disabled={reserved || listing || editing || !!edit || pickingLocal} onClick={() => { setChooser(false); void disconnect(); }}>
            <Icon name="unlink" />{status.type === 'connecting' ? '取消连接' : status.type === 'closeFailed' ? '重试关闭' : local ? '关闭本地文件夹' : '断开连接'}
          </button>}
        </div>
      </div>}
      {nextHost && <section className="notice warning sftp-pane-notice" aria-labelledby={`${prefix}-switch`}>
        <h3 id={`${prefix}-switch`} ref={switchHeading} tabIndex={-1}>切换到 <bdi>{nextHost.name}</bdi></h3>
        <p>{reserved ? '请先完成或取消与此栏相关的传输。' : editing || edit ? '请先完成或取消当前文件操作。' : '切换将关闭此栏的当前位置或连接请求。'}</p>
        <div className="notice-actions">
          <button className="button primary small" type="button" disabled={reserved || listing || editing || !!edit || pickingLocal || status.type === 'closing'} onClick={() => { void disconnect(nextHost); }}>确认切换</button>
          <button className="button secondary small" type="button" disabled={status.type === 'closing'} onClick={() => { setNextHost(undefined); focus(chooserButton.current); }}>保留当前位置</button>
        </div>
      </section>}
      {host?.proxy && !nextHost && <p className="sftp-route">经代理：<bdi>{proxyLabel(host.proxy)} → {host.username}@{addressLabel(host)}</bdi></p>}
      {host?.jumpHostId && !nextHost && <p className="sftp-route">经 SSH 跳板{bound && `（标签 ${bound.number}）`}：<bdi>{gateway} → {host.username}@{addressLabel(host)}</bdi></p>}
      {stale && !nextHost && <p className="notice warning sftp-pane-notice" role="alert">{routeError}</p>}
      {host && !stale && !directory && !connectionBusy && status.type !== 'unknownHost' && !nextHost && <form className="drawer-section sftp-connection" key={`${host.id}-${secretVersion}`} ref={connectForm} onSubmit={submit}>
        <fieldset className="form-fields" disabled={pickingLocal || !!chooser}>
          <legend className="section-title">SFTP 凭据</legend>
          {host.jumpHostId && <>
            <label>SSH 跳板<select value={jump?.sessionId ?? ''} disabled={!jumpSessions.length} onChange={event => setSelectedJump(event.target.value)}>
              {!jump && <option value="" disabled>{jumpSessions.length ? '请选择已就绪标签' : '暂无匹配标签'}</option>}
              {jumpSessions.map(item => <option key={item.sessionId} value={item.sessionId}>标签 {item.number} · {item.label}</option>)}
            </select></label>
            <p className="hint">{!jumpSessions.length ? '请先按路径从起点依次连接跳板，不会回退直连。' : '请保持整条跳板路径连接。'}</p>
          </>}
          <p className="auth-description">认证方式：{host.authMethod === 'password' ? '密码' : '私钥'}</p>
          {host.hasStoredCredential ? <p className="auth-description">将使用系统凭据库中的凭据。</p> : <CredentialFields method={host.authMethod} />}
          {host.hasStoredCredential && host.needsPassphrase && <label>私钥口令<input name="storedKeyPassphrase" type="password" autoComplete="off" required maxLength={256} placeholder="输入此次连接的口令" /></label>}
          {(!host.hasStoredCredential || host.needsPassphrase) && <p className="hint">此处输入的凭据仅用于本次连接。</p>}
        </fieldset>
        <button className="button primary" type="submit" disabled={pickingLocal || chooser || (!!host.jumpHostId && !jump)}>{status.type === 'idle' ? '连接 SFTP' : '重新连接 SFTP'}</button>
      </form>}
      {host && status.type === 'unknownHost' && !nextHost && <section className="notice warning sftp-pane-notice" aria-labelledby={`${prefix}-fingerprint`}>
        <h3 id={`${prefix}-fingerprint`} ref={fingerprintHeading} tabIndex={-1}>确认主机指纹</h3>
        <p>首次连接 <bdi>{addressLabel(host)}</bdi>。请通过独立可信的渠道核对完整指纹，不一致就不要连接。</p>
        <code className="fingerprint">{status.fingerprint}</code>
        <div className="notice-actions">
          <button className="button primary small" type="button" disabled={pickingLocal || chooser || invalidRoute} onClick={() => { void connect(host, status.credentials, status.fingerprint); }}>信任并重新连接</button>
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
      {((status.type === 'error' && !stale) || status.type === 'closeFailed') && <p className="notice danger sftp-pane-notice" role="alert">{status.message}</p>}
      {(!directory && !host && !nextHost && !chooser && !connectionBusy) && <div className="sftp-empty sftp-location-empty">
        <Icon name="folder" size={28} /><h3>选择文件位置</h3><p>每一栏都可以独立浏览本地文件或远程主机。</p>
        <button className="button secondary small" type="button" onClick={toggleChooser}>选择位置</button>
      </div>}
      {directory && <>
        <div className="sftp-navigation">
          <div className="sftp-directory-actions" role="group" aria-label={`${sideLabel}目录操作`}>
            <button className="icon-button" type="button" title="后退 (Alt+←)" aria-label="后退" disabled={browseBusy || history.index <= 0} onClick={() => travel(-1)}><Icon name="arrowLeft" /></button>
            <button className="icon-button" type="button" title="前进 (Alt+→)" aria-label="前进" disabled={browseBusy || history.index + 1 >= history.paths.length} onClick={() => travel(1)}><Icon name="arrowRight" /></button>
            <div className="sftp-crumbs" aria-label={`${sideLabel}目录路径`}>
              <Icon name="folder" size={16} />
              {crumbs.map(({ name, path }, index) => <span key={path}>
                {index > 0 && <Icon name="chevronRight" size={12} />}
                <button type="button" title={path} aria-current={path === directory.path ? 'location' : undefined} disabled={browseBusy} onClick={() => {
                  if (path === directory.path) { setShowAddress(true); focus(pathInput.current); }
                  else void list(path);
                }}><bdi>{name}</bdi></button>
              </span>)}
            </div>
            <button className="icon-button" type="button" title="仅在本栏本次连接中保留" aria-label="收藏当前目录" aria-pressed={bookmarks.includes(directory.path)} disabled={browseBusy}
              onClick={() => setBookmarks(paths => paths.includes(directory.path) ? paths.filter(path => path !== directory.path) : [...paths, directory.path])}><Icon name="star" size={15} /></button>
            <button className="icon-button" type="button" title="输入路径" aria-label="输入路径" aria-expanded={showAddress} disabled={browseBusy} onClick={() => {
              setShowAddress(!showAddress);
              if (!showAddress) focus(pathInput.current);
            }}><Icon name="pencil" size={14} /></button>
          </div>
          {!!bookmarks.length && <div className="sftp-bookmarks">
            <select aria-label="常用目录" value="" disabled={browseBusy} onChange={event => { if (event.target.value) void list(event.target.value); }}>
              <option value="">常用目录 · 本次连接 ({bookmarks.length})</option>
              {bookmarks.map(path => <option key={path} value={path}>{path}</option>)}
            </select>
            <button className="tool-button" onClick={() => setBookmarks([])}>清空收藏</button>
          </div>}
          <form className="sftp-path" hidden={!showAddress} onSubmit={(event) => {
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
              onKeyDown={(event) => { if (event.key === 'Escape') { setPathText(directory.path); setListError(''); setShowAddress(false); focus(heading.current); } }} />
            <button className="icon-button" type="submit" title="前往路径" aria-label="前往路径" disabled={browseBusy}><Icon name="arrowRight" size={14} /></button>
          </form>
          <div className="sftp-filter-row" id={`${prefix}-filter`} hidden={!showFilter}>
            <label className="sftp-search sftp-file-search"><Icon name="search" size={14} /><input ref={fileSearch} type="search" aria-label="搜索当前目录" placeholder="搜索当前目录" value={search}
              onChange={(event) => { setSearch(event.target.value); resetSelection(); }} onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Escape') { event.preventDefault(); closeFilter(); }
                if (event.key === 'Enter' && !browseBusy && visible[0]) {
                  event.preventDefault();
                  const first = visible[0];
                  selectEntry(first, { shiftKey: false, ctrlKey: false, metaKey: false });
                  rowNodes.current.get(first.name)?.focus();
                }
              }} /></label>
            <select aria-label="筛选文件类型" value={kind} onChange={e => { setKind(e.target.value); resetSelection(); }}>
              <option value="">全部类型</option>{[...Object.values(entryLabels), '链接'].map(label => <option key={label}>{label}</option>)}
            </select>
            <button className="icon-button" type="button" title="显示隐藏文件" aria-label="显示隐藏文件" aria-pressed={showHidden} disabled={browseBusy} onClick={() => { setShowHidden(!showHidden); resetSelection(); }}><Icon name="eye" /></button>
          </div>
        </div>
        {edit && <form className="sftp-edit" ref={(node) => { editPanel.current = node; }} onSubmit={(event) => { void submitEdit(event); }} onKeyDown={(event) => {
          if (event.key === 'Escape' && !editing) { event.preventDefault(); event.stopPropagation(); closeEdit(); }
        }}>
          {edit.type === 'delete' ? <>
            <h3>{edit.preview ? '确认删除文件夹及所有内容？' : `永久删除 ${edit.names.length} 项？`}</h3>
            <p>位置：<bdi>{directory.path}</bdi>。{edit.preview ? <>共 {edit.preview.files} 个文件、{edit.preview.directories} 个文件夹（含隐藏项），无法撤销。</> : '默认只删除普通文件或空文件夹，无法撤销。'}</p>
            <ul className="sftp-delete-list">{edit.names.map((name) => <li key={name}><bdi>{name}</bdi></li>)}</ul>
            {!edit.preview && edit.names.some((name) => entries.some((entry) => entry.name === name && entry.kind === 'directory')) &&
              <label className="check-control sftp-recursive"><input type="checkbox" checked={!!edit.recursive} disabled={editing} onChange={(event) => {
                setEdit({ ...edit, recursive: event.target.checked }); setEditError('');
              }} />同时删除文件夹内所有内容</label>}
            <div className="notice-actions"><button className="button secondary small sftp-delete-cancel" type="button" disabled={editing} onClick={closeEdit}>取消</button>
              <button className={`button ${edit.recursive && !edit.preview ? 'primary' : 'destructive'} small`} type="submit" disabled={editing || locked}>
                {edit.recursive && !edit.preview ? editing ? '正在检查…' : '预览删除范围' : editing ? '正在删除…' : '永久删除'}
              </button></div>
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
            <thead><tr>{(['name', 'modified', 'size', 'kind'] as const).map((key) => <th scope="col" key={key} aria-sort={sort.key === key ? sort.descending ? 'descending' : 'ascending' : undefined}>
              <button type="button" onClick={() => setSort({ key, descending: key === sort.key && !sort.descending })}>{sortLabels[key]}
                {sort.key === key && <span className={`sftp-sort-arrow${sort.descending ? ' descending' : ''}`}><Icon name="chevronDown" size={12} /></span>}</button>
            </th>)}</tr></thead>
            <tbody>{parent && <tr className="sftp-parent"><td colSpan={4}><button type="button" aria-label="上一级" disabled={browseBusy} onClick={() => { void list(parent); }}><Icon name="folder" /><span>..</span></button></td></tr>}
              {visible.map((entry) => <tr key={entry.name} ref={(node) => { if (node) rowNodes.current.set(entry.name, node); else rowNodes.current.delete(entry.name); }}
              aria-selected={selectedNames.has(entry.name)} tabIndex={entry.name === currentName ? 0 : -1}
              onClick={(event) => { if (!browseBusy) { selectEntry(entry, event); event.currentTarget.focus(); } }} onDoubleClick={() => openEntry(entry)} onKeyDown={gridKeys}
              onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); showMenu(event, event.currentTarget, entry); }}
              onPointerDown={(event) => {
                if (event.button !== 0 || event.pointerType === 'touch' || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const targets = selectedNames.has(entry.name) ? visibleSelected : [entry];
                if (location && eligible(targets) && canCopy && !browseBusy && !menu) startDrag(event, { location, names: targets.map(({ name }) => name) });
              }}>
              <td><div className="sftp-entry" data-kind={entry.kind}>
                <Icon name={entry.symlink ? 'forward' : entry.kind === 'directory' ? 'folder' : entry.kind === 'file' ? 'file' : 'info'} />
                <div className="sftp-entry-name"><bdi title={entry.name}>{entry.name}</bdi>
                  {entry.permissions != null && <small title="服务器报告的 POSIX 权限">{unixPermissions(entry.permissions)}</small>}
                </div>
              </div></td>
              <td>{modificationTime(entry.modified)}</td><td>{entry.kind !== 'directory' && entry.size !== null ? fileSize(entry.size) : '—'}</td><td>{entryType(entry)}</td>
            </tr>)}</tbody>
          </table>
          {!visible.length && <div className="sftp-empty"><Icon name={query ? 'search' : 'folder'} size={24} />
            <p>{listing ? '正在加载目录' : query || kind ? '没有匹配的条目' : entries.length ? '此目录只有隐藏条目' : '此目录为空'}</p>
          </div>}
          {nativeOver ? <div className="sftp-drop-note">松开以上传到此目录</div> : drag && <div className="sftp-drop-note">复制 {drag.names.length} 项到此目录</div>}
        </div>
        <footer className="sftp-directory-footer" role="status"><span>{visible.length} 项{visible.length !== entries.length && `（共 ${entries.length} 项）`}</span>
          {visibleSelected.length > 0 && <span>{visibleSelected.length} 项已选</span>}
          {!!selectedFiles.length && <span>已知文件大小 {fileSize(selectedSize)}</span>}
          {locked && <span>传输中，目录操作暂不可用</span>}
          {!locked && !local && dropEnabled && <span>可拖入本机文件或文件夹</span>}
        </footer>
      </>}
    </div>
    {active && directory && properties && <WorkspaceDialog title="文件属性" close={() => setProperties(undefined)}>
      <section className="tab-batch"><h2>文件属性</h2>
        <dl className="sftp-properties">
          <dt>完整路径</dt><dd><bdi>{childPath(directory.path, properties.name)}</bdi></dd>
          <dt>类型</dt><dd>{entryType(properties)}</dd>
          <dt>大小</dt><dd>{properties.kind === 'directory' ? '未递归统计' : properties.size == null ? '未知' : `${fileSize(properties.size)}（${properties.size} 字节）`}</dd>
          <dt>修改时间</dt><dd>{modificationTime(properties.modified)}</dd>
          <dt>POSIX 权限</dt><dd>{properties.permissions == null ? '未提供' : `${unixPermissions(properties.permissions)} · ${(properties.permissions & 0o7777).toString(8).padStart(4, '0')}`}</dd>
        </dl>
        <footer><button className="button secondary" onClick={() => { void copyPaths([properties]); setProperties(undefined); }}>复制路径</button>
          <button className="button primary" onClick={() => setProperties(undefined)}>关闭</button></footer>
      </section>
    </WorkspaceDialog>}
    {menu && active && createPortal(<div className="sftp-context-menu menu-popover" role="menu" aria-label={`${sideLabel}文件操作`} ref={menuPanel}
      style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 218)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 340)) }}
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
      <button role="menuitem" type="button" disabled={browseBusy} onClick={() => {
        dismissMenu(); focus(menu.trigger); void copyPaths(menu.entries);
      }}><Icon name="copy" />{menu.entries.length ? '复制路径' : '复制当前目录路径'}</button>
      {menu.entries.length === 1 && <button role="menuitem" type="button" disabled={browseBusy} onClick={() => {
        dismissMenu(); menu.trigger.focus(); setProperties(menu.entries[0]);
      }}><Icon name="info" />文件属性<kbd>Alt+Enter</kbd></button>}
      <button role="menuitem" type="button" disabled={browseBusy} onClick={() => startEdit({ type: 'create' }, menu.trigger)}><Icon name="folderPlus" />新建文件夹</button>
      {!local && location && <button role="menuitem" type="button" disabled={browseBusy} onClick={() => {
        addJobs([{ type: 'upload', target: location }]); dismissMenu(); focus(menu.trigger);
      }}><Icon name="upload" />从本地选择文件上传</button>}
      {!local && host && directory && <button role="menuitem" type="button" disabled={browseBusy} onClick={async () => {
        dismissMenu(); focus(menu.trigger);
        const current = connection.current;
        try {
          if (!current || !await saveDirectory(host, jumpPath(hosts, host.jumpHostId, host), directory.path === root ? '' : directory.path, () => current === connection.current)) return;
          setEditNotice(directory.path === root ? '已恢复默认主目录。' : `已在本机保存默认目录：${directory.path}`);
        } catch { setListError('无法在本机保存默认目录。'); }
      }}><Icon name="star" />{directory.path === root ? '恢复默认主目录' : '设为默认目录'}</button>}
      <button role="menuitem" type="button" disabled={browseBusy || directory?.path === root} onClick={() => { dismissMenu(); focus(menu.trigger); void list(root); }}>
        <Icon name="home" />{local ? '返回所选根目录' : '主目录'}
      </button>
      <button role="menuitem" type="button" disabled={browseBusy} onClick={() => { dismissMenu(); focus(menu.trigger); if (directory) void list(directory.path, 'refresh'); }}><Icon name="refresh" />刷新</button>
    </div>, document.body)}
  </section>;
}
