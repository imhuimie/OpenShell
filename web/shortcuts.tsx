import { useState } from 'react';

const actions = {
  commands: ['应用', '命令面板'], templates: ['应用', '工作区模板'],
  create: ['标签', '新建临时连接'], close: ['标签', '关闭当前终端'], previous: ['标签', '上一个终端'], next: ['标签', '下一个终端'],
  row: ['分屏', '与下一终端左右分屏'], column: ['分屏', '与下一终端上下分屏'], leave: ['分屏', '退出分屏'],
  find: ['终端', '查找当前终端'], clear: ['终端', '清空滚动缓冲'], focus: ['终端', '专注模式 / 放大分屏'],
  increase: ['终端', '放大字号'], decrease: ['终端', '缩小字号'], reset: ['终端', '还原字号'],
} as const;
export type Action = keyof typeof actions;
export type Bindings = Record<Action, string>;
const ids = Object.keys(actions) as Action[];
const defaults: Bindings = {
  commands: 'P', templates: 'off', create: 'off', close: 'off', previous: 'off', next: 'off', row: 'off', column: 'off', leave: 'off',
  find: 'F', clear: 'off', focus: 'M', increase: '+', decrease: '-', reset: '0',
};
const storage = 'openshell.shortcuts';
const letter = (key: string) => /^[A-Z]$/.test(key) && key !== 'C' && key !== 'V';

function load(): Bindings {
  try {
    const raw = localStorage.getItem(storage);
    if (!raw) {
      const legacy = localStorage.getItem('openshell.commandKey');
      return legacy === 'off' || legacy === 'K' || legacy === 'J' ? { ...defaults, commands: legacy } : defaults;
    }
    const saved = JSON.parse(raw);
    const keys = { ...defaults };
    for (const id of ids) {
      const key = saved?.[id];
      if (typeof key === 'string' && (letter(key) || key === 'off' || key === defaults[id])) keys[id] = key;
    }
    const active = ids.map(id => keys[id]).filter(key => key !== 'off');
    return active.length === new Set(active).size ? keys : defaults;
  } catch { return defaults; }
}

export function useShortcuts() {
  const [keys, setKeys] = useState(load);
  const [error, setError] = useState('');
  function bind(id?: Action, key?: string) {
    const next = id ? { ...keys, [id]: key ?? defaults[id] } : defaults;
    if (id && next[id] !== 'off') {
      const conflict = ids.find(other => other !== id && next[other] === next[id]);
      if (conflict) { setError(`与「${actions[conflict][1]}」冲突，请先解除该绑定。`); return; }
    }
    try { localStorage.setItem(storage, JSON.stringify(next)); }
    catch { setError('无法保存快捷键，原绑定保持不变。'); return; }
    setKeys(next);
    setError('');
    return true;
  }
  return { keys, bind, error, setError };
}

type KeyEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'keyCode'>;
function chord(event: KeyEvent, mac: boolean) {
  if (event.isComposing || event.keyCode === 229 || event.altKey || !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
  if (event.shiftKey && /^[a-z]$/i.test(event.key)) return event.key.toUpperCase();
  if (event.key === '+' || (!event.shiftKey && event.key === '=')) return '+';
  if (!event.shiftKey && ['-', '0'].includes(event.key)) return event.key;
}

export function matchKey(event: KeyEvent, mac: boolean, keys: Bindings) {
  if (mac && keys.find === 'F' && event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toUpperCase() === 'F' && !event.isComposing && event.keyCode !== 229) return 'find';
  const key = chord(event, mac);
  if (!key || (mac && key === 'F' && keys.find === 'F')) return;
  return ids.find(id => keys[id] === key);
}

export function shortcutName(id: Action, keys: Bindings, mac: boolean, aria = false) {
  const key = keys[id];
  if (key === 'off') return undefined;
  const shifted = letter(key) && !(mac && id === 'find' && key === 'F');
  if (aria) return `${mac ? 'Meta' : 'Control'}+${shifted ? 'Shift+' : ''}${key}`;
  return mac ? `⌘ ${shifted ? '⇧ ' : ''}${key}` : `Ctrl + ${shifted ? 'Shift + ' : ''}${key}`;
}

export function ShortcutEditor({ bindings, mac, fixed, resetView }: {
  bindings: ReturnType<typeof useShortcuts>; mac: boolean; fixed: string[][]; resetView: () => void;
}) {
  const { keys, error, setError, bind } = bindings;
  const [query, setQuery] = useState('');
  const [recording, record] = useState<Action>();
  const [confirm, setConfirm] = useState(false);
  const matches = (text: string) => text.toLowerCase().replaceAll(' ', '').includes(query.trim().toLowerCase().replaceAll(' ', ''));
  const visible = ids.filter(id => matches(`${actions[id].join(' ')} ${shortcutName(id, keys, mac) ?? '未绑定'}`));
  const reference = fixed.filter(pair => matches(pair.join(' ')));
  return <section className="shortcut-editor">
    <div className="form-fields"><input type="search" aria-label="搜索快捷键" placeholder="搜索操作或快捷键" value={query} onChange={event => setQuery(event.target.value)} /></div>
    <small>点击按键后按 {mac ? '⌘ + Shift' : 'Ctrl + Shift'} 和英文字母（保留 C、V）。Esc 取消。绑定后会优先于 Shell 处理，请避开常用终端组合。</small>
    {error && <p role="alert" className="field-error">{error}</p>}
    {confirm ? <div className="shortcut-row">恢复所有默认绑定并开启终端视图快捷键？
      <button className="tool-button" onClick={() => setConfirm(false)}>取消</button>
      <button className="tool-button" onClick={() => { if (bind()) resetView(); setConfirm(false); }}>确认恢复</button>
    </div> : <button className="tool-button" onClick={() => setConfirm(true)}>全部恢复默认</button>}
    {!visible.length && !reference.length && <small role="status">没有匹配的快捷键。</small>}
    {[...new Set(visible.map(id => actions[id][0]))].map(group => <section key={group}><h3>{group}</h3>
      <div className="settings-card">{visible.filter(id => actions[id][0] === group).map(id => {
        const label = actions[id][1];
        return <div className="shortcut-row" key={id}><span>{label}</span>
          <button className="tool-button" aria-label={`录制${label}`} aria-pressed={recording === id} onBlur={() => record(undefined)}
            onClick={event => { event.currentTarget.focus(); setError(''); record(recording === id ? undefined : id); }} onKeyDown={event => {
              if (recording !== id || event.key === 'Tab') return;
              event.preventDefault(); event.stopPropagation();
              if (event.key === 'Escape') { record(undefined); setError(''); return; }
              if (event.repeat || ['Control', 'Shift', 'Meta', 'Alt'].includes(event.key) || event.nativeEvent.isComposing) return;
              const key = chord(event.nativeEvent, mac);
              if (!key || !letter(key) || (mac && key === 'F' && id === 'find')) {
                setError('请使用指定修饰键与英文字母，避开复制、粘贴；原始组合可用「默认」恢复。');
              } else bind(id, key);
              record(undefined);
            }}><kbd>{recording === id ? '请按组合键…' : shortcutName(id, keys, mac) ?? '未绑定'}</kbd></button>
          <button className="tool-button" aria-label={`解除${label}`} disabled={keys[id] === 'off'} onClick={() => bind(id, 'off')}>解除</button>
          <button className="tool-button" aria-label={`恢复${label}默认`} disabled={keys[id] === defaults[id]} onClick={() => bind(id)}>默认</button>
        </div>;
      })}</div></section>)}
    {!!reference.length && <section><h3>固定快捷键</h3><dl className="settings-card">{reference.map(([label, value]) => <div key={label}><dt>{label}</dt><dd><kbd>{value}</kbd></dd></div>)}</dl></section>}
  </section>;
}
