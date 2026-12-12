import type { HostProfile } from './hosts';

type Entry = Pick<HostProfile, 'name' | 'host' | 'port' | 'username' | 'group' | 'tags'>;
type Block = { line: number; name: string; hostname?: string; user?: string; port?: string };

function staticHost(value: string) {
  if (value.includes(':')) {
    const bare = value.replace(/^\[(.+)\]$/, '$1');
    if (!/^[a-f\d:.]+$/i.test(bare)) return;
    try { return new URL(`http://[${bare}]`).hostname.slice(1, -1); } catch { return; }
  }
  const labels = value.replace(/\.$/, '');
  if (labels.length <= 253 && labels.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return value.toLowerCase();
}

function endpoint({ host, port, username }: Entry) {
  return JSON.stringify([host.toLowerCase().replace(/\.$/, ''), port, username]);
}

export function previewConfig(source: string, existing: HostProfile[]) {
  const names = new Set(existing.map(({ name }) => name.toLowerCase()));
  const targets = new Set(existing.map(endpoint));
  const entries: Entry[] = [];
  const issues: string[] = [];
  let block: Block | undefined;

  function add(entry: Entry, prefix: string) {
    const name = entry.name.toLowerCase();
    const target = endpoint(entry);
    if (names.has(name) || targets.has(target)) issues.push(prefix + '名称或连接目标冲突，已跳过');
    else {
      names.add(name);
      targets.add(target);
      entries.push(entry);
    }
  }

  if (source.trimStart().startsWith('[')) {
    let records: unknown;
    try { records = JSON.parse(source); } catch { return { entries, issues: ['JSON 格式不完整或无效。'] }; }
    if (!Array.isArray(records)) return { entries, issues: ['需要 OpenShell 主机数组。'] };
    const valid = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !/\p{Cc}/u.test(value) && new TextEncoder().encode(value).length <= 255;
    for (const [index, item] of records.entries()) {
      const prefix = `第 ${index + 1} 项：`;
      const { name, host, port, username, group, tags } = item ?? {};
      const address = typeof host === 'string' && staticHost(host);
      if (!valid(name) || !address || !valid(username) || !Number.isInteger(port) || port < 1 || port > 65535 ||
          (group != null && (!valid(group) || group.length > 80)) ||
          (tags != null && (!Array.isArray(tags) || tags.length > 12 || tags.some(tag => !valid(tag) || tag.length > 32)))) {
        issues.push(prefix + '档案字段无效，已跳过');
      } else add({ name: name.trim(), host: address, port, username: username.trim(), group, tags }, prefix);
    }
    return { entries, issues };
  }

  function finish() {
    if (!block) return;
    const { line, name, user, hostname } = block;
    const host = staticHost(hostname ?? name);
    const port = Number(block.port ?? 22);
    const prefix = `第 ${line} 行 · ${name}：`;
    if (!host) issues.push(prefix + '地址无效或非静态，已跳过');
    else if (!user || !/^[\w.@+-]{1,255}$/.test(user)) issues.push(prefix + '缺少或不支持的 User，已跳过');
    else if (!/^\d+$/.test(block.port ?? '22') || port < 1 || port > 65535) issues.push(prefix + '端口无效，已跳过');
    else add({ name, host, port, username: user }, prefix);
  }

  const lines = source.split(/\r\n?|\n/);
  if (lines.length > 20000) return { entries, issues: ['超过 20000 行，请拆分后导入。'] };
  for (const [index, raw] of lines.entries()) {
    const text = raw.trim();
    if (!text || text.startsWith('#')) continue;
    const line = index + 1;
    const match = /^([^\s=]+)(?:\s*=\s*|\s+)?(.*)$/.exec(text);
    const key = match?.[1]?.toLowerCase();
    const value = (match?.[2] ?? '').split(/\s#/, 1)[0]!.trim().replace(/^"([^"\\]*)"$/, '$1');
    if (key === 'host' || key === 'match') {
      finish();
      block = undefined;
      if (key === 'match') issues.push(`第 ${line} 行：不支持 Match，已跳过该段`);
      else if (/^[\w.:-]{1,120}$/.test(value)) block = { line, name: value };
      else issues.push(`第 ${line} 行：仅支持单个静态 Host，已跳过该段`);
    } else if (key === 'hostname' || key === 'port' || key === 'user') {
      if (!block) issues.push(`第 ${line} 行：不在支持的 Host 段内，已忽略`);
      else if (block[key] !== undefined) issues.push(`第 ${line} 行：重复字段，保留首项`);
      else block[key] = value;
    } else {
      const directive = match?.[1] ?? '';
      issues.push(`第 ${line} 行：不支持${/^[a-z]{1,32}$/i.test(directive) ? ' ' + directive : '的内容'}，已忽略`);
    }
  }
  finish();
  return { entries, issues };
}

export function exportProfiles(hosts: HostProfile[]) {
  return JSON.stringify(hosts.map(({ name, host, port, username, group, tags }) => ({ name, host, port, username, group, tags })), null, 2);
}
