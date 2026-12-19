import { useLayoutEffect, useRef } from 'react';

export function SplitDivider({ axis, label, ratio, setRatio }: {
  axis: 'row' | 'column'; label: string; ratio: number; setRatio: (ratio: number) => void;
}) {
  const divider = useRef<HTMLDivElement>(null);
  const sideBySide = axis === 'row';
  const resize = (next: number) => setRatio(Math.max(35, Math.min(65, Math.round(next))));
  useLayoutEffect(() => {
    const area = divider.current!.parentElement!;
    const property = sideBySide ? '--split-width' : '--split-height';
    area.style.setProperty(property, `${ratio}%`);
    return () => { area.style.removeProperty(property); };
  }, [ratio, sideBySide]);
  return <div ref={divider} className="split-divider" role="separator" tabIndex={0} aria-label={label}
    aria-orientation={sideBySide ? 'vertical' : 'horizontal'} aria-valuemin={35} aria-valuemax={65} aria-valuenow={ratio}
    title="拖动调整分屏比例，双击平分" onDoubleClick={() => resize(50)}
    onPointerDown={(event) => {
      if (event.button === 0 && event.isPrimary) event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={(event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const rect = event.currentTarget.parentElement!.getBoundingClientRect();
      resize(100 * (sideBySide ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height));
    }} onKeyDown={(event) => {
      if (event.key === (sideBySide ? 'ArrowLeft' : 'ArrowUp')) resize(ratio - 5);
      else if (event.key === (sideBySide ? 'ArrowRight' : 'ArrowDown')) resize(ratio + 5);
      else if (event.key === 'Home') resize(35);
      else if (event.key === 'End') resize(65);
      else if (event.key === 'Enter') resize(50);
      else return;
      event.preventDefault();
    }} />;
}
