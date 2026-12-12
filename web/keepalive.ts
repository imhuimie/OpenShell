export const keepaliveOptions = { off: '关闭', short: '15 秒', standard: '30 秒（默认）', long: '60 秒' };
export type Keepalive = keyof typeof keepaliveOptions;
const key = 'openshell.keepalive';

export function readKeepalive(): Keepalive {
  try {
    const value = localStorage.getItem(key);
    if (value && Object.hasOwn(keepaliveOptions, value)) return value as Keepalive;
  } catch { return 'standard'; }
  return 'standard';
}

export function saveKeepalive(value: Keepalive) {
  localStorage.setItem(key, value);
}
