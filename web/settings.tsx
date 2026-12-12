import { useLayoutEffect, useState } from 'react';
import { WorkspaceDialog } from './command-palette';
import type { useHostPreferences } from './host-preferences';
import { Icon } from './icons';
import { keepaliveOptions, readKeepalive, saveKeepalive, type Keepalive } from './keepalive';
import './settings.css';

const storageKey = 'openshell.interface';
const themes = { mixed: '混合（默认）', system: '跟随系统', light: '浅色', dark: '深色' };
type Display = { theme: keyof typeof themes; compact: boolean };
function loadDisplay(): Display {
  const { mode, density } = document.documentElement.dataset;
  return { theme: mode === 'light' || mode === 'dark' || mode === 'system' ? mode : 'mixed', compact: density === 'compact' };
}

export function useDisplay(terminal: boolean) {
  const [value, setValue] = useState(loadDisplay);
  const [unsaved, setUnsaved] = useState(false);
  useLayoutEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const root = document.documentElement;
    const render = () => {
      root.dataset.mode = value.theme;
      const dark = value.theme === 'mixed' ? terminal : value.theme === 'system' ? media.matches : value.theme === 'dark';
      root.dataset.theme = dark ? 'dark' : 'light';
      root.dataset.density = value.compact ? 'compact' : 'standard';
    };
    render();
    if (value.theme !== 'system') return;
    media.addEventListener('change', render);
    return () => media.removeEventListener('change', render);
  }, [value, terminal]);
  function change(next: Display) {
    setValue(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setUnsaved(false);
    } catch { setUnsaved(true); }
  }
  const [commandKey, setCommandKey] = useState(() => {
    try {
      const key = localStorage.getItem('openshell.commandKey');
      if (key === 'K' || key === 'J' || key === 'off') return key;
    } catch { return 'P'; }
    return 'P';
  });
  const [shortcutError, setShortcutError] = useState(false);
  function bindCommand(key: string) {
    setCommandKey(key);
    try { localStorage.setItem('openshell.commandKey', key); setShortcutError(false); }
    catch { setShortcutError(true); }
  }
  return { value, unsaved, change, commandKey, bindCommand, shortcutError };
}

const sections = ['外观', '快捷键', '连接', '隐私'] as const;
export function SettingsDialog({ display, preferences, mac, appearance, close }: {
  display: ReturnType<typeof useDisplay>; preferences: ReturnType<typeof useHostPreferences>;
  mac: boolean; appearance: () => void; close: () => void;
}) {
  const [section, setSection] = useState<typeof sections[number]>('外观');
  const { value, change } = display;
  const [keepalive, setKeepalive] = useState(readKeepalive);
  const [keepaliveError, setKeepaliveError] = useState(false);
  const shortcuts = [
    ['命令面板', display.commandKey === 'off' ? '已关闭' : `${mac ? '⌘ ⇧ ' : 'Ctrl + Shift + '}${display.commandKey}`], ['查找当前终端', mac ? '⌘ F' : 'Ctrl + Shift + F'],
    ['查找下一处 / 上一处', 'Enter / Shift + Enter'], ['聚焦终端的 SFTP 入口', 'Ctrl + Shift + F6'],
    ['聚焦标签后重命名', 'F2'], ['打开标签菜单', 'Shift + F10'], ['移动聚焦的标签', 'Ctrl + Shift + ← / →'],
    ['聚焦分隔条后调整 / 平分', '方向键 / Enter'], ['关闭当前面板', 'Esc'],
  ];
  return <WorkspaceDialog title="应用设置" close={close}>
    <section className="settings">
      <header><h2>应用设置</h2><button type="button" className="icon-button" aria-label="关闭应用设置" onClick={close}><Icon name="close" /></button></header>
      <nav aria-label="设置分类">{sections.map((item) => <button type="button" key={item} aria-pressed={section === item} onClick={() => setSection(item)}>{item}</button>)}</nav>
      <div className="settings-page" key={section}>
        {section === '外观' && <>
          <h3>应用主题</h3>
          <div className="theme-options">{(Object.keys(themes) as Display['theme'][]).map((theme) =>
            <button key={theme} type="button" aria-pressed={theme === value.theme} onClick={() => change({ ...value, theme })}>
              <span className="theme-sample" data-sample={theme} aria-hidden="true" />{themes[theme]}
            </button>)}
          </div>
          <label className="setting-line"><span>紧凑布局<small>减少主机卡片、导航和文件列表的间距</small></span>
            <input aria-label="紧凑布局" type="checkbox" role="switch" checked={value.compact} onChange={(e) => change({ ...value, compact: e.target.checked })} />
          </label>
          <button type="button" className="setting-line" onClick={appearance}><span>终端外观<small>独立设置字体、字号、行距和配色</small></span><Icon name="chevronRight" /></button>
          {display.unsaved && <div className="field-error" role="alert">无法保存外观偏好，本次更改仅在当前窗口有效。</div>}
        </>}
        {section === '快捷键' && <>
          <label className="setting-line">命令面板快捷键<select value={display.commandKey} onChange={(event) => display.bindCommand(event.target.value)}>
            {['P', 'K', 'J'].map(key => <option key={key} value={key}>{mac ? '⌘⇧' : 'Ctrl+Shift+'}{key}{key === 'P' ? '（默认）' : ''}</option>)}
            <option value="off">关闭</option>
          </select></label>
          {display.shortcutError && <div className="field-error" role="alert">无法保存快捷键，仅当前窗口有效。</div>}
          <dl>{shortcuts.map(([label, keys]) => <div key={label}><dt>{label}</dt><dd><kbd>{keys}</kbd></dd></div>)}</dl>
        </>}
        {section === '连接' && <>
          <label className="setting-line">SSH 保活间隔<select value={keepalive} onChange={event => {
            const next = event.target.value as Keepalive;
            try { saveKeepalive(next); setKeepalive(next); setKeepaliveError(false); }
            catch { setKeepaliveError(true); }
          }}>
            {Object.entries(keepaliveOptions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <small>仅影响之后连接的 SSH 终端。空闲时定期发送保活请求，不会自动重连。独立 SFTP 仍使用 30 秒。</small>
          {keepaliveError && <p role="alert" className="field-error">无法保存设置，保活间隔未更改。</p>}
        </>}
        {section === '隐私' && <>
          <label className="setting-line"><span>记录最近连接<small>只记录成功连接的已保存主机，最多 20 台。关闭后保留已有记录。</small></span>
            <input type="checkbox" role="switch" aria-label="记录最近连接" checked={preferences.rememberRecent} onChange={(e) => preferences.setRememberRecent(e.target.checked)} />
          </label>
          <div className="setting-line"><span>最近连接 · {preferences.recent.length} 台<small>清空不影响主机、收藏、凭据或会话日志。</small></span>
            <button type="button" className="button secondary small" disabled={!preferences.recent.length} onClick={preferences.clearRecent}>清空最近记录</button>
          </div>
          {preferences.unsaved && <div className="field-error" role="alert">未能写入本机存储。更改只在当前窗口生效，重启可能恢复原有记录和偏好。</div>}
          <h3>会话日志</h3><small>默认不保存终端输出。仅在连接时主动勾选才记录本次输出；回显可能包含敏感信息。可在工作区的「会话日志」中查看和删除。</small>
        </>}
      </div>
    </section>
  </WorkspaceDialog>;
}
