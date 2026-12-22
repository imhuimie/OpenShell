import { Channel, invoke } from '@tauri-apps/api/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { InputBuffer, setupClipboard } from './session';
import { terminalOptions, useTerminalView, type Appearance } from './terminal-appearance';
import { matchKey, shortcutName, type Bindings } from './shortcuts';
import { Icon } from './icons';

type LocalEvent = { type: 'output'; bytes: number[]; sequence: number } | { type: 'closed'; code: number | null } | { type: 'error' };
type LocalProps = {
  id: string; title: string; shell: string; mac: boolean; active: boolean; appearance: Appearance; terminalKeys: boolean; keys: Bindings;
  panes: Map<string, { close: () => Promise<boolean> }>;
  update: (id: string, state: 'ready' | 'closed' | 'error' | 'closeFailed') => void;
  tabNumber: number; position?: string; zoomed: boolean; toggleZoom: () => void; activate: () => void; exitSplit: () => void;
};

export default function LocalPane({ id, title, shell, mac, active, appearance: base, terminalKeys, keys, panes, update, tabNumber, position, zoomed, toggleZoom, activate, exitSplit }: LocalProps) {
  const mount = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const [searching, setSearching] = useState(false);
  const [message, setMessage] = useState('正在启动…');
  const [overflow, setOverflow] = useState(false);
  const { appearance, showSize, shortcut } = useTerminalView(base, mac, keys);
  const options = useRef(appearance);
  const [minimal, setMinimal] = useState(false);
  const fit = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const element = mount.current!;
    const term = new Terminal({ ...terminalOptions(options.current), scrollback: 3000, disableStdin: true });
    terminal.current = term;
    const sizing = new FitAddon();
    const finder = new SearchAddon();
    term.loadAddon(sizing);
    term.loadAddon(finder);
    search.current = finder;
    term.parser.registerOscHandler(8, () => true);
    term.open(element);
    setupClipboard(term, mac);
    term.textarea?.setAttribute('aria-label', '本地终端输入');
    let disposed = false, ended = false, closing = false, ready = false;
    function finish(state: 'closed' | 'error' | 'closeFailed', text: string) {
      if (disposed || ended) return;
      ended = state !== 'closeFailed';
      ready = false;
      term.options.disableStdin = true;
      setMessage(text);
      update(id, state);
    }
    function failure() {
      if (disposed || closing || ended) return;
      void close().then(ok => { if (ok) finish('error', '本地终端通信失败，已停止。'); });
    }
    const onEvent = new Channel<LocalEvent>(event => {
      if (disposed || ended || (closing && event.type !== 'output')) return;
      if (closing && event.type === 'output') {
        void invoke('local_ack', { id, sequence: event.sequence }).catch(failure);
        return;
      }
      if (event.type === 'closed') finish('closed', event.code == null ? '进程已结束' : `退出码 ${event.code}`);
      else if (event.type === 'error') failure();
      else term.write(Uint8Array.from(event.bytes), () => {
        if (!disposed && !closing && !ended) void invoke('local_ack', { id, sequence: event.sequence }).catch(failure);
      });
    });
    sizing.fit();
    let size = { cols: term.cols, rows: term.rows };
    let resizing = false;
    async function measure() {
      if (disposed || !element.clientWidth || !element.clientHeight) return;
      sizing.fit();
      if (resizing) return;
      resizing = true;
      try {
        while (ready && !disposed && !closing && (size.cols !== term.cols || size.rows !== term.rows)) {
          size = { cols: term.cols, rows: term.rows };
          await invoke('local_resize', { id, size });
        }
      } catch { failure(); } finally { resizing = false; }
    }
    fit.current = measure;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const registration = invoke('local_start', { id, shell, size, onEvent });
    registration.then(() => {
      if (disposed || ended || closing) return;
      ready = true;
      term.options.disableStdin = false;
      update(id, 'ready');
      setMessage('');
      void measure();
    }, reason => finish('error', typeof reason === 'string' ? reason : '无法启动本地终端。'));
    const buffer = new InputBuffer();
    async function queue(bytes: Uint8Array) {
      if (!ready || closing || disposed || !bytes.length) return;
      if (bytes.length > buffer.available) { setOverflow(true); return; }
      buffer.append(bytes);
      if (buffer.inFlight) return;
      try {
        while (ready && !closing && !disposed) {
          const chunk = buffer.take();
          if (!chunk.length) break;
          await invoke('local_input', { id, bytes: chunk });
        }
      } catch { failure(); }
    }
    const encoder = new TextEncoder();
    term.onData(text => { void queue(encoder.encode(text)); });
    term.onBinary(text => { void queue(Uint8Array.from(text, ch => ch.charCodeAt(0))); });
    async function close() {
      if (ended) return true;
      if (closing) return false;
      closing = true;
      try { await registration; } catch { return true; }
      try { await invoke('local_close', { id }); return true; }
      catch {
        closing = false;
        finish('closeFailed', '关闭失败，请重试关闭标签。');
        return false;
      }
    }
    panes.set(id, { close });
    return () => {
      disposed = true;
      panes.delete(id);
      observer.disconnect();
      term.dispose();
      terminal.current = null;
      if (!closing && !ended) void close();
    };
  }, [id, shell, mac, panes, update]);
  useEffect(() => {
    options.current = appearance;
    if (terminal.current) terminal.current.options = terminalOptions(appearance);
    fit.current();
  }, [appearance]);
  useEffect(() => { if (active && !searching && !message) terminal.current?.focus(); }, [active, searching, message]);
  function stopSearch() {
    search.current?.clearDecorations();
    terminal.current?.clearSelection();
    setSearching(false);
  }
  return <section className="session-pane local-pane" role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} hidden={!active && !position}
    data-position={position} onFocusCapture={() => { if (position && !active) activate(); }} onPointerDownCapture={() => { if (position && !active) activate(); }}>
    {position && <div className="split-heading" data-active={active}>
      <small>标签 {tabNumber}</small><strong>{title}</strong>
      <button type="button" aria-label={zoomed ? '还原分屏' : '放大当前终端'} onClick={() => { toggleZoom(); terminal.current?.focus(); }}><Icon name="maximize" size={13} /></button>
      <button type="button" onClick={exitSplit}>退出分屏</button>
    </div>}
    <section className="terminal-panel" aria-label="本地终端" onKeyDownCapture={event => {
      if (event.nativeEvent.isComposing || !active || !mount.current?.contains(event.target as Node)) return;
      if (terminalKeys) shortcut(event, position ? toggleZoom : () => setMinimal(value => !value));
      const action = matchKey(event.nativeEvent, mac, keys);
      if (action === 'find' || action === 'clear') {
        event.preventDefault(); event.stopPropagation();
        if (action === 'find') setSearching(true);
        else if (!event.repeat) terminal.current?.clear();
      }
    }}>
      <div className="terminal-toolbar" data-minimal={minimal && !position && !message && !searching}>
        {searching ? <div className="terminal-search"><label><Icon name="search" /><input autoFocus aria-label="查找本地输出" onChange={e => search.current?.findNext(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') stopSearch();
          if (e.key === 'Enter') e.shiftKey ? search.current?.findPrevious(e.currentTarget.value) : search.current?.findNext(e.currentTarget.value);
        }} /></label><button className="terminal-button" aria-label="关闭查找" onClick={stopSearch}><Icon name="close" /></button></div> : <>
          <span className="status" role="status">本机 · {message || '运行中'}</span>
          <div className="terminal-actions">
            {!position && <button className="terminal-button focus-mode" aria-pressed={minimal} aria-label="专注模式" onClick={() => { setMinimal(!minimal); terminal.current?.focus(); }}><Icon name={minimal ? 'restore' : 'focus'} /></button>}
            {(!minimal || position) && <button className="terminal-button" aria-label="查找本地输出" aria-keyshortcuts={shortcutName('find', keys, mac, true)} onClick={() => setSearching(true)}><Icon name="search" /></button>}
            {(!minimal || position) && <button className="terminal-button" onClick={() => { terminal.current?.clear(); terminal.current?.focus(); }}>清屏</button>}
          </div>
        </>}
      </div>
      {overflow && <div className="terminal-log-warning" role="alert">输入过长或队列已满，本次未发送。<button className="terminal-button" onClick={() => setOverflow(false)}>知道了</button></div>}
      <div className="terminal-body" style={{ backgroundColor: terminalOptions(appearance).theme.background }}>
        <div className="terminal-mount" ref={mount} />
        {showSize && <span className="terminal-size" role="status">字号 {appearance.size} px</span>}
      </div>
    </section>
  </section>;
}
