import type { ReactNode } from 'react';

const shapes = {
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  vault: <><rect x="3" y="4" width="18" height="16" rx="4" /><circle cx="11" cy="12" r="3.5" /><path d="M16 16h2m-2-8h2" /></>,
  server: <><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01m3 0h.01m4 0h3M7 16.5h.01m3 0h.01m4 0h3" /></>,
  terminal: <><rect x="3" y="5" width="18" height="14" rx="3" /><path d="m7 9 3 3-3 3m6 0h4" /></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />,
  group: <><rect x="3" y="3" width="11" height="11" rx="1.5" /><rect x="10" y="10" width="11" height="11" rx="1.5" /><path d="M3 17v3a1 1 0 0 0 1 1h3m10-18h3a1 1 0 0 1 1 1v3" /></>,
  tag: <><path d="M3 4h8l10 10-7 7L3 10V4Z" /><path d="M7 8h.01" strokeWidth="3" /></>,
  key: <><circle cx="9" cy="7.5" r="4.5" /><path d="M9 12v9m0-4h3m-3 3h3" /></>,
  forward: <><path d="M4 18v-2a5 5 0 0 1 5-5h9m-4-4 4 4-4 4m4-12 4 4-4 4" /></>,
  snippet: <path d="M9 4H8a2 2 0 0 0-2 2v3l-3 3 3 3v3a2 2 0 0 0 2 2h1m6-16h1a2 2 0 0 1 2 2v3l3 3-3 3v3a2 2 0 0 1-2 2h-1" />,
  fingerprint: <><path d="M3 11a9 9 0 1 1 18 0v3M6 15v-4a6 6 0 0 1 12 0v4c0 2-.4 4-1 5m-8 0c1-2 1-4 1-6v-3a2 2 0 0 1 4 0v4c0 2-.3 5-1 7" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5H8" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M6 12h12" />,
  maximize: <rect x="5.5" y="5.5" width="13" height="13" rx="1" />,
  restore: <><rect x="4" y="8" width="12" height="12" rx="1" /><path d="M8 8V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-3" /></>,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 5 5" /></>,
  grid: <path d="M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z" fill="currentColor" stroke="none" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  refresh: <><path d="M20 10a8 8 0 0 0-13-4L4 9m0-5v5h5m-5 5a8 8 0 0 0 13 4l3-3m0 5v-5h-5" /></>,
  ellipsis: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3.5" />,
  external: <path d="M6 18 18 6M8 6h10v10" />,
  panel: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>,
  collapse: <path d="M21 5v14M3 12h14m-5-5 5 5-5 5" />,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
  trash: <path d="M4 6h16M9 6V4h6v2m3 0-1 14H7L6 6m4 4v6m4-6v6" />,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2" /></>,
  check: <path d="m5 12 5 5L19 7" />,
  pencil: <path d="m4 16-1 5 5-1L20 8l-4-4Zm10-10 4 4" />,
  monitor: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M12 17v4m-4 0h8M6 11h3l2-3 3 5 1-2h3" /></>,
  unlink: <><path d="m10 14 4-4m-7 5-2 2a2.8 2.8 0 0 0 4 4l2-2m2-14 2-2a2.8 2.8 0 0 1 4 4l-2 2M4 5l15 15" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
} satisfies Record<string, ReactNode>;

export function Icon({ name, size = 16 }: { name: keyof typeof shapes; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">{shapes[name]}</svg>;
}
