import { useState } from 'react';
import { WorkspaceDialog } from './command-palette';
import { addressLabel, type HostProfile } from './hosts';
import { Icon } from './icons';

const key = 'openshell.splitTemplates';
type Slot = { hostId: string; alias?: string };
type Layout = { first: string; second: string; axis: 'row' | 'column' };
type Template = { name: string; slots: Slot[]; axis: Layout['axis']; ratio: number };
type Pane = { id: string; host?: HostProfile; alias?: string; available: boolean };

function readTemplates(): Template[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(list)) return [];
    return list.filter(t => typeof t?.name === 'string' && ['row', 'column'].includes(t.axis) && Number.isInteger(t.ratio) && t.ratio >= 35 && t.ratio <= 65 &&
      Array.isArray(t.slots) && t.slots.length === 2 && t.slots.every((s: Slot) => typeof s?.hostId === 'string' && (s.alias === undefined || typeof s.alias === 'string')));
  } catch { return []; }
}

export function WorkspaceTemplates({ hosts, panes, pair, ratio, close, apply, connect }: {
  hosts: HostProfile[]; panes: Pane[]; pair: Layout | null; ratio: number; close: () => void;
  apply: (layout: Layout, ratio: number, aliases: Map<string, string | undefined>) => void;
  connect?: (host: HostProfile) => void;
}) {
  const [templates, setTemplates] = useState(readTemplates);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const slots = pair ? [pair.first, pair.second].flatMap(id => {
    const pane = panes.find(p => p.id === id);
    return pane?.available && pane.host ? [{ hostId: pane.host.id, alias: pane.alias }] : [];
  }) : [];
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
        <small>在本机保存双分屏的主机引用、标签别名和比例。应用时仅排列已连接的标签，不恢复远端进程。缺少连接时请逐个打开后再应用。</small>
        {pair && slots.length === 2 ? <form className="form-fields" onSubmit={event => {
          event.preventDefault();
          if (!name.trim()) return;
          if (templates.some(t => t.name === name.trim())) { setError('模板名称已存在。'); return; }
          save([{ name: name.trim(), slots, axis: pair.axis, ratio }, ...templates]);
        }}>
          <label>模板名称<input maxLength={64} value={name} onChange={event => setName(event.target.value)} /></label>
          <button type="submit" disabled={!name.trim()} className="button primary">保存当前分屏</button>
        </form> : <p className="hint">先将两个已保存主机的终端分屏，即可保存模板。</p>}
        {error && <p role="alert" className="field-error">{error}</p>}
        {templates.map(template => {
          const used = new Set<string>();
          const items = template.slots.map(slot => {
            const available = panes.filter(pane => pane.available && pane.host?.id === slot.hostId && !used.has(pane.id));
            const pane = available.find(pane => pane.alias === slot.alias) ?? available[0];
            if (pane) used.add(pane.id);
            return { host: hosts.find(h => h.id === slot.hostId), pane, slot };
          });
          const first = items[0]?.pane;
          const second = items[1]?.pane;
          return <section key={template.name} className="drawer-section">
            <h3>{template.name} · {template.axis === 'row' ? '左右' : '上下'} {template.ratio}%</h3>
            {items.map(({ host, pane, slot }, index) => <div key={index}>
              {host ? <small>{slot.alias ?? host.name} · {host.username}@{addressLabel(host)} · {pane ? `已连接：${pane.alias ?? host.name}（标签 ${panes.indexOf(pane) + 1}）` : '未连接'}</small> : '主机已不存在'}
              {host && !pane && <button className="tool-button" disabled={!connect} onClick={() => { close(); connect?.(host); }}>打开连接选项</button>}
            </div>)}
            <div><button className="button secondary small" onClick={() => save(templates.filter(t => t !== template))}>移除模板</button>
              <button className="button primary small" disabled={!first || !second} onClick={() => {
                if (!first || !second) return;
                apply({ first: first.id, second: second.id, axis: template.axis }, template.ratio, new Map(items.map(item => [item.pane!.id, item.slot.alias])));
                close();
              }}>应用布局和别名</button></div>
          </section>;
        })}
      </div>
    </section>
  </WorkspaceDialog>;
}
