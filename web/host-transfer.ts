import type { HostProfile } from './hosts';

type Entry = Pick<HostProfile, 'name' | 'host' | 'port' | 'username' | 'group' | 'tags'>;
type Block = { line: number; name: string; hostname?: string; user?: string; port?: string };

export function proxyIdentity(proxy: HostProfile['proxy']) {
  return proxy ? JSON.stringify([proxy.kind, proxy.host, proxy.port, proxy.username]) : undefined;
}

export function staticHost(value: string) {
  if (value.includes(':')) {
    const bare = value.replace(/^\[(.+)\]$/, '$1');
    if (!/^[a-f\d:.]+$/i.test(bare)) return;
    try { return new URL(`http://[${bare}]`).hostname.slice(1, -1); } catch { return; }
  }
  const labels = value.replace(/\.$/, '');
  if (labels.length <= 253 && labels.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return value.toLowerCase();
}

function endpoint({ host, port, username }: Entry) {
  return JSON.stringify([(staticHost(host) ?? host).toLowerCase().replace(/\.$/, ''), port, username]);
}

function valid(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/\p{Cc}/u.test(value) && new TextEncoder().encode(value).length <= 255;
}

function profile(item: unknown): Entry | undefined {
  if (!item || typeof item !== 'object' || ('jumpHostId' in item && item.jumpHostId != null) || ('proxy' in item && item.proxy != null)) return;
  const { name, host, port, username, group, tags } = item as Partial<Entry>;
  const address = typeof host === 'string' && staticHost(host);
  if (!valid(name) || !address || !valid(username) || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      (group != null && (!valid(group) || group.length > 80)) ||
      (tags != null && (!Array.isArray(tags) || tags.length > 12 || tags.some(tag => !valid(tag) || tag.length > 32)))) return;
  return { name: name.trim(), host: address, port, username: username.trim(), group, tags };
}

function csvFields(line: string) {
  const fields: string[] = [];
  let value = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (line[i + 1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === ',') {
      fields.push(value.trim());
      value = '';
      closed = false;
    } else if (closed) {
      if (ch !== ' ') return;
    } else if (ch === '"') {
      if (value.trim()) return;
      quoted = true;
      value = '';
    } else value += ch;
  }
  if (quoted) return;
  fields.push(value.trim());
  return fields;
}

const columns = new Set(['host', 'username', 'name', 'port', 'group', 'tags']);

function csvProfile(header: string[], fields: string[]) {
  const field = (key: string) => fields[header.indexOf(key)];
  const host = field('host');
  const port = field('port') || '22';
  if (!/^\d+$/.test(port)) return;
  return profile({
    host, name: field('name') || host, username: field('username'), port: Number(port),
    group: field('group') || undefined, tags: field('tags')?.split(/[,;]/).map(tag => tag.trim()).filter(Boolean),
  });
}

export function previewConfig(source: string, existing: HostProfile[]) {
  const names = new Set(existing.map(({ name }) => name.toLowerCase()));
  const pairs = new Set(existing.map(entry => JSON.stringify([entry.name.toLowerCase(), endpoint(entry)])));
  const targets = new Set(existing.map(endpoint));
  const entries: Entry[] = [];
  const issues: string[] = [];
  let block: Block | undefined;

  function add(entry: Entry, prefix: string) {
    const name = entry.name.toLowerCase();
    const target = endpoint(entry);
    const pair = JSON.stringify([name, target]);
    if (pairs.has(pair)) issues.push(prefix + '重复主机，已跳过');
    else if (names.has(name)) issues.push(prefix + '名称冲突，已跳过');
    else if (targets.has(target)) issues.push(prefix + '连接目标冲突，已跳过');
    else {
      pairs.add(pair);
      names.add(name);
      targets.add(target);
      entries.push(entry);
    }
  }

  if (source.trimStart().startsWith('[')) {
    let records: unknown;
    try { records = JSON.parse(source); } catch { return { entries, issues: ['JSON 格式不完整或无效。'] }; }
    if (!Array.isArray(records)) return { entries, issues: ['需要 OpenShell 主机数组。'] };
    for (const [index, item] of records.entries()) {
      const prefix = `第 ${index + 1} 项：`;
      const entry = profile(item);
      if (entry) add(entry, prefix);
      else issues.push(prefix + '档案字段无效，已跳过');
    }
    return { entries, issues };
  }

  const lines = source.split(/\r\n?|\n/);
  if (lines.length > 20000) return { entries, issues: ['超过 20000 行，请拆分后导入。'] };
  const first = lines.findIndex(line => line.trim());
  const headerLine = lines[first]?.trim() ?? '';
  if (headerLine.includes(',') && !headerLine.startsWith('#') && !/^[a-z]+(?:\s*=|\s+[^\s,])/i.test(headerLine)) {
    const header = csvFields(headerLine)?.map(field => field.toLowerCase());
    if (!header || !header.includes('host') || !header.includes('username') || new Set(header).size !== header.length ||
        header.some(field => !columns.has(field))) {
      return { entries, issues: ['CSV 表头无效：必须包含 host、username，仅允许 name、port、group、tags 作为可选列，不得重复或包含凭据。'] };
    }
    for (let i = first + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line.trim()) continue;
      const prefix = `第 ${i + 1} 行：`;
      const fields = csvFields(line);
      if (!fields) return { entries: [], issues: [prefix + 'CSV 引号无效或存在跨行字段，已停止导入'] };
      if (fields.length !== header.length) issues.push(prefix + 'CSV 列数与表头不符，已跳过');
      else {
        const entry = csvProfile(header, fields);
        if (entry) add(entry, prefix);
        else issues.push(prefix + 'CSV 档案字段无效，已跳过');
      }
    }
    return { entries, issues };
  }

  const blocked = new Set<string>();
  const candidates: { entry: Entry; prefix: string }[] = [];
  function finish() {
    if (!block) return;
    const { line, name, user, hostname } = block;
    const host = staticHost(hostname ?? name);
    const port = Number(block.port ?? 22);
    const prefix = `第 ${line} 行 · ${name}：`;
    if (!host) issues.push(prefix + '地址无效或非静态，已跳过');
    else if (!user || !/^[\w.@+-]{1,255}$/.test(user)) issues.push(prefix + '缺少或不支持的 User，已跳过');
    else if (!/^\d+$/.test(block.port ?? '22') || port < 1 || port > 65535) issues.push(prefix + '端口无效，已跳过');
    else candidates.push({ entry: { name, host, port, username: user }, prefix });
  }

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
    } else if (key === 'proxyjump' || key === 'proxycommand' || key === 'include' || key === 'canonicalizehostname' ||
               key === 'hostkeyalias' || key === 'bindaddress' || key === 'bindinterface' || key === 'proxyusefdpass' ||
               (!block && (key === 'hostname' || key === 'port'))) {
      const reason = `第 ${line} 行：不支持 ${match![1]}`;
      if (!block || key === 'include') return { entries: [], issues: [reason + '，无法确定影响范围，已停止导入'] };
      blocked.add(block.name.toLowerCase());
      issues.push(reason + `，已跳过主机 ${block.name}`);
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
  for (const { entry, prefix } of candidates) {
    if (!blocked.has(entry.name.toLowerCase())) add(entry, prefix);
  }
  return { entries, issues };
}

export function exportProfiles(hosts: HostProfile[]) {
  return JSON.stringify(hosts.filter(h => !h.jumpHostId && !h.proxy).map(({ name, host, port, username, group, tags }) => ({ name, host, port, username, group, tags })), null, 2);
}
