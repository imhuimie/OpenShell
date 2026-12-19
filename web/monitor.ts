export type Sampled = { sampled_at_unix_seconds: number };

export type CpuTimes = Record<'user' | 'nice' | 'system' | 'idle' | 'iowait' | 'irq' | 'softirq' | 'steal', number>;
export type Overview = Sampled & {
  type: 'overview';
  os_name: string | null;
  kernel: string | null;
  filesystems: { mount: string; total_bytes: number; available_bytes: number }[] | null;
  root_filesystem: { total_bytes: number; available_bytes: number } | null;
  uptime_millis: number;
  cpu_total: CpuTimes;
  cpu_cores: { id: number; times: CpuTimes }[];
  load: { one: number; five: number; fifteen: number };
  memory: { total_bytes: number; available_bytes: number; swap_total_bytes: number; swap_free_bytes: number };
};

export type ProcessIdentity = { pid: number; start_time_ticks: number };
export type ProcessEntry = ProcessIdentity & {
  name: string;
  username: string | null;
  uid: number;
  state: string;
  cpu_ticks: number;
  cpu_percent: number | null;
  rss_bytes: number;
};
export type Processes = Sampled & {
  type: 'processes';
  uptime_millis: number;
  clock_ticks_per_second: number;
  entries: ProcessEntry[];
  partial: boolean;
  limit_reached: boolean;
};

export type JournalQuery = {
  since_unix_seconds: number | null;
  until_unix_seconds: number | null;
  priority: number | null;
  unit: string | null;
};
export type JournalEntry = {
  cursor: string;
  timestamp_unix_micros: number;
  priority: number | null;
  unit: string | null;
  message: string | null;
};
export type Journal = Sampled & {
  type: 'journal';
  entries: JournalEntry[];
  next_cursor: string | null;
  partial: boolean;
  limit_reached: boolean;
};

export type Traffic = Record<'bytes' | 'packets' | 'errors' | 'dropped', number>;
export type InterfaceEntry = { name: string; rx: Traffic; tx: Traffic };
export type Interfaces = Sampled & { type: 'interfaces'; uptime_millis: number; interfaces: InterfaceEntry[] };
export type SocketEntry = {
  protocol: 'tcp' | 'udp';
  state: string | null;
  local_address: string;
  local_port: number | null;
  remote_address: string;
  remote_port: number | null;
  role: 'listening' | 'bound' | 'connected' | 'other';
  processes: { pid: number; name: string; start_time_ticks: number | null }[];
  ownership: 'visible' | 'partial' | 'unknown';
};
export type Sockets = Sampled & { type: 'sockets'; entries: SocketEntry[]; partial: boolean };
export type MonitorResult = Overview | Processes | Journal | Interfaces | Sockets;
export type MonitorRequest =
  | { type: 'overview' | 'inventory' | 'interfaces' | 'sockets' }
  | { type: 'processes'; limit: 200 }
  | ({ type: 'journal'; limit: 100; after_cursor: string | null } & JournalQuery);

const failures = {
  invalid_request: '采集请求无效', unavailable: '当前环境不支持此采集', permission_denied: '没有读取权限',
  no_log_source: '没有可读取的受支持日志源', output_limit: '采集结果超出大小限制',
  invalid_output: '无法读取采集结果', command_failed: '远端采集失败', timeout: '请求超时',
  cancelled: '请求已取消', disconnected: 'SSH 会话已断开', busy: '采集繁忙或请求过于频繁',
  remote_rejected: '远端拒绝执行采集', transport: 'SSH 采集通道异常',
};
export type MonitorFailure = { kind: keyof typeof failures | null; message: string };
export function failureOf(error: unknown): MonitorFailure {
  if (typeof error === 'object' && error !== null && 'kind' in error && 'message' in error &&
      typeof error.kind === 'string' && Object.hasOwn(failures, error.kind) && typeof error.message === 'string') {
    return { kind: error.kind as keyof typeof failures, message: error.message };
  }
  return { kind: null, message: typeof error === 'string' ? error : error instanceof Error ? error.message : '' };
}
export function failureLabel(error: MonitorFailure) {
  return error.kind ? failures[error.kind] : '请求失败';
}

export const probeLabels = {
  resolved: '已解析', numeric_address: '数字 IP，无需解析', connected: '可连通', replied: '收到响应', reached: '已到达目标', no_response: '未收到响应',
  permission_denied: '权限不足', network_unreachable: '网络不可达', unavailable: '平台不支持或工具不可用',
  unknown_network: '无法确定网络状态', timeout: '超时', cancelled: '已取消', busy: '已有诊断正在运行',
  rate_limited: '请求过于频繁，请稍后重试', not_attempted: '未执行', connection_refused: '连接被拒绝',
};
type ProbeStatus = keyof typeof probeLabels;
export type DiagnosticSample = { source: 'local'; sampledAtMs: number; target: { host: string; port: number } };
export type CheckResult = DiagnosticSample & {
  dns: { status: ProbeStatus; addresses: string[]; elapsedMs: number };
  tcp: { status: ProbeStatus; address: string | null; elapsedMs: number | null };
};
export type PingResult = DiagnosticSample & {
  address: string | null;
  status: ProbeStatus;
  samplesSent: number | null;
  samplesReceived: number | null;
  rttsMs: number[];
  rttUpperBoundsMs: number[];
  jitterMs: number | null;
  lossPercent: number | null;
};
export type TraceHop = { hop: number; probes: { address: string | null; rttMs: number | null; rttUpperBoundMs: number | null }[] };
export type TraceResult = DiagnosticSample & { address: string | null; protocol: 'icmp' | null; status: ProbeStatus };
export type DiagnosticRequest = 'check' | 'ping' | 'trace';

export function cpuUsage(previous: CpuTimes, current: CpuTimes) {
  let total = 0;
  let idle = 0;
  for (const field of Object.keys(previous) as (keyof CpuTimes)[]) {
    const difference = current[field] - previous[field];
    if (difference < 0) return null;
    total += difference;
    if (field === 'idle' || field === 'iowait') idle += difference;
  }
  return total > 0 ? (total - idle) / total * 100 : null;
}

export function trafficRate(previous: Traffic, current: Traffic, seconds: number) {
  return seconds > 0 && current.bytes >= previous.bytes && current.packets >= previous.packets &&
    current.errors >= previous.errors && current.dropped >= previous.dropped
    ? (current.bytes - previous.bytes) / seconds : null;
}

export const processKey = ({ pid, start_time_ticks }: ProcessIdentity) => `${pid}:${start_time_ticks}`;
export function ownsProcess(endpoint: SocketEntry, process: ProcessIdentity) {
  return endpoint.processes.some((owner) => owner.pid === process.pid && owner.start_time_ticks === process.start_time_ticks);
}

export const isListener = ({ role }: SocketEntry) => role === 'listening' || role === 'bound';
export function endpoint(address: string, port: number | null) {
  if (port === null) return address || '—';
  return `${address.includes(':') && !address.startsWith('[') ? `[${address}]` : address}:${port}`;
}
