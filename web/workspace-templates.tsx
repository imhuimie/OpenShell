import { useState } from 'react';
import { WorkspaceDialog } from './command-palette';
import { proxyIdentity } from './host-transfer';
import { addressLabel, type HostProfile } from './hosts';
import { shades } from './host-preferences';
import { Icon } from './icons';

const key = 'openshell.splitTemplates';
type Slot = { hostId: string; alias?: string; color?: number };
type Layout = { ids: string[]; axis: 'row' | 'column' };
type Template = { name: string; slots: Slot[]; axis: Layout['axis'] } & ({ ratio: number } | { width: number; height: number });
type Pane = { id: string; host?: HostProfile; alias?: string; color?: number; available: boolean; viaJump: boolean };
export type ResolvedLayout = Layout & { width: number; height: number; labels: Map<string, Slot> };

export function readTemplates(): Template[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(list)) return [];
    const validRatio = (n: number) => Number.isInteger(n) && n >= 35 && n <= 65;
    return list.filter(t => typeof t?.name === 'string' && !!t.name.trim() && ['row', 'column'].includes(t.axis) && Array.isArray(t.slots) &&
      ('ratio' in t ? [1, 2].includes(t.slots.length) && validRatio(t.ratio) : [3, 4].includes(t.slots.length) && validRatio(t.width) && validRatio(t.height)) &&
      t.slots.every((s: Slot) => typeof s?.hostId === 'string' && (s.alias === undefined || typeof s.alias === 'string') &&
        (s.color === undefined || (Number.isInteger(s.color) && s.color >= 0 && s.color < shades.length))));
  } catch { return []; }
}

export function readyPanes(panes: Pane[], hosts: HostProfile[]) {
  return panes.filter(({ available, host }) => available && host && hosts.some(h =>
    h.id === host.id && h.host === host.host && h.port === host.port && h.username === host.username
    && proxyIdentity(h.proxy) === proxyIdentity(host.proxy)));
}

export function resolveTemplate(template: Template, ready: Pane[]) {
  const available = new Set(ready);
  const items = template.slots.map(slot => ({ slot, pane: undefined as Pane | undefined }));
  // 先保留同名会话，避免前面的缺失别名占用后面的匹配项。
  for (const exact of [true, false]) {
    for (const item of items) {
      if (item.pane) continue;
      const pane = [...available].find(p => p.host?.id === item.slot.hostId && (!exact || p.alias === item.slot.alias));
      if (pane) {
        item.pane = pane;
        available.delete(pane);
      }
    }
  }
  const labels = new Map(items.flatMap(({ pane, slot }) => pane ? [[pane.id, slot] as const] : []));
  const { axis } = template;
  const width = 'ratio' in template ? (axis === 'row' ? template.ratio : 50) : template.width;
  const height = 'ratio' in template ? (axis === 'column' ? template.ratio : 50) : template.height;
  const resolved = labels.size === items.length ? { ids: [...labels.keys()], axis, width, height, labels } : undefined;
  return { items, resolved };
}

export function WorkspaceTemplates({ hosts, panes, layout, width, height, close, apply, connect, first }: {
  first?: string;
  hosts: HostProfile[]; panes: Pane[]; layout: Layout | null; width: number; height: number; close: () => void;
  apply: (layout: ResolvedLayout) => void;
  connect?: (host: HostProfile) => void;
}) {
  const [templates, setTemplates] = useState(readTemplates);
  const ordered = first ? [...templates].sort((a, b) => Number(b.name === first) - Number(a.name === first)) : templates;
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [action, setAction] = useState<{ template: Template; kind: '重命名' | '更新' | '移除' }>();
  const ready = readyPanes(panes, hosts);
  const slots = layout?.ids.flatMap(id => {
    const pane = ready.find(p => p.id === id);
    return pane?.host ? [{ hostId: pane.host.id, alias: pane.alias, color: pane.color }] : [];
  }) ?? [];
  const current = layout && slots.length === layout.ids.length ? {
    slots, axis: layout.axis, ...(slots.length > 2 ? { width, height } : { ratio: layout.axis === 'row' ? width : height }),
  } : undefined;
  function save(next: Template[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setTemplates(next);
      setError('');
      setAction(undefined);
      setName('');
    } catch { setError('无法保存更改，请检查本机存储。'); }
  }
  function named(value: string, original?: Template) {
    const title = value.trim();
    if (!title) { setError('请输入模板名称。'); return; }
    if (templates.some(t => t !== original && t.name === title)) { setError('模板名称已存在。'); return; }
    if (original) save(templates.map(t => t === original ? { ...t, name: title } : t));
    else if (current) save([{ name: title, ...current }, ...templates]);
  }
  return <WorkspaceDialog title="工作区模板" close={close}>
    <section className="settings workspace-templates">
      <header><h2>工作区模板</h2><button className="icon-button" aria-label="关闭工作区模板" onClick={close}><Icon name="close" /></button></header>
      <div className="settings-page">
        <small>在本机保存 1–4 个已保存主机的标签、颜色和布局。切换不关闭其他会话，也不恢复命令、进程或凭据。缺少连接时请先手动打开。</small>
        {current ? <form className="form-fields" onSubmit={event => { event.preventDefault(); named(name); }}>
          <label>模板名称<input maxLength={64} value={name} onChange={event => setName(event.target.value)} /></label>
          <small>当前 {slots.length} 屏：{slots.map(slot => slot.alias ?? hosts.find(h => h.id === slot.hostId)?.name).join('、')}</small>
          <button type="submit" disabled={!name.trim() || !!action} className="button primary">{slots.length === 1 ? '保存当前标签' : '保存当前分屏'}</button>
        </form> : <p className="hint">请切换到已保存主机的就绪终端或分屏。临时连接和本地终端不保存。</p>}
        {error && !action && <p role="alert" className="field-error">{error}</p>}
        {ordered.map(template => {
          const { items, resolved } = resolveTemplate(template, ready);
          const count = items.length;
          const summary = 'ratio' in template ? (count === 1 ? '单屏' : `${template.axis === 'row' ? '左右' : '上下'} ${template.ratio}%`)
            : `${count === 3 ? '三' : '四'}屏 · 列宽 ${template.width}% · 行高 ${template.height}%`;
          return <section key={template.name} className="drawer-section">
            <h3>{template.name} · {summary}</h3>
            {items.map(({ pane, slot }, index) => {
              const host = hosts.find(h => h.id === slot.hostId);
              return <div key={index}>
                {host ? <small>{index + 1}. {slot.alias ?? host.name}{slot.color !== undefined && ` · ${shades[slot.color]}`} · {host.username}@{addressLabel(host)} · {pane ? `已连接：${pane.alias ?? host.name}（标签 ${panes.indexOf(pane) + 1}${pane.viaJump ? '，经跳板' : pane.host?.proxy ? '，经代理' : ''}）` : '未连接'}</small> : '主机已不存在'}
                {host && !pane && <button className="tool-button" disabled={!connect} onClick={() => { close(); connect?.(host); }}>打开连接选项</button>}
              </div>;
            })}
            {action?.template === template ? <form className="form-fields" onSubmit={event => {
              event.preventDefault();
              if (action.kind === '重命名') named(String(new FormData(event.currentTarget).get('title')), template);
              else if (action.kind === '移除') save(templates.filter(t => t !== template));
              else if (current) save(templates.map(t => t === template ? { name: t.name, ...current } : t));
            }}>
              {action.kind === '重命名' ? <label>新模板名称<input autoFocus name="title" maxLength={64} defaultValue={template.name} /></label>
                : <small>{action.kind === '更新' ? `用当前 ${slots.length} 屏布局和标签覆盖「${template.name}」？` : `移除「${template.name}」？不会关闭任何会话。`}</small>}
              {error && <p className="field-error" role="alert">{error}</p>}
              <button type="button" className="button secondary small" onClick={() => { setAction(undefined); setError(''); }}>取消</button>
              <button type="submit" disabled={action.kind === '更新' && !current} className="button primary small">确认{action.kind}</button>
            </form> : <div>
              {(['重命名', '更新', '移除'] as const).map(kind => <button key={kind} className="tool-button" disabled={!!action || (kind === '更新' && !current)}
                onClick={() => { setError(''); setAction({ template, kind }); }}>{kind}模板</button>)}
              <button className="button primary small" disabled={!resolved || !!action} onClick={() => {
                if (resolved) { apply(resolved); close(); }
              }}>应用布局和别名</button>
            </div>}
          </section>;
        })}
      </div>
    </section>
  </WorkspaceDialog>;
}
