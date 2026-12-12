import type { HostProfile } from './hosts';

async function directoryKey(profile: HostProfile) {
  const identity = JSON.stringify([profile.host, profile.port, profile.username]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function defaultDirectory(profile: HostProfile) {
  try {
    const value = JSON.parse(localStorage.getItem(`openshell.sftp.home.${profile.id}`) ?? 'null');
    if (typeof value?.path === 'string' && value.path.startsWith('/') && !value.path.includes('\0') &&
        value.identity === await directoryKey(profile)) return value.path as string;
  } catch { return; }
}

export function clearDirectory(id: string) {
  localStorage.removeItem(`openshell.sftp.home.${id}`);
}

export async function saveDirectory(profile: HostProfile, path: string, current: () => boolean = () => true) {
  const identity = path && await directoryKey(profile);
  if (!current()) return false;
  if (path) localStorage.setItem(`openshell.sftp.home.${profile.id}`, JSON.stringify({ identity, path }));
  else clearDirectory(profile.id);
  return true;
}
