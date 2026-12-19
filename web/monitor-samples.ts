import { useCallback, useEffect, useRef, useState } from 'react';
import { cpuUsage, trafficRate, type Interfaces, type MonitorFailure, type MonitorRequest, type MonitorResult, type Overview, type Processes } from './monitor';

export type Snapshot<T> = { value?: T; error?: MonitorFailure; receivedAt?: number };
export type DiagnosticSnapshot<T> = { value?: T; error?: MonitorFailure; sampled_at_unix_seconds?: number; cancelled?: boolean };
export type Result<T> = { value: T } | { error: MonitorFailure };
export type Collect = <T extends MonitorResult>(request: MonitorRequest & { type: T['type'] | (T extends Overview ? 'inventory' : never) }) => Promise<Result<T> | undefined>;
export type OverviewPoint = { time: number; cpu: number | null; memory: number | null; swap: number | null };
export type OverviewSample = Overview & { cpu: number | null; cores: { id: number; use: number | null }[]; points: OverviewPoint[] };
export type InterfaceSample = Interfaces & { rates: Map<string, { rx: number | null; tx: number | null }> };

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
export const count = (number: number) => numberFormat.format(number);
export const percent = (number: number | null) => number === null ? '采样中' : `${count(number)}%`;
export const millis = (number: number | null | undefined) => number == null ? '—' : `${count(number)} ms`;
export const rate = (value: number | null | undefined) => value == null ? '采样中' : `${bytes(value)}/s`;
export const shouldRetry = (error: MonitorFailure) => error.kind === 'busy' || error.kind === 'timeout' || error.kind === 'transport';

export function bytes(value: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${count(value)} ${units[unit]}`;
}

export function uptime(milliseconds: number) {
  const minutes = Math.floor(milliseconds / 60_000);
  const days = Math.floor(minutes / 1440);
  return `${days ? `${days} 天 ` : ''}${Math.floor(minutes / 60) % 24} 小时 ${minutes % 60} 分`;
}

function overviewSample(value: Overview, last: Snapshot<OverviewSample>, inventory: boolean): OverviewSample {
  const previous = !last.error && last.value && value.uptime_millis > last.value.uptime_millis ? last.value : null;
  const cpu = previous ? cpuUsage(previous.cpu_total, value.cpu_total) : null;
  const oldCores = new Map(previous?.cpu_cores.map(core => [core.id, core.times]));
  const cores = value.cpu_cores.map(({ id, times }) => ({ id, use: oldCores.has(id) ? cpuUsage(oldCores.get(id)!, times) : null }));
  const { total_bytes, available_bytes, swap_total_bytes, swap_free_bytes } = value.memory;
  const memory = total_bytes > 0 ? (total_bytes - available_bytes) / total_bytes * 100 : null;
  const swap = swap_total_bytes > 0 && swap_free_bytes <= swap_total_bytes ? (1 - swap_free_bytes / swap_total_bytes) * 100 : null;
  const metadata = inventory ? value : last.value;
  const filesystems = metadata?.filesystems?.map(item => item.mount === '/' && value.root_filesystem
    ? { mount: '/', ...value.root_filesystem } : item) ?? null;
  return { ...value, cpu, cores, os_name: metadata?.os_name ?? null, kernel: metadata?.kernel ?? null,
    filesystems,
    points: [...(previous?.points ?? []), { time: value.sampled_at_unix_seconds, cpu, memory, swap }].slice(-36) };
}

function interfaceSample(value: Interfaces, last: Snapshot<InterfaceSample>): InterfaceSample {
  const previous = last.error ? undefined : last.value;
  const seconds = previous ? (value.uptime_millis - previous.uptime_millis) / 1000 : 0;
  const old = new Map(previous?.interfaces.map(entry => [entry.name, entry]));
  const rates: InterfaceSample['rates'] = new Map();
  for (const entry of value.interfaces) {
    const prior = old.get(entry.name);
    if (prior) rates.set(entry.name, { rx: trafficRate(prior.rx, entry.rx, seconds), tx: trafficRate(prior.tx, entry.tx, seconds) });
  }
  return { ...value, rates };
}

const kinds = ['overview', 'interfaces', 'processes'] as const;
type Kind = typeof kinds[number];

export function useSamples(collect: Collect, connected: boolean, sidebar: boolean, detail: string | null) {
  const [overview, saveOverview] = useState<Snapshot<OverviewSample>>({});
  const [interfaces, saveInterfaces] = useState<Snapshot<InterfaceSample>>({});
  const [processes, saveProcesses] = useState<Snapshot<Processes>>({});
  const due = useRef({ overview: 0, interfaces: 0, processes: 0, inventory: 0 });
  const [revision, wake] = useState(0);
  const refresh = useCallback((kind?: Kind) => {
    for (const field of kinds) if (!kind || field === kind) due.current[field] = 0;
    if (!kind || kind === 'overview') due.current.inventory = 0;
    wake(n => n + 1);
  }, []);
  const pending = useRef(false);
  const sample = useCallback(async (kind: Kind) => {
    pending.current = true;
    const started = performance.now();
    const inventory = kind === 'overview' && started >= due.current.inventory;
    const result = kind === 'overview' ? await collect<Overview>({ type: inventory ? 'inventory' : 'overview' })
      : kind === 'interfaces' ? await collect<Interfaces>({ type: 'interfaces' })
      : await collect<Processes>({ type: 'processes', limit: 200 });
    pending.current = false;
    if (result) {
      const receivedAt = performance.now();
      due.current[kind] = started + (kind === 'processes' ? 5000 : 2000);
      if ('error' in result) {
        if (!shouldRetry(result.error)) due.current[kind] = Infinity;
        const fail = <T>(last: Snapshot<T>) => ({ ...last, error: result.error });
        if (kind === 'overview') saveOverview(fail);
        else if (kind === 'interfaces') saveInterfaces(fail);
        else saveProcesses(fail);
      } else {
        const value = result.value;
        if (value.type === 'overview') {
          if (inventory) due.current.inventory = receivedAt + 30000;
          saveOverview(last => ({ receivedAt, value: overviewSample(value, last, inventory) }));
        } else if (value.type === 'interfaces') {
          saveInterfaces(last => ({ receivedAt, value: interfaceSample(value, last) }));
        } else saveProcesses({ receivedAt, value });
      }
    }
    wake(n => n + 1);
  }, [collect]);

  useEffect(() => {
    if (!connected || pending.current) return;
    const next = kinds.filter(kind => sidebar || detail === kind)
      .sort((a, b) => due.current[a] - due.current[b])[0];
    if (!next || !Number.isFinite(due.current[next])) return;
    const timer = window.setTimeout(() => void sample(next), Math.max(0, due.current[next] - performance.now()));
    return () => window.clearTimeout(timer);
  }, [connected, sidebar, detail, revision, sample]);
  return { overview, interfaces, processes, refresh };
}
