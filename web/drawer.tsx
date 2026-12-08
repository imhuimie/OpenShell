import { useEffect, useEffectEvent, useRef, type ComponentProps } from 'react';

type DrawerProps = ComponentProps<'aside'> & {
  dismiss: () => void;
  lockOutside?: boolean;
};

export function DismissibleDrawer({ dismiss, lockOutside = false, hidden, onKeyDown, ...props }: DrawerProps) {
  const drawer = useRef<HTMLElement>(null);
  const onDismiss = useEffectEvent(dismiss);

  useEffect(() => {
    if (hidden) return;
    let startedInside = false;
    function pointerStart(event: PointerEvent) {
      startedInside = !!drawer.current && event.composedPath().includes(drawer.current);
    }
    function outside(event: MouseEvent) {
      const fromDrawer = event.detail !== 0 && startedInside;
      startedInside = false;
      if (event.button !== 0 || fromDrawer || !drawer.current || drawer.current.closest('[hidden]') || event.composedPath().includes(drawer.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!lockOutside) onDismiss();
    }
    window.addEventListener('pointerdown', pointerStart, true);
    window.addEventListener('click', outside, true);
    return () => {
      window.removeEventListener('pointerdown', pointerStart, true);
      window.removeEventListener('click', outside, true);
    };
  }, [hidden, lockOutside]);

  return <aside {...props} ref={drawer} hidden={hidden} onKeyDown={(event) => {
    onKeyDown?.(event);
    if (event.key === 'Escape' && !event.defaultPrevented && !lockOutside) {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
  }} />;
}
