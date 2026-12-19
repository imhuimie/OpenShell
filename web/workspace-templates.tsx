import { useState } from 'react';
import { WorkspaceDialog } from './command-palette';
import { addressLabel, type HostProfile } from './hosts';
import { Icon } from './icons';

const key = 'openshell.splitTemplates';
type Slot = { hostId: string; alias?: string };
type Layout = { ids: string[]; axis: 'row' | 'column' };
type Template = { name: string; slots: Slot[]; axis: Layout['axis'] } & ({ ratio: number } | { width: number; height: number });
type Pane = { id: string; host?: HostProfile; alias?: string; available: boolean };

export function readTemplates(): Template[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(list)) return [];
    const validRatio = (n: number) => Number.isInteger(n) && n >= 35 && n <= 65;
    return list.filter(t => typeof t?.name === 'string' && ['row', 'column'].includes(t.axis) && Array.isArray(t.slots) &&
      ('ratio' in t ? t.slots.length === 2 && validRatio(t.ratio) : t.slots.length === 4 && validRatio(t.width) && validRatio(t.height)) &&
      t.slots.every((s: Slot) => typeof s?.hostId === 'string' && (s.alias === undefined || typeof s.alias === 'string')));
  } catch { return []; }
}

export function WorkspaceTemplates({ hosts, panes, layout, width, height, close, apply, connect, first }: {
  first?: string;
  hosts: HostProfile[]; panes: Pane[]; layout: Layout | null; width: number; height: number; close: () => void;
  apply: (layout: Layout, width: number, height: number, aliases: Map<string, string | undefined>) => void;
  connect?: (host: HostProfile) => void;
}) {
  const [templates, setTemplates] = useState(readTemplates);
  const ordered = first ? [...templates].sort((a, b) => Number(b.name === first) - Number(a.name === first)) : templates;
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const ready = panes.filter(({ available, host }) => available && host && hosts.some(h =>
    h.id === host.id && h.host === host.host && h.port === host.port && h.username === host.username));
  const slots = layout?.ids.flatMap(id => {
    const pane = ready.find(p => p.id === id);
    return pane?.host ? [{ hostId: pane.host.id, alias: pane.alias }] : [];
  }) ?? [];
  function save(next: Template[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setTemplates(next);
      setError('');
      setName('');
    } catch { setError('无法保存更改，请检查本机存储。'); }
  }
  return <WorkspaceDialog title="工作区模板" close={close}>
    <section className="settings">
      <header><h2>工作区模板</h2><button className="icon-button" aria-label="关闭工作区模板" onClick={close}><Icon name="close" /></button></header>
      <div className="settings-page">
        <small>在本机保存双屏或四屏的主机引用、标签别名和比例。应用时仅排列已连接的标签，不恢复远端进程。缺少连接时请逐个打开后再应用。</small>
        {layout && slots.length === layout.ids.length && (slots.length === 2 || slots.length === 4) ? <form className="form-fields" onSubmit={event => {
          event.preventDefault();
          if (!name.trim()) return;
          if (templates.some(t => t.name === name.trim())) { setError('模板名称已存在。'); return; }
          const size = slots.length === 4 ? { width, height } : { ratio: layout.axis === 'row' ? width : height };
          save([{ name: name.trim(), slots, axis: layout.axis, ...size }, ...templates]);
        }}>
          <label>模板名称<input maxLength={64} value={name} onChange={event => setName(event.target.value)} /></label>
          <button type="submit" disabled={!name.trim()} className="button primary">保存当前分屏</button>
        </form> : <p className="hint">请用已保存主机的就绪终端组成双屏或四屏，再保存模板。</p>}
        {error && <p role="alert" className="field-error">{error}</p>}
        {ordered.map(template => {
          const available = new Set(ready);
          const items = template.slots.map(slot => ({ host: hosts.find(h => h.id === slot.hostId), slot, pane: undefined as Pane | undefined }));
          // 先为所有槽位保留同名会话，避免前面的缺失别名占用后面的匹配项。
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
          const aliases = new Map(items.flatMap(({ pane, slot }) => pane ? [[pane.id, slot.alias] as const] : []));
          const complete = aliases.size === items.length;
          return <section key={template.name} className="drawer-section">
            <h3>{template.name} · {'ratio' in template ? `${template.axis === 'row' ? '左右' : '上下'} ${template.ratio}%` : `四屏 · 列宽 ${template.width}% · 行高 ${template.height}%`}</h3>
            {items.map(({ host, pane, slot }, index) => <div key={index}>
              {host ? <small>{slot.alias ?? host.name} · {host.username}@{addressLabel(host)} · {pane ? `已连接：${pane.alias ?? host.name}（标签 ${panes.indexOf(pane) + 1}）` : '未连接'}</small> : '主机已不存在'}
              {host && !pane && <button className="tool-button" disabled={!connect} onClick={() => { close(); connect?.(host); }}>打开连接选项</button>}
            </div>)}
            <div><button className="button secondary small" onClick={() => save(templates.filter(t => t !== template))}>移除模板</button>
              <button className="button primary small" disabled={!complete} onClick={() => {
                if (!complete) return;
                const { axis } = template;
                const cols = 'ratio' in template ? (axis === 'row' ? template.ratio : 50) : template.width;
                const rows = 'ratio' in template ? (axis === 'column' ? template.ratio : 50) : template.height;
                apply({ ids: [...aliases.keys()], axis }, cols, rows, aliases);
                close();
              }}>应用布局和别名</button></div>
          </section>;
        })}
      </div>
    </section>
  </WorkspaceDialog>;
}
