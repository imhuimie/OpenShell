import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { WorkspaceDialog } from './command-palette';
import { Icon } from './icons';

const fonts = {
  '自动等宽': '"SFMono-Regular", Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace',
  'JetBrains Mono': '"JetBrains Mono", monospace',
  'Cascadia Mono': '"Cascadia Mono", monospace',
  'Consolas': 'Consolas, monospace',
  'Menlo': 'Menlo, monospace',
};
const colors = {
  '经典绿': { background: '#151827', foreground: '#27db82', selectionBackground: '#254e52' },
  '深海蓝': { background: '#091e31', foreground: '#bee6ff', selectionBackground: '#255174' },
  '暖琥珀': { background: '#211c18', foreground: '#ffd38c', selectionBackground: '#62462a' },
};
export type Appearance = { font: keyof typeof fonts; palette: keyof typeof colors; size: number; spacing: number };
const minFontSize = 10;
const maxFontSize = 24;
const defaults: Appearance = { font: '自动等宽', palette: '经典绿', size: 14, spacing: 1.15 };
const storageKey = 'openshell.terminal.appearance';
const lineHeights = [1, 1.15, 1.3, 1.5];

export function loadAppearance(): Appearance {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (value && typeof value.font === 'string' && Object.hasOwn(fonts, value.font) &&
      typeof value.palette === 'string' && Object.hasOwn(colors, value.palette) &&
      Number.isInteger(value.size) && value.size >= minFontSize && value.size <= maxFontSize && lineHeights.includes(value.spacing)) {
      return { font: value.font, palette: value.palette, size: value.size, spacing: value.spacing };
    }
  } catch { return defaults; }
  return defaults;
}

export function useTerminalView(base: Appearance, mac: boolean) {
  const [fontSize, setFontSize] = useState<number>();
  const [showSize, setShowSize] = useState(false);
  const appearance = useMemo(() => fontSize === undefined ? base : { ...base, size: fontSize }, [base, fontSize]);
  useEffect(() => { setFontSize(undefined); }, [base]);
  useEffect(() => {
    if (!showSize) return;
    const timer = window.setTimeout(() => setShowSize(false), 1100);
    return () => window.clearTimeout(timer);
  }, [showSize, appearance.size]);
  function shortcut(event: KeyboardEvent, focus?: () => void) {
    if (event.nativeEvent.isComposing || event.altKey || !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
    const focusKey = event.shiftKey && event.key.toLowerCase() === 'm';
    const increase = event.key === '+' || (!event.shiftKey && event.key === '=');
    const decrease = !event.shiftKey && event.key === '-';
    const reset = !event.shiftKey && event.key === '0';
    if (!(focusKey || increase || decrease || reset)) return;
    event.preventDefault();
    event.stopPropagation();
    if (focusKey) {
      if (!event.repeat) focus?.();
    } else {
      setFontSize(size => reset ? undefined : Math.min(maxFontSize, Math.max(minFontSize, (size ?? base.size) + (increase ? 1 : -1))));
      setShowSize(true);
    }
  }
  return { appearance, showSize, shortcut };
}

export function terminalOptions(value: Appearance) {
  const palette = colors[value.palette];
  return {
    fontFamily: fonts[value.font], fontSize: value.size, lineHeight: value.spacing,
    theme: {
      ...palette, cursor: palette.foreground,
      black: '#25293a', brightBlack: '#8d9da7', red: '#f15f91', brightRed: '#ff93ac',
      green: '#27db82', brightGreen: '#72f0b1', yellow: '#dfc37d', brightYellow: '#f7de9f',
      blue: '#87aef8', brightBlue: '#afc9ff', magenta: '#d4a0ec', brightMagenta: '#e7c6f8',
      cyan: '#77d8dc', brightCyan: '#a0f1f2', white: '#dbe6ed', brightWhite: '#ffffff',
    },
  };
}

export function AppearanceDialog({ value, apply, close }: { value: Appearance; apply: (value: Appearance) => void; close: () => void }) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState(false);
  const { theme, fontFamily, fontSize, lineHeight } = terminalOptions(draft);
  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify(draft)); }
    catch { setError(true); return; }
    apply(draft);
    close();
  }
  return <WorkspaceDialog title="终端外观" close={close}>
    <div className="appearance-fields">
      <h2>终端外观</h2>
      <button type="button" className="icon-button" aria-label="关闭设置" onClick={close}><Icon name="close" /></button>
      <pre aria-label="外观预览" style={{ background: theme.background, color: theme.foreground, fontFamily, fontSize, lineHeight }}><span style={{ color: theme.blue }}>user@openshell</span> ~ $ pwd{'\n'}/home/user/项目</pre>
      <label>字体<select value={draft.font} onChange={(e) => setDraft({ ...draft, font: e.target.value as Appearance['font'] })}>
        {Object.keys(fonts).map((name) => <option key={name}>{name}</option>)}
      </select></label>
      <label>字号 · {draft.size} px<input type="range" min={minFontSize} max={maxFontSize} value={draft.size} onChange={(e) => setDraft({ ...draft, size: e.target.valueAsNumber })} /></label>
      <label>配色<select value={draft.palette} onChange={(e) => setDraft({ ...draft, palette: e.target.value as Appearance['palette'] })}>
        {Object.keys(colors).map((name) => <option key={name}>{name}</option>)}
      </select></label>
      <label>行距<select value={draft.spacing} onChange={(e) => setDraft({ ...draft, spacing: Number(e.target.value) })}>
        {lineHeights.map((height) => <option key={height} value={height}>{height} 倍</option>)}
      </select></label>
      <small>应用到所有终端并保存在本机。未安装的字体将使用系统等宽字体。</small>
      {error && <span role="alert">本机无法保存设置，未更改终端外观。请检查存储权限或空间。</span>}
    </div>
    <footer>
      <button className="button" type="button" onClick={() => setDraft(defaults)}>恢复默认</button>
      <button className="button" type="button" onClick={close}>取消</button>
      <button className="button primary" type="button" onClick={save}>应用</button>
    </footer>
  </WorkspaceDialog>;
}
