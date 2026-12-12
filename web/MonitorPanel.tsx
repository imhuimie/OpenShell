import { Channel, invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type ReactNode, type SetStateAction } from 'react';
import {
  cpuUsage, endpoint, failureLabel, failureOf, isListener, ownsProcess, probeLabels, processKey, trafficRate,
  type CheckResult, type DiagnosticRequest, type DiagnosticSample, type Interfaces, type Journal, type JournalQuery,
  type MonitorFailure, type MonitorRequest, type MonitorResult, type Overview, type PingResult, type ProcessEntry,
  type Processes, type ProcessIdentity, type Sampled, type SocketEntry, type Sockets, type TraceHop, type TraceResult,
} from './monitor';
import './monitor.css';

type Snapshot<T> = { value?: T; error?: MonitorFailure; receivedAt?: number };
type Save<T> = Dispatch<SetStateAction<Snapshot<T>>>;
type DiagnosticSnapshot<T> = { value?: T; error?: MonitorFailure; sampled_at_unix_seconds?: number; cancelled?: boolean };
type TraceSnapshot = DiagnosticSnapshot<TraceResult> & { hops: TraceHop[]; hopsAt?: number };
type Result<T> = { value: T } | { error: MonitorFailure };
type Operation = { id: string; done: Promise<unknown> | null };

const sections = [['overview', '概览'], ['processes', '进程'], ['journal', '系统日志'], ['network', '网络']] as const;
type Section = typeof sections[number][0];
const sampleInterval = 5_000;
const busyRetryDelay = 1_000;
const followInterval = 3_000;
const chartSamples = 36;
const maxJournalEntries = 500;
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const clockFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });
const count = (number: number) => numberFormat.format(number);
const percent = (number: number | null) => number === null ? '采样中' : `${count(number)}%`;
const clock = (seconds: number) => clockFormat.format(seconds * 1000);
const millis = (number: number | null | undefined) => number == null ? '—' : `${count(number)} ms`;
const roundTrip = (value: number | null, upperBound: number | null | undefined) =>
  upperBound && upperBound > 0 ? `< ${millis(upperBound)}` : millis(value);
const shouldRetry = (error: MonitorFailure) => error.kind === 'busy' || error.kind === 'timeout' || error.kind === 'transport';

function bytes(value: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${count(value)} ${units[unit]}`;
}

function uptime(milliseconds: number) {
  const minutes = Math.floor(milliseconds / 60_000);
  const days = Math.floor(minutes / 1440);
  return `${days ? `${days} 天 ` : ''}${Math.floor(minutes / 60) % 24} 小时 ${minutes % 60} 分`;
}

function useOperation(sessionId: string, connected: boolean) {
  const [running, setRunning] = useState<string | null>(null);
  const active = useRef<Operation | null>(null);
  const draining = useRef<Promise<unknown> | null>(null);

  const stop = useCallback(() => {
    const operation = active.current;
    active.current = null;
    if (!operation?.done) return;
    const closing = invoke('monitor_cancel', { id: sessionId, operationId: operation.id });
    const done = Promise.allSettled([closing, operation.done]);
    draining.current = done;
    void done.then(() => { if (draining.current === done) draining.current = null; });
  }, [sessionId]);

  useLayoutEffect(() => {
    if (!connected) setRunning(null);
    return stop;
  }, [connected, stop]);

  const cancel = useCallback(() => {
    stop();
    setRunning(null);
  }, [stop]);

  const run = useCallback(async <T,>(key: string, execute: (id: string, current: () => boolean) => Promise<T>): Promise<Result<T> | undefined> => {
    if (!connected || active.current) return;
    const operation: Operation = { id: crypto.randomUUID(), done: null };
    active.current = operation;
    setRunning(key);
    const current = () => active.current === operation;
    try {
      if (draining.current) await draining.current;
      if (!current()) return;
      const result = execute(operation.id, current);
      operation.done = result;
      const value = await result;
      if (current()) return { value };
    } catch (error) {
      if (current()) return { error: failureOf(error) };
    } finally {
      if (current()) {
        active.current = null;
        setRunning(null);
      }
    }
  }, [connected]);

  return { run, cancel, running };
}

function useCollection(sessionId: string, connected: boolean) {
  const { run, cancel, running } = useOperation(sessionId, connected);
  const collect = useCallback(async <T extends MonitorResult,>(request: MonitorRequest & { type: T['type'] }) => {
    const fetch = async (operationId: string) => {
      const value = await invoke<T>('monitor_collect', { id: sessionId, operationId, request });
      if (value.type !== request.type) throw { kind: 'invalid_output', message: '采集结果类型与请求不符。' };
      return value;
    };
    return run(request.type, async (operationId, current) => {
      try {
        return await fetch(operationId);
      } catch (error) {
        if (failureOf(error).kind !== 'busy' || !current()) throw error;
        await new Promise<void>((resolve) => window.setTimeout(resolve, busyRetryDelay));
        if (!current()) throw error;
        return fetch(operationId);
      }
    });
  }, [run, sessionId]);
  return { collect, cancel, running };
}

type Collect = ReturnType<typeof useCollection>['collect'];

function saveResult<T>(save: Save<T>, result: Result<T> | undefined) {
  if (result) save((last) => 'value' in result ? { value: result.value } : { ...last, error: result.error });
}

function usePolling(enabled: boolean, cycle: number, collect: (current: () => boolean) => Promise<boolean>) {
  useLayoutEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: number | undefined;
    async function poll() {
      if (!active) return;
      const again = await collect(() => active);
      if (active && again) timer = window.setTimeout(() => void poll(), sampleInterval);
    }
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled, cycle, collect]);
}

const iconPaths = {
  overview: 'M2 13h12M4 10V7m4 3V4m4 6V2',
  processes: 'M2 3h12v10H2zM5 6l2 2-2 2m4 0h2',
  journal: 'M4 2h5l3 3v9H4zM9 2v3h3M6 8h4m-4 3h4',
  network: 'M8 6v3m-5 2V9h10v2M6 2h4v4H6zM1 11h4v3H1zm10 0h4v3h-4z',
  refresh: 'M13 6a5 5 0 1 0 0 4m0-7v3h-3',
  search: 'M11 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0zm-1 3 3 3',
} as const;

function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg className="mon-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d={iconPaths[name]} /></svg>;
}

function Button({ children, onClick, disabled, submit, primary = false, icon }: {
  children: ReactNode; onClick?: () => void; disabled?: boolean; submit?: boolean; primary?: boolean; icon?: keyof typeof iconPaths;
}) {
  return <button className={`button ${primary ? 'primary' : 'secondary'}`} type={submit ? 'submit' : 'button'} onClick={onClick} disabled={disabled}>{icon && <Icon name={icon} />}{children}</button>;
}

function Heading({ title, description, observation, children }: { title: string; description?: string; observation?: ReactNode; children?: ReactNode }) {
  return <header className="mon-heading">
    <div className="mon-heading-main">
      <div className="mon-heading-line"><h3>{title}</h3>{observation}</div>
      {description && <p>{description}</p>}
    </div>
    {children && <div className="mon-actions">{children}</div>}
  </header>;
}

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
function SampleClock({ seconds }: { seconds: number }) {
  const date = new Date(seconds * 1000);
  const full = clock(seconds);
  return <time dateTime={date.toISOString()} title={full}>{date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : full}</time>;
}

function SnapshotStatus({ sample, connected, busy, continuous = false }: {
  sample: Snapshot<Sampled>; connected: boolean; busy: boolean; continuous?: boolean;
}) {
  const { value, error } = sample;
  const stale = !!value && (!connected || !!error || (continuous && sample.receivedAt !== undefined && performance.now() - sample.receivedAt > sampleInterval * 3));
  return <div className="mon-observation">
    {value && <span>采样 <SampleClock seconds={value.sampled_at_unix_seconds} /></span>}
    {stale && <span className="mon-badge mon-warn">已过期</span>}
    {busy && <span role="status">{value ? '正在更新…' : '正在采集…'}</span>}
    {!busy && !value && !error && connected && <span>尚无样本</span>}
  </div>;
}

function SnapshotNotice({ sample, connected }: { sample: Snapshot<Sampled>; connected: boolean }) {
  if (!connected) return <p className="mon-state mon-warn" role="status">SSH 会话已断开，已停止采集。{sample.value && '下方为最后一次成功采样。'}</p>;
  return sample.error ? <Failure error={sample.error} /> : null;
}

function Failure({ error }: { error: MonitorFailure }) {
  return <p className="mon-state mon-warn" role="status"><strong>{failureLabel(error)}</strong>{error.message && <> · {error.message}</>}</p>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="mon-state">{children}</p>;
}

function DataTable({ label, columns, children }: { label: string; columns?: 'process' | 'journal' | 'interfaces' | 'sockets'; children: ReactNode }) {
  return <div className="mon-table-frame" tabIndex={0} role="region" aria-label={label}>
    <table className={columns ? `mon-table-${columns}` : undefined} aria-label={label}>{children}</table>
  </div>;
}

function Metrics({ values }: { values: [string, ReactNode][] }) {
  return <dl className="mon-metrics">{values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

type OverviewPoint = { time: number; cpu: number | null; memory: number | null; swap: number | null };
type OverviewSample = Overview & { cpu: number | null; cores: { id: number; use: number | null }[]; points: OverviewPoint[] };

function Trend({ title, value, points, field }: { title: string; value: string; points: OverviewPoint[]; field: 'cpu' | 'memory' | 'swap' }) {
  const dots = points.filter((point) => point[field] !== null);
  const min = points[0]?.time ?? 0;
  const max = points.at(-1)?.time ?? min;
  const position = (point: OverviewPoint, index: number) => ({
    x: index / Math.max(points.length - 1, 1) * 280 + 2,
    y: 62 - (point[field] ?? 0) / 100 * 60,
  });
  const line = points.map((point, index) => {
    if (point[field] === null) return '';
    const { x, y } = position(point, index);
    const previous = points[index - 1];
    return `${previous && previous[field] !== null ? 'L' : 'M'}${x},${y}`;
  }).join(' ');
  const last = dots.at(-1);
  const marker = last && position(last, points.indexOf(last));
  return <article className={`mon-trend mon-trend-${field}`}>
    <div className="mon-trend-heading"><h4>{title}</h4><strong>{value}</strong></div>
    {marker ? <>
      <div className="mon-trend-plot" aria-hidden="true">
        <svg viewBox="0 0 284 64" preserveAspectRatio="none">
          <path className="mon-grid-lines" d="M2,2 H282 M2,32 H282 M2,62 H282" />
          <path d={line} vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="mon-trend-marker" style={{ left: `${marker.x / 284 * 100}%`, top: `${marker.y / 64 * 100}%` }} />
      </div>
      <div className="mon-trend-legend"><span><SampleClock seconds={min} />{min !== max && <> – <SampleClock seconds={max} /></>}</span><span>0–100% · {dots.length} 个点</span></div>
    </> : <p>等待可用样本，趋势将在采集后显示。</p>}
  </article>;
}

function OverviewSection({ sample, save, collect, busy, connected }: {
  sample: Snapshot<OverviewSample>; save: Save<OverviewSample>; collect: Collect; busy: boolean; connected: boolean;
}) {
  const [cycle, setCycle] = useState(0);
  const baseline = useRef<Overview | null>(null);
  useLayoutEffect(() => { if (!connected) baseline.current = null; }, [connected]);
  const poll = useCallback(async (current: () => boolean) => {
    const result = await collect<Overview>({ type: 'overview' });
    if (!current() || !result) return false;
    if ('error' in result) {
      baseline.current = null;
      saveResult(save, result);
      return shouldRetry(result.error);
    }
    const value = result.value;
    const previous = baseline.current && value.uptime_millis > baseline.current.uptime_millis ? baseline.current : null;
    const cpu = previous ? cpuUsage(previous.cpu_total, value.cpu_total) : null;
    const oldCores = new Map(previous?.cpu_cores.map((core) => [core.id, core.times]));
    const cores = value.cpu_cores.map(({ id, times }) => ({ id, use: oldCores.has(id) ? cpuUsage(oldCores.get(id)!, times) : null }));
    const memory = value.memory.total_bytes > 0 ? (value.memory.total_bytes - value.memory.available_bytes) / value.memory.total_bytes * 100 : null;
    const { swap_total_bytes, swap_free_bytes } = value.memory;
    const swap = swap_total_bytes > 0 && swap_free_bytes <= swap_total_bytes ? (1 - swap_free_bytes / swap_total_bytes) * 100 : null;
    baseline.current = value;
    const receivedAt = performance.now();
    save((last) => ({ receivedAt, value: { ...value, cpu, cores, points: [...(last.value?.points ?? []), { time: value.sampled_at_unix_seconds, cpu, memory, swap }].slice(-chartSamples) } }));
    return true;
  }, [collect, save]);
  usePolling(connected, cycle, poll);
  const data = sample.value;
  const memoryRate = data?.points.at(-1)?.memory ?? null;
  return <>
    <Heading title="资源概览" observation={<SnapshotStatus sample={sample} busy={busy} connected={connected} continuous />}>
      <Button icon="refresh" disabled={!connected || busy} onClick={() => setCycle((current) => current + 1)}>立即采样</Button>
    </Heading>
    <SnapshotNotice sample={sample} connected={connected} />
    {data && <>
      <div className="mon-trends">
        <Trend title="CPU 总利用率" value={percent(data.cpu)} points={data.points} field="cpu" />
        <Trend title="内存占用率" value={memoryRate === null ? '不可用' : percent(memoryRate)} points={data.points} field="memory" />
        {data.memory.swap_total_bytes > 0 && <Trend title="Swap 占用率" value={percent(data.points.at(-1)?.swap ?? null)} points={data.points} field="swap" />}
      </div>
      <Metrics values={[
        ['系统负载（1 / 5 / 15 分钟）', [data.load.one, data.load.five, data.load.fifteen].map((load) => load.toFixed(2)).join(' / ')],
        ['内存（可用 / 总量）', `${bytes(data.memory.available_bytes)} / ${bytes(data.memory.total_bytes)}`],
        ['Swap（空闲 / 总量）', data.memory.swap_total_bytes ? `${bytes(data.memory.swap_free_bytes)} / ${bytes(data.memory.swap_total_bytes)}` : '未配置'],
        ['根文件系统 /（可用 / 总量）', data.root_filesystem ? `${bytes(data.root_filesystem.available_bytes)} / ${bytes(data.root_filesystem.total_bytes)}` : '不可用（df）'],
        ['运行时间', uptime(data.uptime_millis)],
      ]} />
      <section className="mon-card"><h4>各核 CPU 利用率</h4>
        {data.cores.length ? <ul className="mon-cores">{data.cores.map(({ id, use }) => <li key={id}>
          <span>CPU {id}</span><strong>{percent(use)}</strong>{use !== null && <meter min={0} max={100} value={use} aria-label={`CPU ${id} 利用率`} />}
        </li>)}</ul> : <Empty>未返回独立核心计数。</Empty>}
      </section>
    </>}
  </>;
}

const processColumns = [['pid', 'PID'], ['name', '进程'], ['username', '用户'], ['state', '状态'], ['cpu_percent', 'CPU'], ['rss_bytes', '常驻内存']] as const;
type ProcessColumn = typeof processColumns[number][0];
const username = (entry: ProcessEntry) => entry.username || `UID ${entry.uid}`;

function ProcessSection({ sample, save, sockets, collect, busy, connected, selected, select, viewPorts }: {
  sample: Snapshot<Processes>; save: Save<Processes>; sockets: Snapshot<Sockets>; collect: Collect; busy: boolean; connected: boolean;
  selected: ProcessIdentity | null; select: (value: ProcessIdentity | null) => void; viewPorts: (process: ProcessIdentity) => void;
}) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ column: ProcessColumn; descending: boolean }>({ column: 'cpu_percent', descending: true });
  const inspector = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const selectedKey = selected && processKey(selected);
  const showDetail = !!selectedKey && !!sample.value;
  useEffect(() => { if (showDetail) inspector.current?.focus(); }, [showDetail, selectedKey]);
  const load = useCallback(async () => saveResult(save, await collect<Processes>({ type: 'processes', limit: 200 })), [collect, save]);
  useEffect(() => { if (connected) void load(); }, [connected, load]);
  const query = search.trim().toLocaleLowerCase();
  const data = sample.value;
  const entries = data?.entries.filter((entry) => !query || [entry.pid, entry.name, username(entry), entry.uid, entry.state]
    .some((field) => String(field).toLocaleLowerCase().includes(query))) ?? [];
  entries.sort((one, two) => {
    const a = sort.column === 'username' ? username(one) : one[sort.column];
    const b = sort.column === 'username' ? username(two) : two[sort.column];
    if (a === null || b === null) return Number(a === null) - Number(b === null) || one.pid - two.pid;
    const comparison = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
    return comparison * (sort.descending ? -1 : 1) || one.pid - two.pid;
  });
  const detail = selected && data?.entries.find((entry) => processKey(entry) === processKey(selected));
  const ports = detail && sockets.value?.entries.filter((entry) => isListener(entry) && ownsProcess(entry, detail));
  const changeSort = (column: ProcessColumn) => setSort((last) => ({
    column, descending: last.column === column ? !last.descending : column === 'cpu_percent' || column === 'rss_bytes',
  }));
  return <>
    <Heading title="进程" observation={<SnapshotStatus sample={sample} busy={busy} connected={connected} />}>
      {data && <label className="mon-search"><Icon name="search" /><input ref={searchInput} type="search" aria-label="搜索进程" placeholder="PID、名称或用户" value={search} onChange={(event) => setSearch(event.target.value)} /></label>}
      <Button icon="refresh" disabled={!connected || busy} onClick={() => void load()}>刷新进程</Button>
    </Heading>
    <SnapshotNotice sample={sample} connected={connected} />
    {data && <>
      {(data.partial || data.limit_reached) && <p className="mon-state mon-warn">{data.partial && (data.entries.length ? '仅部分进程可见。' : '当前快照不完整，未返回进程。')}{data.limit_reached && ' 已达到采集上限（200 项）。'}</p>}
      <div className="mon-observation mon-table-summary"><span>显示 {entries.length} / {data.entries.length} 项</span><span>CPU 为进程启动后的平均占用率</span></div>
      {selected && <section ref={inspector} tabIndex={-1} className="mon-card" aria-label="进程详情">
        <Heading title={detail ? `${detail.name} · PID ${detail.pid}` : `PID ${selected.pid} · 无匹配快照`}>
          <Button onClick={() => { select(null); searchInput.current?.focus(); }}>收起详情</Button>
        </Heading>
        {detail ? <>
          <Metrics values={[
            ['所属用户', `${username(detail)}（UID ${detail.uid}）`], ['状态', detail.state], ['CPU', percent(detail.cpu_percent)],
            ['常驻内存', bytes(detail.rss_bytes)], ['进程启动计数', count(detail.start_time_ticks)],
            ['已用 CPU 时间', `${count(detail.cpu_ticks / data.clock_ticks_per_second)} 秒`],
          ]} />
          <div className="mon-port-preview">
            <div><strong>可关联的监听 / 绑定端点</strong>
              {ports?.length ? <ul>{ports.slice(0, 4).map((port, index) => <li key={index}>{port.protocol.toUpperCase()} {endpoint(port.local_address, port.local_port)}</li>)}</ul>
                : <p>{sockets.value ? '上次快照未提供与此进程匹配的归属，不表示没有监听。' : '尚未采集连接，请到网络查看。'}</p>}
              {sockets.value && <p>连接快照：{clock(sockets.value.sampled_at_unix_seconds)}{(!connected || sockets.error) && ' · 已过期'}</p>}
            </div>
            <Button onClick={() => viewPorts(detail)}>到网络查看</Button>
          </div>
        </> : <Empty>已采集的进程列表没有匹配相同启动时间的进程；进程可能已退出、不可见，或该 PID 已被复用。</Empty>}
      </section>}
      {entries.length ? <DataTable label="进程列表" columns="process"><thead><tr>{processColumns.map(([column, label]) =>
        <th key={column} className={column === 'cpu_percent' || column === 'rss_bytes' ? 'mon-align-end' : undefined} scope="col" aria-sort={sort.column === column ? (sort.descending ? 'descending' : 'ascending') : undefined}>
          <button className="mon-sort" type="button" onClick={() => changeSort(column)}>{label}{sort.column === column && <span aria-hidden="true">{sort.descending ? '↓' : '↑'}</span>}</button>
        </th>)}</tr></thead><tbody>{entries.map((entry) => <tr key={processKey(entry)} aria-current={detail && processKey(detail) === processKey(entry) ? 'true' : undefined}>
          <td className="mon-num">{entry.pid}</td><th scope="row"><button className="mon-inline" type="button" onClick={() => select(entry)}>{entry.name}</button></th><td>{username(entry)}</td>
          <td><span className="mon-cell-chip">{entry.state}</span></td><td className="mon-num mon-align-end">{percent(entry.cpu_percent)}</td><td className="mon-num mon-align-end">{bytes(entry.rss_bytes)}</td>
        </tr>)}</tbody></DataTable> : !data.partial && <Empty>{query ? '没有匹配搜索条件的进程。' : '此快照没有可显示的进程。'}</Empty>}
    </>}
  </>;
}

const priorities = ['紧急', '警报', '严重', '错误', '警告', '注意', '信息', '调试'];
const allLogs: JournalQuery = { since_unix_seconds: null, until_unix_seconds: null, priority: null, unit: null };
type JournalSample = Journal & { query: JournalQuery };
type JournalDraft = { since: string; until: string; priority: string; unit: string };

function localInput(seconds: number | null) {
  if (seconds === null) return '';
  const date = new Date(seconds * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function JournalSection({ sample, save, collect, cancel, busy, connected }: {
  sample: Snapshot<JournalSample>; save: Save<JournalSample>; collect: Collect; cancel: () => void; busy: boolean; connected: boolean;
}) {
  const [initial] = useState(() => sample.value?.query ?? allLogs);
  const [draft, setDraft] = useState<JournalDraft>(() => ({
    since: localInput(initial.since_unix_seconds), until: localInput(initial.until_unix_seconds),
    priority: initial.priority === null ? '' : String(initial.priority), unit: initial.unit ?? '',
  }));
  const [validation, setValidation] = useState('');
  const [following, setFollowing] = useState(false);
  const follow = useRef<{ timer?: number } | null>(null);
  const cursor = useRef<string | null>(sample.value?.next_cursor ?? null);
  const data = sample.value;

  const load = useCallback(async (query: JournalQuery, after_cursor: string | null) => {
    const result = await collect<Journal>({ type: 'journal', limit: 100, ...query, after_cursor });
    if (!result) return false;
    if ('error' in result) {
      saveResult(save, result);
      return shouldRetry(result.error);
    }
    const value = result.value;
    cursor.current = value.next_cursor;
    save((last) => {
      if (after_cursor === null || !last.value) return { value: { ...value, query } };
      const known = new Set(last.value.entries.map((entry) => entry.cursor));
      const entries = [...last.value.entries, ...value.entries.filter((entry) => !known.has(entry.cursor))].slice(-maxJournalEntries);
      return { value: { ...value, query, entries, partial: last.value.partial || value.partial } };
    });
    return true;
  }, [collect, save]);

  const stopFollow = useCallback(() => {
    window.clearTimeout(follow.current?.timer);
    follow.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!connected) setFollowing(false);
    return stopFollow;
  }, [connected, stopFollow]);

  useEffect(() => { if (connected) void load(initial, null); }, [connected, initial, load]);

  function readQuery(): JournalQuery | null {
    const since_unix_seconds = draft.since ? Date.parse(draft.since) / 1000 : null;
    const until_unix_seconds = draft.until ? Date.parse(draft.until) / 1000 : null;
    const unit = draft.unit.trim();
    if ([since_unix_seconds, until_unix_seconds].some((time) => time !== null && (!Number.isInteger(time) || time < 0 || time > 253_402_300_799))) {
      setValidation('请输入 Unix 纪元至 9999 年之间的有效本机时间。');
    } else if (since_unix_seconds !== null && until_unix_seconds !== null && since_unix_seconds > until_unix_seconds) {
      setValidation('起始时间不能晚于结束时间。');
    } else if (unit && !/^[A-Za-z0-9:_.@][A-Za-z0-9:_.@-]*$/.test(unit)) {
      setValidation('服务单元只能使用字母、数字、冒号、点、下划线、@ 和连字符，且不能以连字符开头。');
    } else {
      setValidation('');
      return { since_unix_seconds, until_unix_seconds, priority: draft.priority === '' ? null : Number(draft.priority), unit: unit || null };
    }
    return null;
  }

  function refresh(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connected || busy || following) return;
    const query = readQuery();
    if (query) void load(query, null);
  }

  function startFollow() {
    const query = readQuery();
    if (!query) return;
    const same = data && (Object.keys(query) as (keyof JournalQuery)[]).every((key) => query[key] === data.query[key]);
    cursor.current = same ? data.next_cursor : null;
    const token: NonNullable<typeof follow.current> = {};
    follow.current = token;
    setFollowing(true);
    async function tick() {
      if (follow.current !== token) return;
      const ok = await load(query!, cursor.current);
      if (follow.current !== token) return;
      if (ok) token.timer = window.setTimeout(() => void tick(), followInterval);
      else {
        follow.current = null;
        setFollowing(false);
      }
    }
    void tick();
  }

  return <>
    <Heading title="系统日志" description="远端 journald，非终端历史 · 按本机时间筛选" observation={<SnapshotStatus sample={sample} busy={busy} connected={connected} />} />
    <SnapshotNotice sample={sample} connected={connected} />
    <form onSubmit={refresh} className="mon-log-form">
      <div className="mon-filters">
        <label className="mon-date">起始时间<input type="datetime-local" value={draft.since} disabled={following} onChange={(e) => setDraft({ ...draft, since: e.target.value })} /></label>
        <label className="mon-date">结束时间<input type="datetime-local" value={draft.until} disabled={following} onChange={(e) => setDraft({ ...draft, until: e.target.value })} /></label>
        <label>最低优先级<select value={draft.priority} disabled={following} onChange={(e) => setDraft({ ...draft, priority: e.target.value })}>
          <option value="">所有级别</option>{priorities.map((priority, i) => <option value={i} key={i}>{priority}及以上</option>)}
        </select></label>
        <label>服务单元<input value={draft.unit} maxLength={255} disabled={following} placeholder="sshd.service" onChange={(e) => setDraft({ ...draft, unit: e.target.value })} /></label>
      </div>
      <div className="mon-actions">
        <Button submit primary disabled={!connected || busy || following}>应用筛选</Button>
        {following ? <Button onClick={() => { stopFollow(); cancel(); setFollowing(false); }}>停止跟随</Button>
          : <Button disabled={!connected || busy} onClick={startFollow}>跟随新消息</Button>}
        {following && <span role="status" className="mon-muted">正在跟随 · 每 {followInterval / 1000} 秒检查新消息</span>}
      </div>
      {validation && <p className="mon-state mon-warn" role="alert">{validation}</p>}
    </form>
    {data && <>
      <div className="mon-observation mon-table-summary">
        <span>显示 {data.entries.length} 条 · {data.query.since_unix_seconds === null ? '不限起始' : clock(data.query.since_unix_seconds)} 至 {data.query.until_unix_seconds === null ? '不限结束' : clock(data.query.until_unix_seconds)}</span>
        <span>{data.query.priority === null ? '所有级别' : `${priorities[data.query.priority]}及以上`} · {data.query.unit || '所有服务'}</span>
      </div>
      {(data.partial || data.limit_reached) && <p className="mon-state mon-warn">{data.partial && '此快照可能不完整。'}{data.limit_reached && ' 已达到单次采集上限（100 条）。'}</p>}
      {data.entries.length === 0 ? <Empty>{data.partial ? '日志源未返回可显示的记录，结果可能不完整。' : '当前筛选范围没有日志记录。'}</Empty>
        : <DataTable label="系统日志记录" columns="journal"><thead><tr><th scope="col">时间</th><th scope="col">级别</th><th scope="col">服务单元</th><th scope="col">消息</th></tr></thead>
          <tbody>{data.entries.map((entry) => <tr key={entry.cursor}>
            <td className="mon-num">{clock(entry.timestamp_unix_micros / 1_000_000)}</td>
            <td><span className="mon-cell-chip" data-priority={entry.priority ?? undefined}>{entry.priority === null ? '未标注' : priorities[entry.priority] ?? entry.priority}</span></td><td>{entry.unit ?? '未标注'}</td>
            <td className="mon-log-message">{entry.message ?? '未提供消息内容'}</td>
          </tr>)}</tbody></DataTable>}
    </>}
  </>;
}

const networkViews = [['interfaces', '网卡流量'], ['sockets', '连接与监听'], ['diagnostics', '本机诊断']] as const;
type NetworkView = typeof networkViews[number][0];
type InterfaceSample = Interfaces & { rates: Map<string, { rx: number | null; tx: number | null }> };
const rate = (value: number | null | undefined) => value == null ? '采样中' : `${bytes(value)}/s`;

function InterfaceSection({ sample, save, collect, busy, connected }: {
  sample: Snapshot<InterfaceSample>; save: Save<InterfaceSample>; collect: Collect; busy: boolean; connected: boolean;
}) {
  const [cycle, setCycle] = useState(0);
  const baseline = useRef<Interfaces | null>(null);
  useLayoutEffect(() => { if (!connected) baseline.current = null; }, [connected]);
  const poll = useCallback(async (current: () => boolean) => {
    const result = await collect<Interfaces>({ type: 'interfaces' });
    if (!current() || !result) return false;
    if ('error' in result) {
      baseline.current = null;
      saveResult(save, result);
      return shouldRetry(result.error);
    }
    const value = result.value;
    const last = baseline.current;
    const seconds = last ? (value.uptime_millis - last.uptime_millis) / 1000 : 0;
    const previous = new Map(last?.interfaces.map((entry) => [entry.name, entry]));
    const rates: InterfaceSample['rates'] = new Map();
    for (const entry of value.interfaces) {
      const prior = previous.get(entry.name);
      if (prior) rates.set(entry.name, { rx: trafficRate(prior.rx, entry.rx, seconds), tx: trafficRate(prior.tx, entry.tx, seconds) });
    }
    baseline.current = value;
    save({ receivedAt: performance.now(), value: { ...value, rates } });
    return true;
  }, [collect, save]);
  usePolling(connected, cycle, poll);
  const data = sample.value;
  return <>
    <Heading title="网卡流量" description="速率基于相邻采样 · 流量为网卡累计计数" observation={<SnapshotStatus sample={sample} connected={connected} busy={busy} continuous />}>
      <Button icon="refresh" disabled={!connected || busy} onClick={() => setCycle((current) => current + 1)}>立即采样</Button>
    </Heading>
    <SnapshotNotice sample={sample} connected={connected} />
    {data && (data.interfaces.length ? <DataTable label="网卡流量与计数" columns="interfaces"><thead><tr>
      <th scope="col">网卡</th><th scope="col">方向</th><th scope="col" className="mon-align-end">速率</th><th scope="col" className="mon-align-end">累计流量</th><th scope="col" className="mon-align-end">数据包</th><th scope="col" className="mon-align-end">错误</th><th scope="col" className="mon-align-end">丢弃</th>
    </tr></thead>
      {data.interfaces.map((entry) => <tbody key={entry.name}>{(['rx', 'tx'] as const).map((direction) => <tr key={direction}>
        {direction === 'rx' && <th scope="rowgroup" rowSpan={2} className="mon-endpoint">{entry.name}</th>}
        <td><span className="mon-cell-chip" data-direction={direction}>{direction === 'rx' ? '接收' : '发送'}</span></td><td className="mon-num mon-align-end">{rate(data.rates.get(entry.name)?.[direction])}</td>
        {(['bytes', 'packets', 'errors', 'dropped'] as const).map((key) => <td key={key} className="mon-num mon-align-end">
          {key === 'bytes' ? bytes(entry[direction][key]) : count(entry[direction][key])}
        </td>)}
      </tr>)}</tbody>)}
    </DataTable> : <Empty>未返回当前会话可见的网卡。</Empty>)}
  </>;
}

function SocketSection({ sample, save, collect, busy, connected, filter, selectFilter, openProcess }: {
  sample: Snapshot<Sockets>; save: Save<Sockets>; collect: Collect; busy: boolean; connected: boolean; filter: ProcessIdentity | null;
  selectFilter: (value: ProcessIdentity | null) => void; openProcess: (process: ProcessIdentity) => void;
}) {
  const [listenerOnly, setListenerOnly] = useState(false);
  const load = useCallback(async () => saveResult(save, await collect<Sockets>({ type: 'sockets' })), [collect, save]);
  useEffect(() => { if (connected) void load(); }, [connected, load]);
  const data = sample.value;
  const entries = data?.entries.filter((entry) => (!listenerOnly && !filter || isListener(entry)) && (!filter || ownsProcess(entry, filter)));
  return <>
    <Heading title="连接与监听" description="TCP / UDP · 进程归属受权限与网络命名空间限制" observation={<SnapshotStatus sample={sample} connected={connected} busy={busy} />}>
      <Button icon="refresh" disabled={!connected || busy} onClick={() => void load()}>刷新连接</Button>
    </Heading>
    <SnapshotNotice sample={sample} connected={connected} />
    {filter && <div className="mon-actions mon-filter-summary"><span>筛选：PID {filter.pid} 的可确认监听 / 绑定端点</span><Button onClick={() => selectFilter(null)}>清除进程筛选</Button></div>}
    {data && <>
      {data.partial && <p className="mon-state mon-warn">连接或进程归属仅部分可见；缺少端点不表示没有监听。</p>}
      <div className="mon-filters">
        <label className="mon-checkbox"><input type="checkbox" checked={listenerOnly || !!filter} disabled={!!filter} onChange={(event) => setListenerOnly(event.target.checked)} /> 只看监听 / 绑定</label>
        <span className="mon-muted">显示 {entries?.length} / {data.entries.length} 项</span>
      </div>
      {entries?.length ? <DataTable label="TCP 与 UDP 连接" columns="sockets"><thead><tr>
        <th scope="col">协议</th><th scope="col">本地端点</th><th scope="col">对端</th><th scope="col">用途</th><th scope="col">TCP 状态</th><th scope="col">进程归属</th>
      </tr></thead><tbody>{entries.map((entry, index) => <tr key={index}>
        <td><span className="mon-cell-chip">{entry.protocol.toUpperCase()}</span></td><th scope="row" className="mon-endpoint">{endpoint(entry.local_address, entry.local_port)}</th>
        <td className="mon-endpoint">{endpoint(entry.remote_address, entry.remote_port)}</td>
        <td>{{ listening: '监听', bound: '绑定', connected: '连接', other: '其他' }[entry.role]}</td>
        <td>{entry.protocol === 'tcp' ? entry.state ?? '未知' : '不适用'}</td>
        <td><SocketOwners entry={entry} openProcess={openProcess} /></td>
      </tr>)}</tbody></DataTable> : <Empty>{filter ? '快照没有可确认属于此进程的监听端点；未知归属不计入筛选。'
        : data.partial ? '未返回符合条件的可见端点，快照不完整。'
          : listenerOnly ? '快照中没有可见的监听或绑定端点。' : '快照没有可显示的 TCP 或 UDP 连接。'}</Empty>}
    </>}
  </>;
}

function SocketOwners({ entry, openProcess }: { entry: SocketEntry; openProcess: (process: ProcessIdentity) => void }) {
  return <>
    {entry.processes.length > 0 && <ul className="mon-owners">{entry.processes.map(({ pid, name, start_time_ticks }, index) => <li key={index}>
      {start_time_ticks === null ? <span>{name} · PID {pid}<small>（启动时间未知）</small></span>
        : <button className="mon-inline" type="button" onClick={() => openProcess({ pid, start_time_ticks })}>{name} · PID {pid}</button>}
    </li>)}</ul>}
    {(entry.ownership === 'unknown' || !entry.processes.length) && <span className="mon-muted">归属未知</span>}
    {entry.ownership === 'partial' && <span className="mon-muted">仅部分归属可见</span>}
  </>;
}

function DiagnosticStatus({ sample, running, connected }: { sample: DiagnosticSnapshot<unknown>; running: boolean; connected: boolean }) {
  return <div className="mon-observation">
    {sample.sampled_at_unix_seconds !== undefined && <span>结果 <SampleClock seconds={sample.sampled_at_unix_seconds} /></span>}
    {sample.sampled_at_unix_seconds !== undefined && (!connected || running || sample.error || sample.cancelled) && <span className="mon-badge mon-warn">已过期</span>}
    {running && <span role="status">正在探测…</span>}
    {sample.cancelled && !running && <span role="status">已停止</span>}
  </div>;
}

function DiagnosticSection({ sessionId, connected, check, saveCheck, ping, savePing, trace, saveTrace, run, cancel, running }: {
  sessionId: string; connected: boolean;
  check: DiagnosticSnapshot<CheckResult>; saveCheck: Dispatch<SetStateAction<DiagnosticSnapshot<CheckResult>>>;
  ping: DiagnosticSnapshot<PingResult>; savePing: Dispatch<SetStateAction<DiagnosticSnapshot<PingResult>>>;
  trace: TraceSnapshot; saveTrace: Dispatch<SetStateAction<TraceSnapshot>>;
  run: ReturnType<typeof useOperation>['run']; cancel: () => void; running: string | null;
}) {
  const target = check.value?.target ?? ping.value?.target ?? trace.value?.target;
  const disabled = !connected || running !== null;
  function apply<T extends DiagnosticSample>(result: Result<T>, last: DiagnosticSnapshot<T>): DiagnosticSnapshot<T> {
    return 'value' in result ? { value: result.value, sampled_at_unix_seconds: result.value.sampledAtMs / 1000 }
      : { ...last, error: result.error, cancelled: false };
  }
  async function diagnose(request: DiagnosticRequest) {
    if (disabled) return;
    if (request === 'trace') {
      let hasNewHops = false;
      saveTrace((last) => ({ ...last, error: undefined, cancelled: false }));
      const result = await run<TraceResult>(request, (operationId, current) => {
        const onHop = new Channel<TraceHop>((hop) => {
          if (!current()) return;
          const previousRun = !hasNewHops;
          hasNewHops = true;
          const hopsAt = Date.now() / 1000;
          saveTrace((last) => ({ ...last, hopsAt, hops: [...(previousRun ? [] : last.hops.filter((entry) => entry.hop !== hop.hop)), hop].sort((a, b) => a.hop - b.hop) }));
        });
        return invoke('diagnostic_run', { id: sessionId, operationId, request, onHop });
      });
      if (result) saveTrace((last) => ({
        ...apply(result, last), hops: last.hops,
        hopsAt: hasNewHops && 'value' in result ? result.value.sampledAtMs / 1000 : last.hopsAt,
      }));
    } else if (request === 'check') {
      saveCheck((last) => ({ ...last, error: undefined, cancelled: false }));
      const result = await run<CheckResult>(request, (operationId) =>
        invoke('diagnostic_run', { id: sessionId, operationId, request, onHop: new Channel<TraceHop>() }));
      if (result) saveCheck((last) => apply(result, last));
    } else {
      savePing((last) => ({ ...last, error: undefined, cancelled: false }));
      const result = await run<PingResult>(request, (operationId) =>
        invoke('diagnostic_run', { id: sessionId, operationId, request, onHop: new Channel<TraceHop>() }));
      if (result) savePing((last) => apply(result, last));
    }
  }

  const latestCheck = check.value;
  const latestPing = ping.value;
  const latestTrace = trace.value;
  return <>
    <Heading title="本机诊断" description="DNS、TCP 与 SSH 会话状态相互独立 · 不执行远端命令" observation={<span className="mon-observation">目标：{target ? endpoint(target.host, target.port) : '当前 SSH 会话'}</span>} />
    {!connected && <p className="mon-state mon-warn" role="status">SSH 会话已断开，已停止本机探测。已有结果仅供参考。</p>}
    <section className="mon-card">
      <Heading title="DNS / TCP / SSH" observation={<DiagnosticStatus sample={check} running={running === 'check'} connected={connected} />}>
        <Button disabled={disabled} onClick={() => void diagnose('check')}>检测 DNS 和 TCP</Button>
        {running === 'check' && <Button onClick={() => { cancel(); saveCheck((last) => ({ ...last, cancelled: true })); }}>停止检测</Button>}
      </Heading>
      {check.error && <Failure error={check.error} />}
      <Metrics values={[
        ['DNS 解析', latestCheck ? <>{probeLabels[latestCheck.dns.status]} · {millis(latestCheck.dns.elapsedMs)}
          {latestCheck.dns.addresses.length > 0 && <small>{latestCheck.dns.addresses.join('、')}</small>}</> : '未检测'],
        ['配置的 SSH TCP 端口', latestCheck ? <>{probeLabels[latestCheck.tcp.status]}{latestCheck.tcp.elapsedMs !== null && ` · ${millis(latestCheck.tcp.elapsedMs)}`}
          {latestCheck.tcp.address && <small>{endpoint(latestCheck.tcp.address, latestCheck.target.port)}</small>}</> : '未检测'],
        ['SSH 会话', connected ? '已认证并连接' : '已断开'],
      ]} />
    </section>
    <section className="mon-card">
      <Heading title="Ping · ICMP" description="ICMP 无响应不代表 SSH 离线" observation={<DiagnosticStatus sample={ping} running={running === 'ping'} connected={connected} />}>
        <Button disabled={disabled} onClick={() => void diagnose('ping')}>运行 Ping</Button>
        {running === 'ping' && <Button onClick={() => { cancel(); savePing((last) => ({ ...last, cancelled: true })); }}>停止 Ping</Button>}
      </Heading>
      {ping.error && <Failure error={ping.error} />}
      {latestPing ? <>
        <Metrics values={[
          ['结果', probeLabels[latestPing.status]], ['目标地址', latestPing.address ?? '—'],
          ['发送 / 收到', `${latestPing.samplesSent ?? '未知'} / ${latestPing.samplesReceived ?? '未知'}`],
          ['丢包率', latestPing.lossPercent === null ? '—' : `${count(latestPing.lossPercent)}%`], ['抖动', millis(latestPing.jitterMs)],
        ]} />
        {(latestPing.rttsMs.length > 0 || latestPing.rttUpperBoundsMs.length > 0) && <p className="mon-rtt">往返时延：{
          [...latestPing.rttsMs.map((value) => millis(value)), ...latestPing.rttUpperBoundsMs.map((value) => roundTrip(null, value))].join('、')
        }</p>}
      </> : !ping.error && running !== 'ping' && <Empty>尚未运行 ICMP 探测。</Empty>}
    </section>
    <section className="mon-card">
      <Heading title="Trace · 路由跟踪" description="逐跳显示结果 · 中间跳点无响应不代表目标离线" observation={<DiagnosticStatus sample={trace} running={running === 'trace'} connected={connected} />}>
        <Button disabled={disabled} onClick={() => void diagnose('trace')}>开始 Trace</Button>
        {running === 'trace' && <Button onClick={() => { cancel(); saveTrace((last) => ({ ...last, cancelled: true })); }}>停止 Trace</Button>}
      </Heading>
      {trace.error && <Failure error={trace.error} />}
      {(latestTrace || running === 'trace' || trace.hops.length > 0) && <Metrics values={[
        ['探测协议', latestTrace?.protocol?.toUpperCase() ?? (running === 'trace' ? 'ICMP' : '—')],
        ['结果', running === 'trace' ? '运行中' : trace.cancelled ? '已停止' : latestTrace ? probeLabels[latestTrace.status] : '—'],
        ['目标地址', latestTrace?.address ?? '—'],
      ]} />}
      {trace.hopsAt !== undefined && <div className="mon-observation"><span>跳点采样：{clock(trace.hopsAt)}</span>
        {(!connected || trace.cancelled || trace.error || (latestTrace && trace.hopsAt < latestTrace.sampledAtMs / 1000)) && <span className="mon-badge mon-warn">已过期</span>}
      </div>}
      {trace.hops.length > 0 ? <DataTable label="Trace 跳点"><thead><tr><th scope="col">跳数</th><th scope="col">返回地址与往返时延</th></tr></thead>
        <tbody>{trace.hops.map((hop) => <tr key={hop.hop}>
          <td className="mon-num">{hop.hop}</td><td>{hop.probes.length ? <ul className="mon-owners">{hop.probes.map((probe, index) => <li key={index}>
            {probe.address ? `${probe.address} · ${roundTrip(probe.rttMs, probe.rttUpperBoundMs)}` : '无响应'}
          </li>)}</ul> : '无响应'}</td>
        </tr>)}</tbody></DataTable> : <Empty>{running === 'trace' ? '等待第一个跳点。' : '尚无可显示的跳点。'}</Empty>}
    </section>
  </>;
}

function MonitorWorkspace({ sessionId, connected }: { sessionId: string; connected: boolean }) {
  const bodyId = useId();
  const [section, setSection] = useState<Section>('overview');
  const [networkView, setNetworkView] = useState<NetworkView>('interfaces');
  const [selected, setSelected] = useState<ProcessIdentity | null>(null);
  const [ownerFilter, setOwnerFilter] = useState<ProcessIdentity | null>(null);
  const [overview, saveOverview] = useState<Snapshot<OverviewSample>>({});
  const [processes, saveProcesses] = useState<Snapshot<Processes>>({});
  const [journal, saveJournal] = useState<Snapshot<JournalSample>>({});
  const [interfaces, saveInterfaces] = useState<Snapshot<InterfaceSample>>({});
  const [sockets, saveSockets] = useState<Snapshot<Sockets>>({});
  const [check, saveCheck] = useState<DiagnosticSnapshot<CheckResult>>({});
  const [ping, savePing] = useState<DiagnosticSnapshot<PingResult>>({});
  const [trace, saveTrace] = useState<TraceSnapshot>({ hops: [] });
  const remote = useCollection(sessionId, connected);
  const local = useOperation(sessionId, connected);
  const scroll = useRef<HTMLDivElement>(null);
  const common = { collect: remote.collect, busy: remote.running !== null, connected };

  function cancelView() {
    remote.cancel();
    if (local.running === 'check') saveCheck((last) => ({ ...last, cancelled: true }));
    if (local.running === 'ping') savePing((last) => ({ ...last, cancelled: true }));
    if (local.running === 'trace') saveTrace((last) => ({ ...last, cancelled: true }));
    local.cancel();
    if (scroll.current) scroll.current.scrollTop = 0;
  }

  function switchSection(next: Section) {
    if (next === section) return;
    cancelView();
    setSection(next);
  }

  function switchNetwork(next: NetworkView) {
    if (next === networkView) return;
    cancelView();
    setNetworkView(next);
  }

  return <div className="mon-panel">
    <nav aria-label="监控视图" className="mon-tabs">{sections.map(([key, label]) =>
      <button key={key} type="button" aria-pressed={section === key} aria-controls={bodyId} onClick={() => switchSection(key)}><Icon name={key} />{label}</button>
    )}</nav>
    <div className="mon-body" ref={scroll} id={bodyId}>
      {section === 'overview' && <OverviewSection {...common} sample={overview} save={saveOverview} />}
      {section === 'processes' && <ProcessSection {...common} sample={processes} save={saveProcesses} sockets={sockets}
        selected={selected} select={setSelected} viewPorts={(process) => { setOwnerFilter(process); setNetworkView('sockets'); switchSection('network'); }} />}
      {section === 'journal' && <JournalSection {...common} sample={journal} save={saveJournal} cancel={remote.cancel} />}
      {section === 'network' && <>
        <nav aria-label="网络视图" className="mon-tabs mon-subtabs">{networkViews.map(([key, label]) =>
          <button key={key} type="button" aria-pressed={networkView === key} onClick={() => switchNetwork(key)}>{label}</button>
        )}</nav>
        {networkView === 'interfaces' && <InterfaceSection {...common} sample={interfaces} save={saveInterfaces} />}
        {networkView === 'sockets' && <SocketSection {...common} sample={sockets} save={saveSockets} filter={ownerFilter} selectFilter={setOwnerFilter}
          openProcess={(process) => { setSelected(process); switchSection('processes'); }} />}
        {networkView === 'diagnostics' && <DiagnosticSection {...local} sessionId={sessionId} connected={connected} check={check} saveCheck={saveCheck}
          ping={ping} savePing={savePing} trace={trace} saveTrace={saveTrace} />}
      </>}
    </div>
  </div>;
}

export function MonitorPanel({ sessionId, connected }: { sessionId: string; connected: boolean }) {
  return <MonitorWorkspace key={sessionId} sessionId={sessionId} connected={connected} />;
}
