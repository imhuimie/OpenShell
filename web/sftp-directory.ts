import { proxyIdentity } from './host-transfer';
import type { HostProfile } from './hosts';

type DirectoryRoute = HostProfile[] | undefined;

async function directoryKey(profile: HostProfile, route: DirectoryRoute) {
  if (!route || (profile.jumpHostId ?? undefined) !== route.at(-1)?.id) throw new Error('跳板路径不可用。');
  const proxy = proxyIdentity((route[0] ?? profile).proxy);
  const identity = JSON.stringify([profile.host, profile.port, profile.username,
    ...route.map(hop => [hop.id, hop.host, hop.port, hop.username]), ...(proxy ? [proxy] : [])]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function defaultDirectory(profile: HostProfile, route: DirectoryRoute) {
  try {
    const value = JSON.parse(localStorage.getItem(`openshell.sftp.home.${profile.id}`) ?? 'null');
    if (typeof value?.path === 'string' && value.path.startsWith('/') && !value.path.includes('\0') &&
        value.identity === await directoryKey(profile, route)) return value.path as string;
  } catch { return; }
}

export function clearDirectory(id: string) {
  localStorage.removeItem(`openshell.sftp.home.${id}`);
}

export async function saveDirectory(profile: HostProfile, route: DirectoryRoute, path: string, current: () => boolean = () => true) {
  const identity = path && await directoryKey(profile, route);
  if (!current()) return false;
  if (path) localStorage.setItem(`openshell.sftp.home.${profile.id}`, JSON.stringify({ identity, path }));
  else clearDirectory(profile.id);
  return true;
}
