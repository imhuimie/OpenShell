import { useLayoutEffect, useState, type ReactNode } from 'react';
import { WorkspaceDialog } from './command-palette';
import type { useHostPreferences } from './host-preferences';
import { Icon } from './icons';
import { keepaliveOptions, readKeepalive, saveKeepalive, type Keepalive, timeoutOptions, readSetupTimeout, saveSetupTimeout, type SetupTimeout } from './keepalive';
import './settings.css';

const storageKey = 'openshell.interface';
const themes = { mixed: '混合（默认）', system: '跟随系统', light: '浅色', dark: '深色' };
type Display = { theme: keyof typeof themes; compact: boolean; terminalKeys: boolean };
function loadDisplay(): Display {
  const { mode, density, terminalKeys } = document.documentElement.dataset;
  return { theme: mode === 'light' || mode === 'dark' || mode === 'system' ? mode : 'mixed', compact: density === 'compact', terminalKeys: terminalKeys !== 'off' };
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

function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section><h3>{title}</h3><div className="settings-card">{children}</div></section>;
}

const sections = [['外观', 'computer'], ['快捷键', 'key'], ['连接', 'server'], ['隐私', 'lock']] as const;
export function SettingsDialog({ display, preferences, mac, appearance, close }: {
  display: ReturnType<typeof useDisplay>; preferences: ReturnType<typeof useHostPreferences>;
  mac: boolean; appearance: () => void; close: () => void;
}) {
  const [section, setSection] = useState<typeof sections[number][0]>('外观');
  const { value, change } = display;
  const [keepalive, setKeepalive] = useState(readKeepalive);
  const [keepaliveError, setKeepaliveError] = useState(false);
  const [setupTimeout, setSetupTimeout] = useState(() => readSetupTimeout() ?? 'standard');
  const [timeoutError, setTimeoutError] = useState(false);
  const shortcuts = [
    ['打开应用设置', mac ? '⌘ ,' : 'Ctrl + ,'],
    ['命令面板', display.commandKey === 'off' ? '已关闭' : `${mac ? '⌘ ⇧ ' : 'Ctrl + Shift + '}${display.commandKey}`], ['查找当前终端', mac ? '⌘ F' : 'Ctrl + Shift + F'],
    ['放大 / 缩小当前终端字号', value.terminalKeys ? (mac ? '⌘ + / ⌘ −' : 'Ctrl + 加号 / 减号') : '已关闭'],
    ['还原设置中的字号', value.terminalKeys ? (mac ? '⌘ 0' : 'Ctrl + 0') : '已关闭'],
    ['专注模式 / 放大分屏', value.terminalKeys ? (mac ? '⌘ ⇧ M' : 'Ctrl + Shift + M') : '已关闭'],
    ['查找下一处 / 上一处', 'Enter / Shift + Enter'], ['聚焦终端的 SFTP 入口', 'Ctrl + Shift + F6'],
    ['聚焦标签后重命名', 'F2'], ['打开标签菜单', 'Shift + F10'], ['移动聚焦的标签', 'Ctrl + Shift + ← / →'],
    ['聚焦分隔条后调整 / 平分', '方向键 / Enter'], ['关闭当前面板', 'Esc'],
  ];
  return <WorkspaceDialog title="应用设置" close={close}>
    <section className="settings">
      <header><h2>应用设置</h2><button type="button" className="icon-button" aria-label="关闭应用设置" onClick={close}><Icon name="close" /></button></header>
      <nav aria-label="设置分类">{sections.map(([item, icon], index) =>
        <button type="button" key={item} aria-pressed={section === item} onClick={() => setSection(item)}
          onKeyDown={event => {
            const next = { ArrowUp: index - 1, ArrowLeft: index - 1, ArrowDown: index + 1, ArrowRight: index + 1, Home: 0, End: sections.length - 1 }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const target = (next + sections.length) % sections.length;
            const button = event.currentTarget.parentElement!.querySelectorAll('button').item(target);
            button.focus();
            button.click();
          }}><Icon name={icon} size={18} />{item}</button>)}
      </nav>
      <div className="settings-page" key={section} role="region" aria-label={section} tabIndex={0}>
        {section === '外观' && <>
          <SettingsGroup title="应用主题">
            <div className="theme-options">{(Object.keys(themes) as Display['theme'][]).map((theme) =>
              <button key={theme} type="button" aria-pressed={theme === value.theme} onClick={() => change({ ...value, theme })}>
                <span className="theme-sample" data-sample={theme} aria-hidden="true" />{themes[theme]}
              </button>)}
            </div>
          </SettingsGroup>
          <SettingsGroup title="布局与终端">
            <label className="setting-line"><span>紧凑布局<small>减少主机卡片、导航和文件列表的间距</small></span>
              <input aria-label="紧凑布局" type="checkbox" role="switch" checked={value.compact} onChange={(e) => change({ ...value, compact: e.target.checked })} />
            </label>
            <button type="button" className="setting-line" onClick={appearance}><span>终端外观<small>独立设置字体、字号、行距和配色</small></span><Icon name="chevronRight" /></button>
          </SettingsGroup>
          {display.unsaved && <div className="field-error" role="alert">无法保存外观偏好，本次更改仅在当前窗口有效。</div>}
        </>}
        {section === '快捷键' && <>
          <SettingsGroup title="快捷键设置">
            <label className="setting-line">命令面板快捷键<select value={display.commandKey} onChange={(event) => display.bindCommand(event.target.value)}>
              {['P', 'K', 'J'].map(key => <option key={key} value={key}>{mac ? '⌘⇧' : 'Ctrl+Shift+'}{key}{key === 'P' ? '（默认）' : ''}</option>)}
              <option value="off">关闭</option>
            </select></label>
            <label className="setting-line"><span>终端视图快捷键<small>聚焦终端时可调整字号、切换专注或放大分屏，不更改默认外观。</small></span>
              <input type="checkbox" role="switch" aria-label="终端视图快捷键" checked={value.terminalKeys} onChange={event => change({ ...value, terminalKeys: event.target.checked })} />
            </label>
            {(display.shortcutError || display.unsaved) && <div className="field-error" role="alert">有偏好未能保存，仅当前窗口有效。</div>}
          </SettingsGroup>
          <SettingsGroup title="快捷键一览">
            <dl>{shortcuts.map(([label, keys]) => <div key={label}><dt>{label}</dt><dd><kbd>{keys}</kbd></dd></div>)}</dl>
          </SettingsGroup>
        </>}
        {section === '连接' && <SettingsGroup title="SSH 连接">
          <label className="setting-line">SSH 连接超时<select value={setupTimeout} onChange={event => {
            const next = event.target.value as SetupTimeout;
            try { saveSetupTimeout(next); setSetupTimeout(next); setTimeoutError(false); }
            catch { setTimeoutError(true); }
          }}>
            {Object.entries(timeoutOptions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <small>从解析地址到启动 Shell 的总时限，不含等待确认指纹的时间。不会断开已就绪的终端。</small>
          {timeoutError && <div role="alert" className="field-error">无法保存设置，连接超时未更改。</div>}
          <label className="setting-line">SSH 保活间隔<select value={keepalive} onChange={event => {
            const next = event.target.value as Keepalive;
            try { saveKeepalive(next); setKeepalive(next); setKeepaliveError(false); }
            catch { setKeepaliveError(true); }
          }}>
            {Object.entries(keepaliveOptions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <small>适用于临时连接和继承全局设置的主机，下次连接生效。可在主机高级设置中覆盖。保活不会自动重连，独立 SFTP 仍使用 30 秒。</small>
          {keepaliveError && <div role="alert" className="field-error">无法保存设置，保活间隔未更改。</div>}
        </SettingsGroup>}
        {section === '隐私' && <>
          <SettingsGroup title="最近连接">
            <label className="setting-line"><span>记录最近连接<small>只记录成功连接的已保存主机，最多 20 台。关闭后保留已有记录。</small></span>
              <input type="checkbox" role="switch" aria-label="记录最近连接" checked={preferences.rememberRecent} onChange={(e) => preferences.setRememberRecent(e.target.checked)} />
            </label>
            <div className="setting-line"><span>最近连接 · {preferences.recent.length} 台<small>清空不影响主机、收藏、凭据或会话日志。</small></span>
              <button type="button" className="button secondary small" disabled={!preferences.recent.length} onClick={preferences.clearRecent}>清空最近记录</button>
            </div>
            {preferences.unsaved && <div className="field-error" role="alert">未能写入本机存储。更改只在当前窗口生效，重启可能恢复原有记录和偏好。</div>}
          </SettingsGroup>
          <SettingsGroup title="会话日志">
            <small>默认不保存终端输出。仅在连接时主动勾选才记录本次输出；回显可能包含敏感信息。可在工作区的「会话日志」中查看和删除。</small>
          </SettingsGroup>
        </>}
      </div>
    </section>
  </WorkspaceDialog>;
}
