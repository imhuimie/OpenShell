import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { addressLabel, quickAddress, type HostProfile, type LibraryView } from './hosts';
import type { Address } from './session';
import { flushSync } from 'react-dom';
import { Icon } from './icons';
import './workspace-dialog.css';

export function WorkspaceDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="workspace-dialog" aria-label={title} onCancel={(event) => {
    event.preventDefault();
    close();
  }} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div>{children}</div>
  </dialog>;
}

type Command = { icon: ComponentProps<typeof Icon>['name']; label: string; detail: string; keywords?: string; run: () => void };

export function CommandPalette({ hosts, tabs, navigate, select, connect, appearance, settings, templates, close, newHost, snippets, preview, layouts, local }: {
  local?: () => void;
  templates: (name?: string) => void;
  layouts: { name: string; slots: unknown[]; switchTo?: () => void }[];
  snippets: { id: string; name: string; group: string }[];
  preview: (id: string) => void;
  newHost?: () => void;
  settings: () => void;
  hosts: HostProfile[]; tabs: { id: string; title: string; state: string }[];
  navigate: (view: LibraryView | 'sftp') => void; select: (id: string) => void;
  connect?: (host?: HostProfile, initial?: Partial<Address>) => void; appearance: () => void; close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const commands: Command[] = [
    { icon: 'vault', label: '主机库', detail: '工作区', run: () => navigate('hosts') },
    { icon: 'grid', label: '工作区模板', detail: '分屏', keywords: '保存 恢复 布局', run: templates },
    { icon: 'folder', label: 'SFTP 文件管理', detail: '工作区', run: () => navigate('sftp') },
    { icon: 'settings', label: '应用设置', detail: '偏好', keywords: '主题 混合 深色 浅色 跟随系统 紧凑 布局 密度 快捷键 隐私 保活', run: settings },
    { icon: 'computer', label: '终端外观', detail: '设置', keywords: '字体 字号 行距 主题 配色', run: appearance },
    { icon: 'snippet', label: '命令片段', detail: '工作区', run: () => navigate('snippets') },
    { icon: 'clock', label: '会话日志', detail: '工作区', run: () => navigate('logs') },
    { icon: 'forward', label: '端口转发', detail: '工作区', keywords: '本地转发', run: () => navigate('forwarding') },
    { icon: 'key', label: '密钥库', detail: '工作区', run: () => navigate('keychain') },
    { icon: 'fingerprint', label: '已知主机', detail: '工作区', run: () => navigate('known') },
  ];
  if (connect) commands.unshift({ icon: 'plus', label: '新建临时连接', detail: 'SSH', run: () => connect() });
  commands.unshift(...tabs.map((tab, i): Command => ({ icon: 'terminal', label: tab.title, detail: `标签 ${i + 1} · ${tab.state}`, run: () => select(tab.id) })));
  if (connect) for (const host of hosts) commands.push({ icon: 'server', label: `连接 ${host.name}`, detail: `${host.username}@${addressLabel(host)}`,
    keywords: [host.group, ...(host.tags ?? [])].join(' '), run: () => connect(host) });
  if (local) commands.push({ icon: 'terminal', label: '新建本地终端', detail: '本机', keywords: 'Shell', run: local });
  if (newHost) commands.push({ icon: 'plus', label: '新建主机', detail: '主机库', run: newHost });
  for (const layout of layouts) {
    commands.push({ icon: 'grid', label: layout.name, detail: `${layout.slots.length} 屏模板`, run: () => templates(layout.name) });
    if (layout.switchTo) commands.push({ icon: 'grid', label: `切换工作区 ${layout.name}`, detail: `应用 ${layout.slots.length} 屏和别名`, run: layout.switchTo });
  }
  for (const snippet of snippets) commands.push({ icon: 'snippet', label: snippet.name, detail: `预览片段${snippet.group ? ` · ${snippet.group}` : ''}`, run: () => preview(snippet.id) });
  const term = query.trim().toLowerCase();
  const matches = commands.filter(({ label, detail, keywords }) => `${label} ${detail} ${keywords ?? ''}`.toLowerCase().includes(term));
  const address = /[.@:]|^localhost$/i.test(term) && quickAddress(query);
  if (connect && address) matches.push({ icon: 'terminal', label: '快速连接',
    detail: `${address.username ? `${address.username}@` : ''}${addressLabel(address)}`, run: () => connect(undefined, address) });
  const current = Math.min(index, matches.length - 1);
  const selected = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { selected.current?.scrollIntoView({ block: 'nearest' }); }, [current, term]);
  function run(command: Command) {
    flushSync(close);
    command.run();
  }
  return <WorkspaceDialog title="命令面板" close={close}>
    <div className="palette-query"><Icon name="search" size={19} />
      <input role="combobox" aria-label="搜索命令、标签和主机" aria-expanded="true" aria-controls="palette-options"
        aria-activedescendant={current < 0 ? undefined : `command-${current}`} autoComplete="off" spellCheck={false}
        placeholder="搜索主机、标签、片段、模板或操作，或输入 user@host…" value={query} onChange={(event) => { setQuery(event.target.value); setIndex(0); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !matches.length) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (!event.repeat) run(matches[current]!);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setIndex((current + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
          }
        }} />
      <button type="button" className="icon-button" aria-label="关闭命令面板" onClick={close}><Icon name="close" /></button>
    </div>
    <div id="palette-options" role="listbox" aria-label="匹配结果">
      {matches.map((command, i) => <div key={i} id={`command-${i}`} role="option" aria-selected={i === current} ref={i === current ? selected : null}
        onClick={() => run(command)} title={`${command.label} · ${command.detail}`}>
        <Icon name={command.icon} /><span>{command.label}</span><small>{command.detail}</small>
      </div>)}
    </div>
    {!matches.length && <p role="status">没有匹配项，请尝试其他名称或地址。</p>}
    <footer>↑ ↓ 选择　 Enter 打开　 Esc 取消</footer>
  </WorkspaceDialog>;
}
