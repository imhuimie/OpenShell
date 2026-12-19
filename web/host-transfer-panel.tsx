import { invoke } from '@tauri-apps/api/core';
import { useMemo, useState } from 'react';
import { DismissibleDrawer } from './drawer';
import { exportProfiles, previewConfig } from './host-transfer';
import type { HostProfile } from './hosts';
import { Icon } from './icons';
import './host-transfer.css';

const maxSize = 1024 * 1024;

export function HostTransfer({ hosts, openHostIds, update, dismiss, move }: {
  move?: { id: string; destination: string };
  hosts: HostProfile[];
  openHostIds: Set<string>;
  update: (profiles: HostProfile[]) => void;
  dismiss: (notice?: string) => void;
}) {
  const [mode, setMode] = useState(move ? '批量编辑' : '导入');
  const [source, setSource] = useState('');
  const [selected, setSelected] = useState(() => new Set(move ? [move.id] : []));
  const [filter, setFilter] = useState('');
  const [group, setGroup] = useState(move?.destination ?? '');
  const [ungroup, setUngroup] = useState(false);
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const importing = mode === '导入';
  const exporting = mode === '导出';
  const preview = useMemo(() => {
    const result = previewConfig(source, hosts);
    return result.entries.length > 500 ? { entries: [], issues: ['单批最多 500 台，请拆分后导入。'] } : result;
  }, [source, hosts]);
  const query = filter.trim().toLowerCase();
  const visible = query ? hosts.filter(profile => [profile.name, profile.host, profile.username, profile.group, ...profile.tags ?? []]
    .some(value => value?.toLowerCase().includes(query))) : hosts;
  const editable = visible.filter(({ id }) => !openHostIds.has(id));
  const checked = editable.filter(({ id }) => selected.has(id)).length;
  const chosen = hosts.filter(({ id }) => !openHostIds.has(id) && selected.has(id));
  function select(ids: string[], enabled: boolean) {
    const next = new Set(selected);
    for (const id of ids) {
      if (enabled) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
  }
  const additions = tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
  const json = exporting ? exportProfiles(hosts) : '';

  function changeSource(text: string) {
    setStatus('');
    if (new TextEncoder().encode(text).length > maxSize || /\0|-----BEGIN [^-\n]*PRIVATE KEY-----/.test(text)) {
      setSource('');
      setError('请使用不含私钥的纯文本配置，最多 1 MiB。');
    } else {
      setSource(text);
      setError('');
    }
  }

  async function readFile(file: File) {
    setBusy(true);
    setSource('');
    setStatus('');
    try {
      if (file.size > maxSize) throw new Error();
      changeSource(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
    } catch { setError('无法读取，请选择 1 MiB 以内的 UTF-8 配置文件。'); }
    finally { setBusy(false); }
  }

  async function save() {
    const requests = importing ? preview.entries.map((entry) => ({
      ...entry, id: null, group: entry.group ?? null, tags: entry.tags ?? [], authMethod: 'password', credential: { type: 'clear' },
    })) : chosen.map(({ id, name, host, port, username, authMethod, group: previous, tags: labels }) => ({
      id, name, host, port, username, authMethod, group: ungroup ? null : group.trim() || previous || null,
      tags: [...(labels ?? []), ...additions], credential: { type: 'keep' },
    }));
    const saved: HostProfile[] = [];
    setError('');
    setBusy(true);
    try {
      for (const request of requests) {
        setStatus(`正在保存 ${saved.length + 1} / ${requests.length} · ${request.name}`);
        const { profile } = await invoke<{ profile: HostProfile }>('hosts_save', { request });
        saved.push(profile);
      }
      update(saved);
      dismiss(`已${importing ? '导入' : '更新'} ${saved.length} 台主机。`);
    } catch (reason) {
      update(saved);
      if (!importing) {
        select(saved.map(profile => profile.id), false);
        setFilter('');
      }
      setStatus('');
      setError(`已保存 ${saved.length} 台，在「${requests[saved.length]?.name}」处停止。${typeof reason === 'string' ? reason : '保存失败。'}请核对剩余项后重试。`);
      setBusy(false);
    }
  }

  return <DismissibleDrawer className="side-drawer host-editor host-transfer" aria-labelledby="transfer-title" dismiss={() => dismiss()} lockOutside={busy}>
    <div className="drawer-header"><h2 id="transfer-title">主机配置</h2>
      <button type="button" className="icon-button" aria-label="关闭主机配置" disabled={busy} onClick={() => dismiss()}><Icon name="collapse" /></button>
    </div>
    <div className="drawer-body">
      <fieldset className="form-fields" disabled={busy}>
        <div className="transfer-options" role="group" aria-label="配置操作">
          {['导入', '导出', '批量编辑'].map((option) => <button key={option} autoFocus={option === '导入'} className="tool-button" type="button" aria-pressed={mode === option}
            disabled={!hosts.length && option !== '导入'} onClick={() => { setMode(option); setError(''); setStatus(''); }}>{option}</button>)}
        </div>
        {importing ? <>
          <div className="drawer-section">
            <label>粘贴 OpenSSH 配置或 OpenShell JSON<textarea rows={6} spellCheck={false} autoComplete="off" placeholder={'Host demo\n  HostName demo.example.org\n  User admin\n  Port 22'} value={source} onChange={(event) => changeSource(event.target.value)} /></label>
            <label>或选择配置文件<input type="file" onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void readFile(file);
            }} /></label>
            <p className="hint">OpenSSH 仅解析单个静态 Host、HostName、User 和 Port。须指定 User，地址默认使用别名，端口默认 22。JSON 还原分组与标签。新档案默认密码认证，不执行指令、不导入凭据或信任，不自动连接。</p>
          </div>
          <div className="drawer-section">
            <h3>导入预览 · {preview.entries.length} 台</h3>
            <p className="hint">同名或相同地址、端口和用户名的档案会跳过。请核对地址，尤其是依赖代理或全局设置的主机。</p>
            {preview.issues.length > 0 && <details open><summary>跳过或忽略 · {preview.issues.length} 项</summary>
              {preview.issues.slice(0, 100).map((issue, index) => <p className="hint" key={index}>{issue}</p>)}
              {preview.issues.length > 100 && <p className="hint">仅显示前 100 项。</p>}
            </details>}
            {preview.entries.map((entry) => <div key={entry.name}><strong>{entry.name}</strong><p className="hint">{entry.username}@{entry.host} · 端口 {entry.port}{entry.group && ` · ${entry.group}`}{!!entry.tags?.length && ` · ${entry.tags.join('、')}`}</p></div>)}
          </div>
        </> : exporting ? <div className="drawer-section">
          <h3>导出全部主机 · {hosts.length} 台</h3>
          <p className="hint">仅含名称、地址、端口、用户名、分组和标签。不含凭据、引用或信任记录。请妥善保管明文 JSON。</p>
          <textarea aria-label="导出配置 JSON" readOnly rows={12} value={json} onFocus={(event) => event.target.select()} />
          <a className="tool-button" download="openshell-hosts.json" href={`data:application/json;charset=utf-8,${encodeURIComponent(json)}`}>下载 JSON</a>
        </div> : <>
          <div className="drawer-section">
            <label>移至分组<input autoFocus={!!move} list="host-group-paths" maxLength={80} disabled={ungroup} placeholder="留空保留原分组" value={group} onChange={(event) => setGroup(event.target.value)} /></label>
            <p className="hint">{ungroup ? '保存后，所选主机将不再属于任何分组。' : '用 / 分隔层级，例如：生产环境/华东。'}</p>
            <label><input type="checkbox" checked={ungroup} onChange={event => setUngroup(event.target.checked)} />移出分组</label>
            <label>追加标签<input maxLength={512} placeholder="用逗号分隔，保留原标签" value={tags} onChange={(event) => setTags(event.target.value)} /></label>
            <p className="hint">每台最多 12 个标签，每个最多 32 个字符。保留原凭据；已打开的主机不可选。</p>
          </div>
          <div className="drawer-section">
            <input type="search" aria-label="筛选批量编辑主机" placeholder="搜索名称、地址、用户名、分组或标签" value={filter} onChange={event => setFilter(event.target.value)} />
            <label><input type="checkbox" disabled={!editable.length} checked={!!editable.length && checked === editable.length}
              ref={node => { if (node) node.indeterminate = checked > 0 && checked < editable.length; }}
              onChange={event => select(editable.map(({ id }) => id), event.target.checked)} />全选可编辑主机（当前 {editable.length} 台）</label>
            {!visible.length && <p className="hint">未找到匹配的主机。</p>}
            {visible.map(({ id, name, host, username, group, port, tags }) => <label key={id}>
              <input type="checkbox" disabled={openHostIds.has(id)} checked={selected.has(id)} onChange={event => select([id], event.target.checked)} />{name}
              <span className="hint">{username}@{host} · {port} · {group || '未分组'} {tags?.join('、')}</span>
            </label>)}
          </div>
        </>}
      </fieldset>
    </div>
    {mode === '批量编辑' && chosen.length > 0 && <div className="batch-summary">
      <span role="status">已选 {chosen.length} 台{chosen.length > checked && `，其中 ${chosen.length - checked} 台不在当前筛选中`}</span>
      <button className="tool-button" type="button" disabled={busy} onClick={() => setSelected(new Set())}>清空选择</button>
    </div>}
    {error && <p className="field-error" role="alert">{error}</p>}
    {status && <p className="hint" role="status">{status}</p>}
    <div className="drawer-footer">
      <button type="button" className="button secondary" disabled={busy} onClick={() => dismiss()}>取消</button>
      {exporting ? <button type="button" className="button primary" onClick={async () => {
        setError(''); setStatus(''); setBusy(true);
        try { await navigator.clipboard.writeText(json); setStatus('已复制配置。'); }
        catch { setError('无法访问剪贴板，请手动复制。'); }
        finally { setBusy(false); }
      }}>复制 JSON</button> : <button className="button primary" type="button" onClick={() => void save()}
        disabled={busy || (importing ? !preview.entries.length : !chosen.length || (!ungroup && !group.trim() && !additions.length))}>
        {importing ? `确认导入 ${preview.entries.length} 台` : `保存更改 ${chosen.length} 台`}
      </button>}
    </div>
  </DismissibleDrawer>;
}
