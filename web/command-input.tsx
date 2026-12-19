import { useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { Icon } from './icons';
import type { Snippet } from './vault-tools';
import './command-input.css';

export type CommandInputHandle = { insert: (command: string) => void; toggle: () => void };
const builtins = ['ls -la', 'pwd', 'cd ..', 'df -h', 'du -sh', 'free -h', 'uptime', 'uname -a', 'ps aux', 'ip addr', 'ss -lntp', 'systemctl status', 'journalctl -f', 'tail -f', 'docker ps', 'docker ps -a', 'docker logs -f', 'docker compose ps', 'git status', 'git log --oneline'];
const singleLine = (text: string) => !/[\p{Cc}\u2028\u2029]/u.test(text);

function suggestions(text: string, history: string[], snippets: Snippet[]) {
  const words = text.toLowerCase().trim().split(/\s+/);
  const choices = new Map<string, string>();
  for (const command of history) choices.set(command, '本次会话');
  for (const { command, name, group } of snippets) {
    if (singleLine(command) && !choices.has(command)) choices.set(command, group ? `${group} · ${name}` : name);
  }
  for (const command of builtins) if (!choices.has(command)) choices.set(command, '常用');
  return [...choices].flatMap(([command, source]) => {
    const value = command.toLowerCase();
    const match = `${value} ${source.toLowerCase()}`;
    if (text === command || !words.every(word => match.includes(word))) return [];
    return [{ command, source, rank: value.startsWith(text.toLowerCase()) ? 0 : value.includes(words[0]!) ? 1 : 2 }];
  }).sort((a, b) => a.rank - b.rank).slice(0, 5);
}

export function CommandInput({ ref, snippets, send, focusTerminal }: {
  ref: Ref<CommandInputHandle>; snippets: Snippet[]; send: (text: string, submit: boolean) => boolean; focusTerminal: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [remember, setRemember] = useState(false);
  const [show, setShow] = useState(false);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const items = show && singleLine(text) ? suggestions(text, history, snippets) : [];
  const selected = items[index];
  useLayoutEffect(() => {
    if (selected) document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: 'nearest' });
  }, [id, index, selected?.command]);

  function edit(value: string, suggest: boolean) {
    setText(value);
    setError('');
    setIndex(0);
    setShow(suggest && !!value.trim());
  }
  function close() {
    setShow(false);
    setOpen(false);
    focusTerminal();
  }
  function accept(value: string) {
    edit(value, false);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.setSelectionRange(value.length, value.length));
  }
  useImperativeHandle(ref, () => ({
    toggle() {
      if (open) close();
      else setOpen(true);
    },
    insert(command) {
      const value = command.replace(/[\r\n]+$/, '');
      if (singleLine(value)) {
        if (send(value, false)) focusTerminal();
        return;
      }
      setOpen(true);
      if (!text) accept(value);
      else {
        setError('请先清空当前草稿，再填入多行片段。');
        input.current?.focus();
      }
    },
  }));
  if (!open) return null;
  const invalid = !singleLine(text);
  function submit(execute: boolean) {
    if (!text.trim() || invalid) return;
    if (!send(text, execute)) { setError('未能填入，请检查连接或输入长度。'); return; }
    if (remember && execute && text.length <= 512 && !text.startsWith(' ')) {
      setHistory(last => [text, ...last.filter(item => item !== text)].slice(0, 30));
    }
    edit('', false);
    if (execute) input.current?.focus();
    else focusTerminal();
  }
  return <section className="command-input" aria-label="本地命令栏">
    {items.length > 0 && <div id={id} role="listbox" aria-label="命令建议" className="command-options">
      {items.map(({ command, source }, i) => <div role="option" key={command} id={`${id}-${i}`} aria-selected={index === i}
        title={`${source}：${command}`} onMouseDown={event => event.preventDefault()} onClick={() => accept(command)}>
        <code>{command}</code><small>{source}</small>
      </div>)}
    </div>}
    <div className="command-line">
      <textarea ref={input} autoFocus aria-label="命令输入" aria-autocomplete="list" aria-controls={items.length ? id : undefined}
        aria-activedescendant={selected ? `${id}-${index}` : undefined} rows={invalid ? 3 : 1} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="none"
        placeholder="输入命令 · Tab 补全" value={text} onBlur={() => setShow(false)}
        onChange={e => edit(e.target.value, !(e.nativeEvent as InputEvent).isComposing)}
        onCompositionEnd={e => edit(e.currentTarget.value, true)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            if (items.length) setShow(false); else close();
          } else if (!invalid && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault();
            if (!items.length) { setShow(true); setIndex(0); }
            else setIndex((index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length);
          } else if (event.key === 'Tab' && selected) {
            event.preventDefault();
            accept(selected.command);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (!event.repeat) submit(true);
          }
        }} />
      <button className="terminal-button" type="button" disabled={invalid || !text.trim()} onClick={() => submit(false)}>填入</button>
      <button className="terminal-button" type="button" disabled={invalid || !text.trim()} onClick={() => submit(true)}>发送</button>
      <button className="terminal-button" type="button" aria-label="隐藏命令栏" onClick={close}><Icon name="close" size={13} /></button>
    </div>
    <div className="command-help">
      <span role="status">{error || (invalid ? '多行或控制字符仅供预览，请编辑为单行后发送。' : '↑↓ 选择 · Tab 补全 · Enter 发送原文')}</span>
      <label title="仅记住从命令栏发送的单行命令，关闭此选项即清空。请勿输入秘密。"><input type="checkbox" checked={remember} onChange={e => {
        setRemember(e.target.checked);
        if (!e.target.checked) setHistory([]);
      }} />本会话记忆</label>
    </div>
  </section>;
}
