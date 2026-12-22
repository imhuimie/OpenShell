import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from './icons';
import './app-menu.css';

export function AppMenu({ mac, commandKey, blocked, navigate, newHost, connect, local, panel, collapsed, toggleNav }: {
  mac: boolean; commandKey: string; blocked: boolean;
  navigate: (target: 'hosts' | 'sftp') => void;
  newHost?: () => void; connect?: () => void; local?: () => void;
  panel: (target: 'commands' | 'appearance' | 'settings') => void;
  collapsed: boolean; toggleNav?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<'first' | 'last' | null>(null);

  function items() {
    return Array.from(root.current!.querySelectorAll<HTMLButtonElement>('[role=menuitem]:enabled'));
  }

  useLayoutEffect(() => {
    if (open) items().at(open === 'first' ? 0 : -1)?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function outside(event: Event) {
      if (!event.composedPath().includes(root.current!)) setOpen(null);
    }
    function dismiss() { setOpen(null); }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [open]);

  function close() {
    setOpen(null);
    trigger.current?.focus();
  }

  function choose(action?: () => void) {
    return () => {
      close();
      action?.();
    };
  }

  function keyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Tab') { close(); return; }
    const buttons = items();
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    switch (event.key) {
      case 'ArrowDown': buttons[(index + 1) % buttons.length]?.focus(); break;
      case 'ArrowUp': buttons.at(index - 1)?.focus(); break;
      case 'Home': buttons[0]?.focus(); break;
      case 'End': buttons.at(-1)?.focus(); break;
      case 'Escape': close(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return <div ref={root} className="app-menu">
    <button ref={trigger} className="chrome-button" type="button" aria-label="应用菜单" title="应用菜单"
      aria-haspopup="menu" aria-expanded={!!open} aria-controls={open ? 'app-menu' : undefined} disabled={blocked}
      onClick={() => open ? close() : setOpen('first')} onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setOpen(event.key === 'ArrowDown' ? 'first' : 'last');
        } else if (open && event.key === 'Escape') close();
      }}><Icon name="menu" size={18} /></button>
    {open && <div id="app-menu" role="menu" aria-label="应用菜单" className="menu-popover" onKeyDown={keyDown}>
      <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => navigate('hosts'))}><Icon name="server" />主机库</button>
      <button type="button" role="menuitem" tabIndex={-1} onClick={choose(() => navigate('sftp'))}><Icon name="folder" />SFTP</button>
      <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" aria-keyshortcuts={mac ? 'Meta+,' : 'Control+,'} onClick={choose(() => panel('settings'))}>
        <Icon name="settings" />应用设置<kbd aria-hidden="true">{mac ? '⌘,' : 'Ctrl+,'}</kbd>
      </button>
      <div role="separator" />
      <button type="button" role="menuitem" tabIndex={-1} disabled={!newHost} onClick={choose(newHost)}><Icon name="plus" />新建主机</button>
      <button type="button" role="menuitem" tabIndex={-1} disabled={!local} aria-haspopup="dialog" onClick={choose(local)}><Icon name="computer" />新建本地终端</button>
      <button type="button" role="menuitem" tabIndex={-1} disabled={!connect} onClick={choose(connect)}><Icon name="terminal" />新建临时连接</button>
      <div role="separator" />
      <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" onClick={choose(() => panel('commands'))}><Icon name="search" />命令面板
        {commandKey !== 'off' && <kbd aria-hidden="true">{mac ? '⌘⇧' : 'Ctrl+Shift+'}{commandKey}</kbd>}
      </button>
      <button type="button" role="menuitem" tabIndex={-1} disabled={!toggleNav} onClick={choose(toggleNav)}><Icon name="panel" />{collapsed ? '展开' : '折叠'}工作区导航</button>
      <button type="button" role="menuitem" tabIndex={-1} aria-haspopup="dialog" onClick={choose(() => panel('appearance'))}><Icon name="computer" />终端外观</button>
    </div>}
  </div>;
}
