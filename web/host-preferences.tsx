import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { VaultDrawer } from './vault-tools';

const storageKey = 'openshell.hosts.preferences';
export const symbols = { server: '服务器', database: '数据库', cloud: '云主机', terminal: '终端', folder: '文件', computer: '桌面' } as const;
export const shades = ['莓红', '橙色', '湖蓝', '靛蓝', '松绿'];
type Badge = { icon: keyof typeof symbols; color: number | null };
const automatic: Badge = { icon: 'server', color: null };
type Preferences = { favorites: string[]; recent: string[]; badges: Record<string, Badge>; rememberRecent: boolean };

function readPreferences(): Preferences {
  const empty: Preferences = { favorites: [], recent: [], badges: {}, rememberRecent: true };
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (!stored) return empty;
    const ids = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string'))] : [];
    const badges = Object.fromEntries(Object.entries<Badge>(stored.badges ?? {}).filter(([, badge]) => badge &&
      typeof badge.icon === 'string' && Object.hasOwn(symbols, badge.icon) &&
      (badge.color === null || (Number.isInteger(badge.color) && badge.color >= 0 && badge.color < shades.length))));
    return { favorites: ids(stored.favorites), recent: ids(stored.recent).slice(0, 20), badges, rememberRecent: stored.rememberRecent !== false };
  } catch { return empty; }
}

export function useHostPreferences() {
  const [data, setData] = useState(readPreferences);
  const [unsaved, setUnsaved] = useState(false);
  const previous = useRef(data);
  useEffect(() => {
    if (previous.current === data) return;
    previous.current = data;
    try {
      localStorage.setItem(storageKey, JSON.stringify(data));
      setUnsaved(false);
    } catch { setUnsaved(true); }
  }, [data]);

  const connected = useCallback((id: string) => {
    setData((old) => !old.rememberRecent || old.recent[0] === id ? old : { ...old, recent: [id, ...old.recent.filter((item) => item !== id)].slice(0, 20) });
  }, []);
  function toggle(id: string) {
    setData((old) => ({ ...old, favorites: old.favorites.includes(id) ? old.favorites.filter((item) => item !== id) : [...old.favorites, id] }));
  }
  function setBadge(id: string, badge: Badge) {
    setData((old) => {
      const badges = { ...old.badges };
      if (badge.icon === 'server' && badge.color === null) delete badges[id];
      else badges[id] = badge;
      return { ...old, badges };
    });
  }
  function forget(id: string) {
    setData((old) => {
      const badges = { ...old.badges };
      delete badges[id];
      return { ...old, badges, favorites: old.favorites.filter((item) => item !== id), recent: old.recent.filter((item) => item !== id) };
    });
  }
  function setRememberRecent(rememberRecent: boolean) {
    setData((old) => ({ ...old, rememberRecent }));
  }
  return { ...data, connected, toggle, setBadge, forget, unsaved, setRememberRecent, clearRecent: () => setData((old) => ({ ...old, recent: [] })) };
}

export function HostBadge({ badge = automatic, groupColor }: { badge?: Badge; groupColor?: number }) {
  return <span className="item-icon" data-color={badge.color ?? groupColor} title={symbols[badge.icon]}><Icon name={badge.icon} size={21} /></span>;
}

export function BadgeDrawer({ name, groupColor, value = automatic, save, close }: {
  name: string; groupColor?: number; value?: Badge; save: (badge: Badge) => void; close: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const initial = useRef<HTMLButtonElement>(null);
  useEffect(() => { initial.current?.focus(); }, []);
  return <VaultDrawer title="主机图标" close={close}>
    <div className="drawer-body badge-settings">
      <div className="badge-preview"><HostBadge badge={draft} groupColor={groupColor} /><strong>{name}</strong></div>
      <fieldset><legend>图标</legend>
        {(Object.keys(symbols) as Badge['icon'][]).map((icon) => <button type="button" key={icon} ref={icon === value.icon ? initial : undefined}
          aria-pressed={draft.icon === icon} onClick={() => setDraft({ ...draft, icon })}><Icon name={icon} size={20} />{symbols[icon]}</button>)}
      </fieldset>
      <fieldset><legend>颜色</legend>
        {[null, ...shades.keys()].map((color) => <button type="button" key={color ?? 'auto'} aria-pressed={draft.color === color} onClick={() => setDraft({ ...draft, color })}>
          <span className="item-icon" data-color={color ?? groupColor} />{color === null ? '跟随分组' : shades[color]}
        </button>)}
      </fieldset>
      <p className="hint">仅更改本机主机库中的显示，不修改连接配置。</p>
    </div>
    <div className="drawer-footer"><button className="button secondary" type="button" onClick={() => setDraft(automatic)}>恢复默认</button>
      <button className="button primary" type="button" onClick={() => save(draft)}>应用</button></div>
  </VaultDrawer>;
}
