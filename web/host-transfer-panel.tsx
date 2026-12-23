import { invoke } from '@tauri-apps/api/core';
import { useMemo, useState } from 'react';
import { DismissibleDrawer } from './drawer';
import { exportProfiles, previewConfig } from './host-transfer';
import type { HostProfile } from './hosts';
import { Icon } from './icons';
import { BatchFields, batchPlan, initialBatch } from './host-batch';
import { shades, symbols, type useHostPreferences } from './host-preferences';
import './host-transfer.css';

const maxSize = 1024 * 1024;

export function HostTransfer({ hosts, openHostIds, update, dismiss, move, preferences, slots, connect, currentGroup, paths }: {
  paths: Map<string, string[]>;
  preferences: ReturnType<typeof useHostPreferences>;
  slots: number;
  connect: (profiles: HostProfile[]) => void;
  currentGroup: string | null;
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
  const [edit, setEdit] = useState(() => initialBatch(move?.destination ?? ''));
  const [destination, setDestination] = useState('');
  const [excluded, setExcluded] = useState(new Set<string>());
  const [icon, setIcon] = useState<keyof typeof symbols | ''>('');
  const [color, setColor] = useState('');
  const [inGroup, setInGroup] = useState(!!currentGroup);
  const connecting = mode === '批量连接';
  const editing = mode === '批量编辑';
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
  const imports = preview.entries.filter(entry => !excluded.has(entry.name));
  const visible = hosts.filter(profile => (!connecting || !inGroup || !currentGroup || paths.get(profile.id)?.includes(currentGroup)) &&
    (!query || [profile.name, profile.host, profile.username, profile.group, ...profile.tags ?? []].some(value => value?.toLowerCase().includes(query))));
  const available = (profile: HostProfile) => !openHostIds.has(profile.id) && (!connecting || (!profile.jumpHostId && !profile.proxy && profile.hasStoredCredential && !profile.needsPassphrase));
  const editable = visible.filter(available);
  const checked = editable.filter(({ id }) => selected.has(id)).length;
  const chosen = hosts.filter(profile => available(profile) && selected.has(profile.id));
  const plan = batchPlan(chosen, edit, hosts);
  const badgeChange = !edit.copy && !!(icon || color);
  const problem = editing ? plan.error : connecting && chosen.length > slots ? `剩余 ${slots} 个标签位，请减少选择。` : '';
  function select(ids: string[], enabled: boolean) {
    const next = new Set(selected);
    for (const id of ids) {
      if (enabled) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
  }
  const excludedRoutes = exporting ? hosts.filter(host => host.jumpHostId || host.proxy).length : 0;
  const json = exporting ? exportProfiles(hosts) : '';

  function changeSource(text: string) {
    setExcluded(new Set());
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

  function applyBadges(profiles: HostProfile[]) {
    if (!editing || !badgeChange) return;
    for (const { id } of profiles) {
      const badge = preferences.badges[id];
      preferences.setBadge(id, {
        icon: icon || badge?.icon || 'server',
        color: color === '' ? badge?.color ?? null : color === 'auto' ? null : Number(color),
      });
    }
  }

  async function save() {
    if (connecting) {
      dismiss();
      connect(chosen);
      return;
    }
    const requests = importing ? imports.map(entry => ({
      ...entry, id: null, proxy: null, group: destination.trim() || entry.group || null, tags: entry.tags ?? [], authMethod: 'password', credential: { type: 'clear' },
    })) : plan.changed ? plan.requests : [];
    const saved: HostProfile[] = [];
    setError('');
    setBusy(true);
    try {
      for (const request of requests) {
        setStatus(`正在保存 ${saved.length + 1} / ${requests.length} · ${request.name}`);
        const { profile } = await invoke<{ profile: HostProfile }>('hosts_save', { request });
        saved.push(profile);
      }
      if (saved.length) update(saved);
      applyBadges(chosen);
      dismiss(`已${importing ? '导入' : edit.copy ? '复制' : '更新'} ${importing ? saved.length : chosen.length} 台主机。`);
    } catch (reason) {
      update(saved);
      if (!importing) {
        applyBadges(saved);
        select(chosen.slice(0, saved.length).map(profile => profile.id), false);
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
          {['导入', '导出', '批量编辑', '批量连接'].map((option) => <button key={option} autoFocus={option === '导入'} className="tool-button" type="button" aria-pressed={mode === option}
            disabled={!hosts.length && option !== '导入'} onClick={() => {
              if (option === mode) return;
              if (connecting || option === '批量连接') { setSelected(new Set()); setFilter(''); }
              setMode(option); setError(''); setStatus('');
            }}>{option}</button>)}
        </div>
        {importing ? <>
          <div className="drawer-section">
            <label>粘贴 OpenSSH 配置、CSV 或 OpenShell JSON<textarea rows={6} spellCheck={false} autoComplete="off" placeholder={'Host demo\n  HostName demo.example.org\n  User admin\n  Port 22'} value={source} onChange={(event) => changeSource(event.target.value)} /></label>
            <label>或选择配置文件<input type="file" onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void readFile(file);
            }} /></label>
            <p className="hint">OpenSSH 仅解析单个静态 Host、HostName、User 和 Port。须指定 User，地址默认使用别名，端口默认 22。JSON 还原分组与标签。新档案默认密码认证，不执行指令、不导入凭据或信任，不自动连接。</p>
          </div>
          <div className="drawer-section">
            <h3>导入预览 · {preview.entries.length} 台</h3>
            <p className="hint">CSV 首行为列名：host、username 必填；name、port、group、tags 可选。标签用分号分隔。重复或冲突的档案不会覆盖已有主机。</p>
            <label>目标分组<input list="host-group-paths" maxLength={80} placeholder="留空保留来源分组" value={destination} onChange={e => setDestination(e.target.value)} /></label>
            {!!preview.entries.length && <label><input type="checkbox" checked={imports.length === preview.entries.length}
              ref={node => { if (node) node.indeterminate = !!imports.length && imports.length < preview.entries.length; }}
              onChange={event => setExcluded(new Set(event.target.checked ? [] : preview.entries.map(entry => entry.name)))} />全选可导入主机</label>}
            {preview.issues.length > 0 && <details open><summary>跳过或忽略 · {preview.issues.length} 项</summary>
              {preview.issues.slice(0, 100).map((issue, index) => <p className="hint" key={index}>{issue}</p>)}
              {preview.issues.length > 100 && <p className="hint">仅显示前 100 项。</p>}
            </details>}
            {preview.entries.map(entry => <label key={entry.name}>
              <input type="checkbox" checked={!excluded.has(entry.name)} onChange={event => {
                const next = new Set(excluded);
                if (event.target.checked) next.delete(entry.name); else next.add(entry.name);
                setExcluded(next);
              }} />{entry.name}
              <span className="hint">{entry.username}@{entry.host} · 端口 {entry.port} · {destination.trim() || entry.group || '未分组'}{!!entry.tags?.length && ` · ${entry.tags.join('、')}`}</span>
            </label>)}
          </div>
        </> : exporting ? <div className="drawer-section">
          <h3>导出直连主机 · {hosts.length - excludedRoutes} 台</h3>
          {excludedRoutes > 0 && <p className="hint">已排除 {excludedRoutes} 台依赖跳板或代理的主机，避免导入后误直连。</p>}
          <p className="hint">仅含名称、地址、端口、用户名、分组和标签。不含凭据、引用或信任记录。请妥善保管明文 JSON。</p>
          <textarea aria-label="导出配置 JSON" readOnly rows={12} value={json} onFocus={(event) => event.target.select()} />
          <a className="tool-button" download="openshell-hosts.json" href={`data:application/json;charset=utf-8,${encodeURIComponent(json)}`}>下载 JSON</a>
        </div> : <>
          {connecting ? <div className="drawer-section">
            <p className="hint">将分别直连所选主机，不启用日志。仅可选未打开、无需跳板或代理且已保存凭据、无需额外口令的主机。剩余 {slots} 个标签位。</p>
            {currentGroup && <label><input type="checkbox" checked={inGroup} onChange={e => { setSelected(new Set()); setInGroup(e.target.checked); }} />仅显示「{currentGroup}」及子组</label>}
            {!!chosen.length && <p>直连预览：{chosen.map(p => p.name).join('、')}</p>}
          </div> : <>
            <BatchFields chosen={chosen} edit={edit} setEdit={setEdit} move={!!move} plan={plan} />
            {!edit.copy && <div className="drawer-section">
              <h3>本机显示</h3>
              <label>图标<select value={icon} onChange={e => setIcon(e.target.value as typeof icon)}>
                <option value="">保留原图标</option>{Object.entries(symbols).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
              </select></label>
              <label>颜色<select value={color} onChange={e => setColor(e.target.value)}>
                <option value="">保留原颜色</option><option value="auto">跟随分组</option>{shades.map((title, i) => <option key={i} value={i}>{title}</option>)}
              </select></label>
            </div>}
          </>}
          <div className="drawer-section">
            <input type="search" aria-label={`筛选${mode}主机`} placeholder="搜索名称、地址、用户名、分组或标签" value={filter} onChange={event => setFilter(event.target.value)} />
            <label><input type="checkbox" disabled={!editable.length} checked={!!editable.length && checked === editable.length}
              ref={node => { if (node) node.indeterminate = checked > 0 && checked < editable.length; }}
              onChange={event => select(editable.map(({ id }) => id), event.target.checked)} />全选可{connecting ? '连接' : '编辑'}主机（当前 {editable.length} 台）</label>
            {!visible.length && <p className="hint">未找到匹配的主机。</p>}
            {visible.map(profile => <label key={profile.id}>
              <input type="checkbox" disabled={!available(profile)} checked={selected.has(profile.id)} onChange={event => select([profile.id], event.target.checked)} />{profile.name}
              <span className="hint">{profile.username}@{profile.host} · {profile.port}{profile.jumpHostId && ' · 需跳板'}{profile.proxy && ' · 需代理'} · {profile.group || '未分组'} {profile.tags?.join('、')}</span>
            </label>)}
          </div>
        </>}
      </fieldset>
    </div>
    {(editing || connecting) && chosen.length > 0 && <div className="batch-summary">
      <span role="status">已选 {chosen.length} 台{chosen.length > checked && `，其中 ${chosen.length - checked} 台不在当前筛选中`}</span>
      <button className="tool-button" type="button" disabled={busy} onClick={() => setSelected(new Set())}>清空选择</button>
    </div>}
    {(problem || error) && <p className="field-error" role="alert">{problem || error}</p>}
    {status && <p className="hint" role="status">{status}</p>}
    <div className="drawer-footer">
      <button type="button" className="button secondary" disabled={busy} onClick={() => dismiss()}>取消</button>
      {exporting ? <button type="button" className="button primary" onClick={async () => {
        setError(''); setStatus(''); setBusy(true);
        try { await navigator.clipboard.writeText(json); setStatus('已复制配置。'); }
        catch { setError('无法访问剪贴板，请手动复制。'); }
        finally { setBusy(false); }
      }}>复制 JSON</button> : <button className="button primary" type="button" onClick={() => void save()}
        disabled={busy || !!problem || (importing ? !imports.length : !chosen.length || (editing && !plan.changed && !badgeChange))}>
        {importing ? `确认导入 ${imports.length} 台` : `${connecting ? '确认直连' : edit.copy ? '确认复制' : '保存更改'} ${chosen.length} 台`}
      </button>}
    </div>
  </DismissibleDrawer>;
}
