import type { HostProfile } from './hosts';

export type BatchEdit = {
  group: string;
  ungroup: boolean;
  tags: string;
  removeTags: string;
  port: string;
  username: string;
  copy: boolean;
};

export function initialBatch(destination: string): BatchEdit {
  return { group: destination, ungroup: false, tags: '', removeTags: '', port: '', username: '', copy: false };
}

const encoder = new TextEncoder();

function copyName(name: string, names: Set<string>) {
  const stem = Array.from(name);
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? ' 副本' : ` 副本 ${i}`;
    while (encoder.encode(stem.join('') + suffix).length > 255) stem.pop();
    const candidate = stem.join('').trimEnd() + suffix;
    if (!names.has(candidate.toLowerCase())) {
      names.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

function splitTags(value: string) {
  return value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
}

export function batchPlan(chosen: HostProfile[], edit: BatchEdit, hosts: HostProfile[]) {
  const names = new Set(edit.copy ? hosts.map(host => host.name.toLowerCase()) : []);
  const additions = splitTags(edit.tags);
  const removals = new Set(splitTags(edit.removeTags).map(tag => tag.toLowerCase()));
  const group = edit.ungroup ? '' : edit.group.trim();
  const username = edit.username.trim();
  const port = edit.port.trim();
  let error = '';
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) error = '端口须为 1 至 65535 的整数。';
  else if (/\p{Cc}/u.test(username) || encoder.encode(username).length > 255) error = '用户名不能包含控制字符或超过 255 字节。';
  else if (/\p{Cc}/u.test(group) || group.length > 80) error = '分组不能包含控制字符或超过 80 个字符。';
  else if ([...additions, ...removals].some(tag => tag.length > 32 || /\p{Cc}/u.test(tag))) error = '标签不能包含控制字符或超过 32 个字符。';
  else if (additions.some(tag => removals.has(tag.toLowerCase()))) error = '同一标签不能同时追加和删除。';

  let changed = false;
  const requests = chosen.map(profile => {
    const { id, name, host, authMethod, tags: original = [] } = profile;
    const tags = original.filter(tag => !removals.has(tag.toLowerCase()));
    const seen = new Set(tags.map(tag => tag.toLowerCase()));
    for (const tag of additions) {
      if (!seen.has(tag.toLowerCase())) tags.push(tag);
      seen.add(tag.toLowerCase());
    }
    if (tags.length > 12) error ||= `「${name}」将超过 12 个标签，请减少追加或删除部分标签。`;
    if (edit.copy && profile.proxy?.username) error ||= `「${name}」使用代理认证，请单独复制并重新输入代理密码。`;
    const request = {
      id: edit.copy ? null : id, name: edit.copy ? copyName(name, names) : name, host, authMethod,
      jumpHostId: profile.jumpHostId ?? null, proxy: profile.proxy ?? null,
      group: edit.ungroup ? null : group || profile.group || null, tags,
      username: username || profile.username, port: port ? Number(port) : profile.port,
      credential: { type: edit.copy ? 'clear' as const : 'keep' as const },
    };
    const identityChanged = request.username !== profile.username || request.port !== profile.port;
    if (identityChanged && !edit.copy && hosts.some(h => h.jumpHostId === profile.id)) {
      error ||= `「${name}」被其他主机用作跳板，请先解除引用再修改连接身份。`;
    }
    if (identityChanged && profile.hasStoredCredential && !edit.copy) {
      error ||= `「${name}」已有保存的凭据，不能批量更改端口或用户名。请取消选择该主机、留空对应字段或改为复制。`;
    }
    changed ||= edit.copy || identityChanged || request.group !== (profile.group || null) ||
      tags.length !== original.length || tags.some((tag, i) => tag !== original[i]);
    return request;
  });
  return { requests: error ? [] : requests, error, changed };
}

export function BatchFields({ chosen, edit, setEdit, move, plan }: {
  chosen: HostProfile[];
  edit: BatchEdit;
  setEdit: (edit: BatchEdit) => void;
  move: boolean;
  plan: ReturnType<typeof batchPlan>;
}) {
  return <div className="drawer-section">
    <label>移至分组<input autoFocus={move} list="host-group-paths" maxLength={80} disabled={edit.ungroup} placeholder="留空保留原分组" value={edit.group} onChange={event => setEdit({ ...edit, group: event.target.value })} /></label>
    <p className="hint">{edit.ungroup ? '保存后，目标档案将不再属于任何分组。' : '用 / 分隔层级，例如：生产环境/华东。'}</p>
    <label><input type="checkbox" checked={edit.ungroup} onChange={event => setEdit({ ...edit, ungroup: event.target.checked })} />移出分组</label>
    <label>追加标签<input maxLength={512} placeholder="用逗号分隔，保留原标签" value={edit.tags} onChange={event => setEdit({ ...edit, tags: event.target.value })} /></label>
    <label>删除标签<input maxLength={512} placeholder="用逗号分隔，不区分大小写" value={edit.removeTags} onChange={event => setEdit({ ...edit, removeTags: event.target.value })} /></label>
    <p className="hint">每台最多 12 个标签，每个最多 32 个字符。已打开的主机不可选。</p>
    <label>端口<input inputMode="numeric" placeholder="留空保留原端口" value={edit.port} onChange={event => setEdit({ ...edit, port: event.target.value })} /></label>
    <label>用户名<input autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={255} placeholder="留空保留原用户名" value={edit.username} onChange={event => setEdit({ ...edit, username: event.target.value })} /></label>
    <label><input type="checkbox" checked={edit.copy} onChange={event => setEdit({ ...edit, copy: event.target.checked })} />批量复制</label>
    <p className="hint">{edit.copy ? '更改仅应用于副本，保留跳板及代理限制，不复制凭据，不修改原档案。' : '保留原凭据。有已保存凭据的主机不能更改端口或用户名。'}</p>
    {!!chosen.length && !plan.error && <>
      <h3>{edit.copy ? '复制' : '变更'}预览 · {chosen.length} 台</h3>
      {!plan.changed ? <p className="hint">连接档案无变更，本机显示可单独调整。</p> : <div style={{ maxHeight: '24vh', overflow: 'auto' }} tabIndex={0}>
        {plan.requests.map((request, index) => {
          const before = chosen[index]!;
          const fields = [
            ['分组', before.group ? `「${before.group}」` : '未分组', request.group ? `「${request.group}」` : '未分组'],
            ['标签', before.tags?.map(tag => `「${tag}」`).join(' ') || '无', request.tags.map(tag => `「${tag}」`).join(' ') || '无'],
            ['端口', before.port, request.port],
            ['用户名', before.username, request.username],
          ].filter(([, previous, next]) => previous !== next);
          return <div key={before.id}>
            <strong>{before.name}{edit.copy && ` → ${request.name}`}</strong>
            {fields.map(([label, previous, next]) => <p className="hint" key={label}>{label}：{previous} → {next}</p>)}
            {!fields.length && !edit.copy && <p className="hint">无变更</p>}
          </div>;
        })}
      </div>}
    </>}
  </div>;
}
