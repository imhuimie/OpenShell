import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { WorkspaceDialog } from './command-palette';
import { Icon } from './icons';
import { shades } from './host-preferences';

type TabProps = {
  id: string; title: string; target: string; state: string; tone: string; selected: boolean;
  buttons: Map<string, HTMLButtonElement>; closing: boolean; canCopy: boolean;
  pinned: boolean; togglePin: () => void; closeOthers?: () => void;
  split?: (axis: 'row' | 'column') => void;
  addPane?: () => void;
  left?: string; right?: string; move: (to: string) => void; color?: number; alias?: string; rename: (title: string, color?: number) => void;
  select: () => void; copy: () => void; close: () => void; navigate: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

export function SessionTab({ id, title, alias, color, target, state, tone, selected, buttons, closing, canCopy, pinned, togglePin, closeOthers, split, addPane, left, right, move, rename, select, copy, close, navigate }: TabProps) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const start = useRef<number | null>(null);
  const dragging = useRef(false);
  const marker = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (selected) buttons.get(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, buttons, id, title, pinned]);

  useLayoutEffect(() => {
    const panel = popup.current;
    if (!menu || !panel) return;
    panel.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - panel.offsetHeight - 8))}px`;
    panel.querySelector('button')?.focus({ preventScroll: true });
    const dismiss = () => setMenu(null);
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, [menu]);

  function finish(action?: () => void) {
    setMenu(null);
    buttons.get(id)?.focus();
    action?.();
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'F2') setEditing(true);
    else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const rect = event.currentTarget.getBoundingClientRect();
      setMenu({ x: rect.left, y: rect.bottom + 4 });
    } else if (event.shiftKey && event.ctrlKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const to = event.key === 'ArrowLeft' ? left : right;
      if (to) move(to);
    } else return navigate(event);
    event.preventDefault();
  }

  function clearMarker() {
    marker.current?.removeAttribute('data-drop');
    marker.current = null;
    start.current = null;
  }

  function drag(event: PointerEvent<HTMLButtonElement>) {
    if (start.current === null || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    if (!dragging.current && Math.abs(event.clientX - start.current) < 5) return;
    dragging.current = true;
    const tab = event.currentTarget.parentElement!;
    const strip = tab.parentElement!;
    const rect = strip.getBoundingClientRect();
    if (event.clientX < rect.left + 20) strip.scrollLeft -= 20;
    if (event.clientX > rect.right - 20) strip.scrollLeft += 20;
    marker.current?.removeAttribute('data-drop');
    const over = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-session-tab]');
    marker.current = over && over !== tab && over.dataset.pinned === tab.dataset.pinned ? over : null;
    if (marker.current) marker.current.dataset.drop = tab.compareDocumentPosition(marker.current) & Node.DOCUMENT_POSITION_FOLLOWING ? 'after' : 'before';
  }

  return <div className={`session-tab remote-tab${selected ? ' selected' : ''}`} data-tone={tone} data-session-tab={id} data-pinned={pinned}
    onContextMenu={(event) => {
      event.preventDefault();
      if (!closing) setMenu({ x: event.clientX, y: event.clientY });
    }}>
    <button className="tab-close" type="button" disabled={closing} aria-label={pinned ? `取消固定 ${title}` : `关闭 ${title} 标签`} title={pinned ? '取消固定' : '关闭标签'} onClick={pinned ? togglePin : close}><Icon name={pinned ? 'pin' : 'close'} size={15} /></button>
    <button type="button" role="tab" id={`tab-${id}`} aria-controls={`panel-${id}`} aria-selected={selected}
      aria-haspopup="menu" aria-expanded={!!menu} aria-keyshortcuts="F2 Shift+F10 Control+Shift+ArrowLeft Control+Shift+ArrowRight"
      aria-label={`${title}，${state}${pinned ? '，已固定' : ''}`} title={`${title} · ${target} · ${state}${pinned ? ' · 已固定' : ''}（右键操作）`} tabIndex={selected ? 0 : -1}
      ref={(node) => { if (node) buttons.set(id, node); else buttons.delete(id); }} onKeyDown={keyDown}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        dragging.current = false;
        start.current = event.clientX;
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerMove={drag} onLostPointerCapture={clearMarker} onPointerCancel={clearMarker}
      onPointerUp={(event) => {
        if (event.button !== 0) return;
        const to = marker.current?.dataset.sessionTab;
        clearMarker();
        if (to) move(to);
      }} onClick={(event) => { if (!event.detail || !dragging.current) select(); }}>
      {color !== undefined && <span className="item-icon tab-mark" data-color={color} title={`标签颜色：${shades[color]}`} />}
      <span className="tab-title">{title}</span><Icon name={tone === 'wait' ? 'clock' : tone === 'bad' ? 'info' : tone === 'neutral' ? 'unlink' : 'terminal'} size={16} />
    </button>
    {menu && createPortal(<div className="menu-popover tab-menu" role="menu" aria-label={`${title} 的标签操作`} ref={popup}
      onMouseDown={(event) => event.preventDefault()}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(null); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); finish(); return; }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (at + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length;
        items[next]?.focus();
      }}>
      <small title={target}>{target}</small>
      <button type="button" role="menuitem" onClick={() => finish(() => setEditing(true))}><Icon name="pencil" />重命名标签<kbd>F2</kbd></button>
      <button type="button" role="menuitem" disabled={!canCopy} onClick={() => finish(copy)}><Icon name="copy" />复制会话</button>
      <div role="separator" />
      {addPane && <button type="button" role="menuitem" onClick={() => finish(addPane)}><Icon name="plus" />加入当前分屏</button>}
      {split && <>
        <button type="button" role="menuitem" onClick={() => finish(() => split('row'))}><Icon name="panel" />与当前终端左右分屏</button>
        <button type="button" role="menuitem" onClick={() => finish(() => split('column'))}><Icon name="panel" />与当前终端上下分屏</button>
        <div role="separator" />
      </>}
      <button type="button" role="menuitem" disabled={!left} onClick={() => finish(() => move(left!))}><Icon name="arrowLeft" />向左移动</button>
      <button type="button" role="menuitem" disabled={!right} onClick={() => finish(() => move(right!))}><Icon name="arrowRight" />向右移动</button>
      <div role="separator" />
      <button type="button" role="menuitem" disabled={closing} onClick={() => finish(togglePin)}><Icon name="pin" />{pinned ? '取消固定' : '固定标签'}</button>
      <button type="button" role="menuitem" disabled={!closeOthers} onClick={() => finish(closeOthers)}><Icon name="close" />关闭其他标签</button>
      <button type="button" role="menuitem" disabled={closing || pinned} onClick={() => finish(close)}><Icon name="close" />关闭标签</button>
    </div>, document.body)}
    {editing && createPortal(<WorkspaceDialog title="重命名标签" close={() => setEditing(false)}>
      <form className="tab-rename" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const value = String(data.get('alias')).trim();
        rename(!alias && value === title ? '' : value, data.get('color') ? Number(data.get('color')) : undefined);
        setEditing(false);
      }}>
        <label>标签名称<input name="alias" maxLength={64} autoComplete="off" defaultValue={title} onFocus={(event) => event.target.select()} placeholder="留空恢复默认名称" /></label>
        <label>标签颜色<select name="color" defaultValue={color ?? ''}>
          <option value="">无标记</option>{shades.map((shade, index) => <option key={shade} value={index}>{shade}</option>)}
        </select></label>
        <small>{target} · 仅本标签生效，名称留空恢复默认。颜色不代表连接状态。</small>
        <footer><button type="button" className="button" onClick={() => setEditing(false)}>取消</button><button type="submit" className="button primary">保存</button></footer>
      </form>
    </WorkspaceDialog>, document.body)}
  </div>;
}
