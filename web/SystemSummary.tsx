import { useEffect, useState } from 'react';
import { Icon } from './icons';
import { failureLabel, probeLabels, processKey, type PingResult, type Processes, type ProcessIdentity, type Sampled } from './monitor';
import { bytes, millis, percent, rate, uptime, type DiagnosticSnapshot, type InterfaceSample, type OverviewSample, type Snapshot } from './monitor-samples';
import './system-summary.css';

type Props = {
  host: string; address: string; jump?: '跳板' | '代理'; connected: boolean;
  overview: Snapshot<OverviewSample>; interfaces: Snapshot<InterfaceSample>; processes: Snapshot<Processes>;
  ping: DiagnosticSnapshot<PingResult>; pingActive: boolean; pingDisabled: boolean;
  togglePing: () => void; retry: () => void;
  open: (target: 'overview' | 'processes' | 'interfaces' | 'diagnostics', process?: ProcessIdentity) => void;
};

const capacity = 36;
const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium' });

function useHistory<T>(sample: T | undefined) {
  const [history, setHistory] = useState<T[]>([]);
  useEffect(() => {
    setHistory(last => !sample ? [] : last.at(-1) === sample ? last : [...last, sample].slice(-capacity));
  }, [sample]);
  return history;
}

type Series = (number | null | undefined)[];
function Trend({ label, primary, secondary = [], scale }: { label: string; primary: Series; secondary?: Series; scale?: number }) {
  const peak = scale ?? (Math.max(0, ...[...primary, ...secondary].map(value => value ?? 0)) || 1);
  function curve(values: Series, kind: 'ss-receive' | 'ss-send') {
    const last = values.at(-1);
    const y = (value: number) => 41 - 37 * value / peak;
    const line = values.map((value, index) => {
      if (value == null) return '';
      const x = 4 + (capacity - values.length + index) * 6;
      return values[index - 1] == null ? `M${x} ${y(value)}h0` : `L${x} ${y(value)}`;
    }).join(' ');
    return <g className={kind}>
      <path d={line} strokeDasharray={kind === 'ss-send' ? '4 3' : undefined} />
      {last != null && <circle cx="214" cy={y(last)} r="2.3" fill="currentColor" />}
    </g>;
  }
  return <svg className="ss-trend" role="img" aria-label={label} viewBox="0 0 218 45" preserveAspectRatio="none">
    <path className="ss-grid" d="M0 13H218M0 22H218M0 31H218M40 0V45M85 0V45M130 0V45M175 0V45" />
    {curve(primary, 'ss-receive')}
    {secondary.length > 0 && curve(secondary, 'ss-send')}
  </svg>;
}

function SampleStatus({ sample, connected, retry }: { sample: Snapshot<Sampled>; connected: boolean; retry: () => void }) {
  const { value, error, receivedAt } = sample;
  const stale = value && (!connected || error || (receivedAt !== undefined && performance.now() - receivedAt > 15_000));
  if (!error && !stale) return value ? null : <div>{connected ? '正在采集…' : '暂无样本'}</div>;
  return <div className="ss-row ss-warn" role="status">
    <span title={error?.message}>{error && failureLabel(error)}{stale && ` 已过期 · ${clock.format(value.sampled_at_unix_seconds * 1000)}`}</span>
    {connected && <button type="button" onClick={retry}>重试</button>}
  </div>;
}

function Gauge({ label, usage, detail, empty = '—', metric = 'cpu' }: { label: string; usage: number | null; detail?: string; empty?: string; metric?: 'cpu' | 'memory' | 'swap' | 'disk' }) {
  const warning = usage !== null && usage >= 90;
  return <div className={warning ? 'ss-gauge ss-warn' : 'ss-gauge'} data-metric={metric}>
    <div className="ss-row"><b className="ss-clip" title={label}>{label}</b>{detail && <span>{detail}</span>}
      <strong>{warning && '高 '}{usage === null ? empty : percent(usage)}</strong></div>
    {usage !== null && <div className="ss-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={usage} aria-valuetext={percent(usage)}><div style={{ width: `${usage}%` }} /></div>}
  </div>;
}

function Storage({ label, total, free, metric = 'disk' }: { label: string; total: number; free: number; metric?: 'memory' | 'swap' | 'disk' }) {
  const valid = total > 0 && free >= 0 && free <= total;
  return <Gauge label={label} metric={metric} usage={valid ? (total - free) / total * 100 : null}
    detail={valid ? `${bytes(metric === 'disk' ? free : total - free)} / ${bytes(total)}` : undefined} empty="不可用" />;
}

const metrics = { cpu: 'CPU', memory: '内存', swap: 'Swap' } as const;

function ResourceTrends({ data, live }: { data: OverviewSample; live: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [selected, select] = useState<keyof typeof metrics>('cpu');
  const hasSwap = data.memory.swap_total_bytes > 0;
  const field = selected === 'swap' && !hasSwap ? 'cpu' : selected;
  const series = data.points.map(point => point[field]);
  const valid = series.filter(value => value !== null);
  const waiting = live ? '采样中' : '—';
  return <details className="ss-resources" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>资源趋势与各核负载</summary>
    {expanded && <>
      <div className="ss-row" role="group" aria-label="趋势指标">
        {(['cpu', 'memory', 'swap'] as const).map(key => (key !== 'swap' || hasSwap) &&
          <button key={key} type="button" aria-pressed={field === key} onClick={() => select(key)}>{metrics[key]}</button>)}
      </div>
      {valid.length ? <>
        <Trend label={`${metrics[field]} 使用率趋势，0 至 100%`} primary={series} scale={100} />
        <div className="ss-row"><span>最近 {valid.length} 个有效样本</span><b>峰值 {percent(Math.max(...valid))}</b></div>
      </> : <span>{live ? '等待有效样本' : '暂无有效样本'}</span>}
      {data.cores.length ? <div className="ss-cores" role="group" aria-label="各核 CPU 使用率" tabIndex={0}>
        {data.cores.map(core => <Gauge key={core.id} label={`CPU ${core.id}`} usage={core.use} empty={waiting} />)}
      </div> : <span>未返回各核计数</span>}
    </>}
  </details>;
}

function Ranking({ processes, open }: Pick<Props, 'processes' | 'open'>) {
  const [sort, setSort] = useState<'cpu_percent' | 'rss_bytes'>('cpu_percent');
  const data = processes.value;
  const rows = data?.entries.slice().sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1) || a.pid - b.pid).slice(0, 5);
  return <>
    <div className="ss-rank ss-rank-head">
      <button type="button" className="ss-heading" onClick={() => open('processes')}><Icon name="list" size={15} />进程 Top 5</button>
      <button type="button" title="按进程启动以来的平均 CPU 占用率降序" aria-pressed={sort === 'cpu_percent'} onClick={() => setSort('cpu_percent')}>平均 CPU</button>
      <button type="button" title="按常驻内存降序" aria-pressed={sort === 'rss_bytes'} onClick={() => setSort('rss_bytes')}>RSS</button>
    </div>
    {rows?.map(entry => <button type="button" key={processKey(entry)} className="ss-rank" title={`${entry.name} · PID ${entry.pid}`}
      onClick={() => open('processes', { pid: entry.pid, start_time_ticks: entry.start_time_ticks })}>
      <span className="ss-clip">{entry.name}</span><span>{entry.cpu_percent === null ? '—' : percent(entry.cpu_percent)}</span><span>{bytes(entry.rss_bytes)}</span>
    </button>)}
    {rows?.length === 0 && <div>未返回进程</div>}
    {(data?.partial || data?.limit_reached) && <div className="ss-warn">{data.partial && '仅部分进程可见 '}{data.limit_reached && '已达采集上限'}</div>}
  </>;
}

function Network({ interfaces, open, connected }: Pick<Props, 'interfaces' | 'open' | 'connected'>) {
  const [selected, setSelected] = useState('');
  const data = interfaces.value;
  const history = useHistory(data?.rates);
  const names = data?.interfaces.map(entry => entry.name) ?? [];
  const name = names.includes(selected) ? selected : names.find(item => item !== 'lo') ?? names[0];
  const current = name ? data?.rates.get(name) : undefined;
  const speed = (value?: number | null) => value == null && (!connected || interfaces.error) ? '—' : rate(value);
  return <>
    <div className="ss-row">
      <button type="button" className="ss-heading" onClick={() => open('interfaces')}><Icon name="traffic" size={15} />网络流量<Icon name="chevronRight" size={12} /></button>
      {name && <select aria-label="选择网卡" value={name} title={name} onChange={event => setSelected(event.target.value)}>
        {names.map(item => <option key={item}>{item}</option>)}
      </select>}
    </div>
    {data && !name && <div>未发现网卡</div>}
    {name && <>
      <div className="ss-row ss-rates"><span className="ss-receive">↓ {speed(current?.rx)}</span><span className="ss-send">↑ {speed(current?.tx)}</span></div>
      <Trend label={`${name} 流量趋势，实线接收，虚线发送`} primary={history.map(sample => sample.get(name)?.rx)} secondary={history.map(sample => sample.get(name)?.tx)} />
    </>}
  </>;
}

function Ping({ ping, pingActive, pingDisabled, jump, connected, togglePing, open }: Pick<Props, 'ping' | 'pingActive' | 'pingDisabled' | 'jump' | 'connected' | 'togglePing' | 'open'>) {
  const result = ping.value;
  const history = useHistory(result);
  const exact = result?.rttsMs ?? [];
  const bounds = result?.rttUpperBoundsMs ?? [];
  const count = exact.length + bounds.length;
  const average = count ? [...exact, ...bounds].reduce((sum, value) => sum + value, 0) / count : null;
  const current = bounds.length ? (exact.length ? '—' : `<${millis(bounds.at(-1))}`) : millis(exact.at(-1));
  return <>
    <div className="ss-row">
      <button type="button" className="ss-heading" onClick={() => open('diagnostics')}><Icon name="activity" size={15} />本地 ICMP<Icon name="chevronRight" size={12} /></button>
      <button type="button" className="ss-action" onClick={togglePing} disabled={!!jump || !connected || (!pingActive && pingDisabled)}>{pingActive ? '停止 Ping' : '开始 Ping'}</button>
    </div>
    {jump ? <div>{jump}连接不支持本地 Ping</div> : <>
      {ping.error && <div role="status" className="ss-warn" title={ping.error.message}>{failureLabel(ping.error)}{result && ' · 已过期'}</div>}
      {pingActive && !result && !ping.error && <div role="status">探测中…</div>}
      {pingDisabled && connected && !pingActive && <div>诊断忙，请稍后重试</div>}
      {result && <>
        <div className="ss-row"><span>{!connected || ping.cancelled ? '上次结果' : probeLabels[result.status]}</span><time>{clock.format(result.sampledAtMs)}</time></div>
        <div className="ss-ping">
          <span title="最近一次回应；混合精确值与上界时顺序未知">当前<b>{current}</b></span>
          <span>平均<b>{bounds.length > 0 && '<'}{millis(average)}</b></span>
          <span>丢包<b>{result.lossPercent == null ? '—' : percent(result.lossPercent)}</b></span>
        </div>
        <Trend label="RTT 趋势，仅显示精确时延" primary={history.flatMap(sample => sample.rttsMs.length ? sample.rttsMs : [null]).slice(-capacity)} />
        {bounds.length > 0 && <div>时延上界不计入趋势</div>}
      </>}
    </>}
  </>;
}

export function SystemSummary(props: Props) {
  const { host, address, connected, jump, overview, interfaces, processes, retry, open } = props;
  const [copy, setCopy] = useState('复制');
  const data = overview.value;
  const memory = data?.memory;
  const mounts = data?.filesystems ?? [];
  const root = data?.root_filesystem;
  const status = { connected, retry };
  async function copyAddress() {
    try { await navigator.clipboard.writeText(address); setCopy('已复制'); }
    catch { setCopy('复制失败'); }
  }
  return <div className="system-summary">
    <section className="ss-host">
      <div className="ss-row ss-identity"><strong className="ss-clip" title={host}>{host}</strong>
        <span className={`ss-connection ${connected ? 'ss-online' : 'ss-warn'}`}>{connected ? '已连接' : '已断开'} · {jump ?? '直连'}</span></div>
      <div className="ss-row ss-endpoint"><span className="ss-address">{address}</span><button type="button" aria-label="复制主机地址" title="复制主机地址" onClick={copyAddress} onBlur={() => setCopy('复制')}><Icon name={copy === '已复制' ? 'check' : 'copy'} size={14} /></button></div>
      {copy !== '复制' && <span role="status">{copy}</span>}
      <SampleStatus sample={overview} {...status} />
      {data && <>
        <div className="ss-row"><span>系统</span><b className="ss-clip" title={data.os_name ?? undefined}>{data.os_name || '—'}</b></div>
        <div className="ss-row"><span>内核</span><b className="ss-clip" title={data.kernel ?? undefined}>{data.kernel || '—'}</b></div>
        <div className="ss-row"><span>运行</span><b>{uptime(data.uptime_millis)}</b></div>
        <div className="ss-row" title="最近 1、5、15 分钟平均负载"><span>负载</span><b>{[data.load.one, data.load.five, data.load.fifteen].map(value => value.toFixed(2)).join(' / ')}</b></div>
      </>}
    </section>
    <section>
      <div className="ss-row"><button type="button" className="ss-heading" onClick={() => open('overview')}><Icon name="server" size={15} />资源概览<Icon name="chevronRight" size={12} /></button>
        {data && <time title="远端采样时间">{clock.format(data.sampled_at_unix_seconds * 1000)}</time>}</div>
      {memory && data && <>
        <Gauge label="CPU" detail={data.cpu_cores.length ? `${data.cpu_cores.length} 核` : undefined} usage={data.cpu} empty={connected && !overview.error ? '采样中' : '—'} />
        <Storage metric="memory" label="内存" total={memory.total_bytes} free={memory.available_bytes} />
        {memory.swap_total_bytes === 0 ? <Gauge label="Swap" usage={null} empty="未配置" /> : <Storage metric="swap" label="Swap" total={memory.swap_total_bytes} free={memory.swap_free_bytes} />}
        <ResourceTrends data={data} live={connected && !overview.error} />
      </>}
    </section>
    <section><Ranking {...props} /><SampleStatus sample={processes} {...status} /></section>
    <section><Network {...props} /><SampleStatus sample={interfaces} {...status} /></section>
    <section><Ping {...props} /></section>
    <section>
      <div className="ss-row"><strong className="ss-heading"><Icon name="database" size={15} />磁盘</strong><span className="ss-caption">可用 / 总量 · 使用率</span></div>
      {data && !data.filesystems && <div className="ss-warn">挂载列表不可用</div>}
      {data && !mounts.length && !root && data.filesystems && <div>未发现挂载点</div>}
      {root && !mounts.some(item => item.mount === '/') && <Storage label="/" total={root.total_bytes} free={root.available_bytes} />}
      {mounts.map((item, index) => <Storage key={`${item.mount}:${index}`} label={item.mount} total={item.total_bytes} free={item.available_bytes} />)}
    </section>
  </div>;
}
