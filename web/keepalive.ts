export const keepaliveOptions = { off: '关闭', short: '15 秒', standard: '30 秒（默认）', long: '60 秒' };
export type Keepalive = keyof typeof keepaliveOptions;
const key = 'openshell.keepalive';
export const timeoutOptions = { short: '10 秒', standard: '30 秒（默认）', long: '60 秒', extended: '120 秒' };
export type SetupTimeout = keyof typeof timeoutOptions;
const timeoutKey = 'openshell.setupTimeout';

export function readSetupTimeout(id?: string): SetupTimeout | undefined {
  try {
    const value = localStorage.getItem(id ? `${timeoutKey}.${id}` : timeoutKey);
    if (value && Object.hasOwn(timeoutOptions, value)) return value as SetupTimeout;
  } catch { return; }
}

export function saveSetupTimeout(value: SetupTimeout | 'inherit', id?: string) {
  const storageKey = id ? `${timeoutKey}.${id}` : timeoutKey;
  if (value === 'inherit') localStorage.removeItem(storageKey);
  else localStorage.setItem(storageKey, value);
}

function readInterval(storageKey: string): Keepalive | undefined {
  try {
    const value = localStorage.getItem(storageKey);
    if (value && Object.hasOwn(keepaliveOptions, value)) return value as Keepalive;
  } catch { return; }
}

export function readKeepalive(): Keepalive {
  return readInterval(key) ?? 'standard';
}

export function hostKeepalive(id: string) {
  return readInterval(`${key}.${id}`);
}

export function saveHostKeepalive(id: string, value: Keepalive | 'inherit') {
  if (value === 'inherit') localStorage.removeItem(`${key}.${id}`);
  else localStorage.setItem(`${key}.${id}`, value);
}

export function saveKeepalive(value: Keepalive) {
  localStorage.setItem(key, value);
}
