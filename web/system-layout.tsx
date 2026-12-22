import { useEffect, useRef, useState, type Ref } from 'react';
import { Icon } from './icons';

const storageKey = 'openshell.systemSidebar';
const defaultWidth = 240;
const minWidth = 200;
const maxWidth = 360;
const clamp = (width: number) => Math.min(maxWidth, Math.max(minWidth, Math.round(width)));

function loadLayout() {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    return { collapsed: value?.collapsed === true, width: Number.isFinite(value?.width) ? clamp(value.width) : defaultWidth };
  } catch {
    return { collapsed: false, width: defaultWidth };
  }
}

export function useSystemLayout() {
  const [layout, setLayout] = useState(loadLayout);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1000);
  const [overlay, setOverlay] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1000px)');
    function update() {
      setNarrow(!media.matches);
      setOverlay(false);
    }
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(layout)); }
    catch { /* Keep this window's layout when storage is unavailable. */ }
  }, [layout]);
  return {
    narrow, visible: narrow ? overlay : !layout.collapsed, width: layout.width,
    resize: (width: number) => setLayout({ ...layout, width: clamp(width) }),
    toggle: () => narrow ? setOverlay(!overlay) : setLayout({ ...layout, collapsed: !layout.collapsed }),
  };
}

export type SystemLayout = ReturnType<typeof useSystemLayout>;

export function SystemSidebar({ layout, content, collapse }: {
  layout: SystemLayout; content: Ref<HTMLDivElement>; collapse: () => void;
}) {
  const { width, resize } = layout;
  const dragOffset = useRef(0);
  return <aside className="system-sidebar" aria-label="系统信息" data-overlay={layout.narrow} style={{ width }}>
    <header>
      <h2><Icon name="monitor" size={17} />系统信息</h2>
      <button className="icon-button system-toggle" type="button" aria-label="收起系统信息" title="收起系统信息" onClick={collapse}><Icon name="collapse" /></button>
    </header>
    <div className="system-sidebar-content" ref={content} />
    <div className="system-divider" role="separator" tabIndex={0} aria-label="调整系统信息宽度" aria-orientation="vertical"
      aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width} aria-valuetext={`${width} 像素`}
      title="拖动调整系统信息宽度，双击还原" onDoubleClick={() => resize(defaultWidth)}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        dragOffset.current = width - event.clientX;
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerMove={event => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX + dragOffset.current);
      }} onKeyDown={event => {
        if (event.key === 'ArrowLeft') resize(width - 10);
        else if (event.key === 'ArrowRight') resize(width + 10);
        else if (event.key === 'Home') resize(minWidth);
        else if (event.key === 'End') resize(maxWidth);
        else if (event.key === 'Enter') resize(defaultWidth);
        else return;
        event.preventDefault();
      }} />
  </aside>;
}
