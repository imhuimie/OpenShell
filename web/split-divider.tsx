import { useLayoutEffect, useRef } from 'react';

export function SplitDivider({ axis, visible, ratio, setRatio }: {
  axis: 'row' | 'column'; visible: boolean; ratio: number; setRatio: (ratio: number) => void;
}) {
  const divider = useRef<HTMLDivElement>(null);
  const sideBySide = axis === 'row';
  const resize = (next: number) => setRatio(Math.max(35, Math.min(65, Math.round(next))));
  useLayoutEffect(() => {
    const area = divider.current!.parentElement!;
    area.style.setProperty('--split-ratio', `${ratio}%`);
    return () => { area.style.removeProperty('--split-ratio'); };
  }, [ratio]);
  return <div ref={divider} hidden={!visible} className="split-divider" role="separator" tabIndex={0} aria-label="调整分屏比例"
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
