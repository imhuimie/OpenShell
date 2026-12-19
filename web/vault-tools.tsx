import { invoke } from '@tauri-apps/api/core';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { HostProfile } from './hosts';
import { DismissibleDrawer } from './drawer';
import { Icon } from './icons';
import './vault-tools.css';

export type Snippet = { id: string; name: string; group: string; command: string };

type SnippetActions = { save: (snippet: Snippet) => void; remove: (id: string) => void };
type SnippetLibrary = { snippets: Snippet[] } & SnippetActions;

type Feedback = { text: string; error?: boolean };

const SNIPPETS_KEY = 'openshell.snippets';
const SECRET_NOTICE = '片段以纯文本保存在本机。请勿存放密码、访问令牌、私钥或其他秘密。';
const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-\d+:/i;

function readSnippets(): Snippet[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SNIPPETS_KEY) ?? '[]');
    if (!Array.isArray(saved)) return [];
    return saved.flatMap((entry): Snippet[] => {
      if (!entry || typeof entry !== 'object') return [];
      const { id, name, group, command } = entry;
      return typeof id === 'string' && typeof name === 'string' && typeof group === 'string' && typeof command === 'string'
        && id && name.trim() && command.trim() && ![name, group, command].some((field) => PRIVATE_KEY_HEADER.test(field))
        ? [{ id, name, group, command }] : [];
    });
  } catch {
    return [];
  }
}

export function useSnippets(): SnippetLibrary {
  const [snippets, setSnippets] = useState(readSnippets);
  const current = useRef(snippets);

  function persist(next: Snippet[]) {
    try {
      localStorage.setItem(SNIPPETS_KEY, JSON.stringify(next));
    } catch {
      throw new Error('无法写入本机存储。请检查存储权限或空间后重试。');
    }
    current.current = next;
    setSnippets(next);
  }

  return {
    snippets,
    save({ id, name, group, command }) {
      if (!name.trim() || !command.trim()) throw new Error('请输入片段名称和命令。');
      if ([name, group, command].some((field) => PRIVATE_KEY_HEADER.test(field))) throw new Error('检测到私钥内容。请移除私钥后再保存。');
      const snippet = { id, name: name.trim(), group: group.trim(), command };
      const existing = current.current;
      persist(existing.some((item) => item.id === id) ? existing.map((item) => item.id === id ? snippet : item) : [...existing, snippet]);
    },
    remove(id) {
      persist(current.current.filter((snippet) => snippet.id !== id));
    },
  };
}

function snippetGroups(snippets: Snippet[]) {
  const groups = new Map<string, Snippet[]>();
  for (const snippet of snippets) {
    const group = groups.get(snippet.group);
    if (group) group.push(snippet);
    else groups.set(snippet.group, [snippet]);
  }
  return [...groups].sort(([left], [right]) => left.localeCompare(right, 'zh-CN'));
}

function commandPreview(command: string) {
  return command.trimStart().split('\n', 1)[0];
}

function SearchBox({ value, change, label, disabled }: { value: string; change: (value: string) => void; label: string; disabled?: boolean }) {
  return <label className="vault-search">
    <Icon name="search" />
    <input type="search" aria-label={label} placeholder={label} value={value} disabled={disabled} onChange={(event) => change(event.target.value)} />
  </label>;
}

export function VaultDrawer({ title, close, children, locked = false, action }: { title: string; close: () => void; children: ReactNode; locked?: boolean; action?: ReactNode }) {
  const titleId = useId();
  return <DismissibleDrawer className="side-drawer vault-drawer" aria-labelledby={titleId} dismiss={close} lockOutside={locked}>
    <header className="drawer-header">
      <h2 id={titleId}>{title}</h2>
      {action}
      <button className="icon-button vault-close" type="button" aria-label={`关闭${title}面板`} disabled={locked} onClick={close}><Icon name="collapse" size={19} /></button>
    </header>
    {children}
  </DismissibleDrawer>;
}

function FeedbackMessage({ feedback }: { feedback: Feedback | null }) {
  return <>
    <p className="vault-feedback" role="status">{feedback && !feedback.error ? feedback.text : ''}</p>
    {feedback?.error && <p className="vault-feedback vault-error" role="alert">{feedback.text}</p>}
  </>;
}

async function copyCommand(snippet: Snippet, setFeedback: (feedback: Feedback) => void) {
  try {
    await navigator.clipboard.writeText(snippet.command);
    setFeedback({ text: `已复制「${snippet.name}」的命令。` });
  } catch {
    setFeedback({ error: true, text: '无法写入剪贴板。请在片段编辑器中手动选中命令文本并复制。' });
  }
}

function failureMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

export function SnippetsView({ snippets, save, remove, previewId, onPreview }: SnippetLibrary & { previewId?: string; onPreview: () => void }) {
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [draft, setDraft] = useState<Snippet | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const sectionTitle = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const groups = snippetGroups(snippets);
  const query = search.trim().toLowerCase();
  const matches = (snippet: Snippet) => `${snippet.name} ${snippet.group} ${snippet.command}`.toLowerCase().includes(query);
  const visibleGroups = group || query ? [] : groups.filter(([name]) => name);
  const visibleSnippets = snippets.filter((snippet) => (group ? snippet.group === group : query || !snippet.group) && matches(snippet));

  useEffect(() => {
    if (!previewId) return;
    const snippet = snippets.find(item => item.id === previewId);
    if (snippet && newButton.current) {
      setGroup(snippet.group);
      setSearch('');
      openEditor(snippet, newButton.current);
    }
    onPreview();
  }, [previewId, snippets, onPreview]);

  function changeGroup(next: string) {
    setGroup(next);
    setSearch('');
    requestAnimationFrame(() => sectionTitle.current?.focus());
  }

  function openEditor(value: Snippet, button: HTMLButtonElement) {
    trigger.current = button;
    setFeedback(null);
    setDraft(value);
  }

  function closeEditor() {
    setDraft(null);
    requestAnimationFrame(() => (trigger.current?.getClientRects().length ? trigger.current : newButton.current)?.focus());
  }

  return <section className="vault-workspace vault-tools" aria-labelledby={titleId}>
    <div className="vault-library">
      <div className="workspace-toolbar">
        <button ref={newButton} className="tool-button vault-primary" type="button" onClick={(event) => openEditor({ id: '', name: '', group, command: '' }, event.currentTarget)}><Icon name="plus" />新建片段</button>
        <SearchBox label="搜索片段" value={search} change={setSearch} />
      </div>
      <div className="library-content">
        <nav className="vault-breadcrumb" aria-label="片段路径">
          {group ? <><button type="button" onClick={() => changeGroup('')}>片段</button><Icon name="chevronRight" /><span aria-current="location">{group}</span></> : <span aria-current="location">片段</span>}
        </nav>
        <FeedbackMessage feedback={feedback} />
        <h1 id={titleId} ref={sectionTitle} tabIndex={-1} className="section-title">{group || (query ? '搜索结果' : '我的片段')}</h1>
        {visibleGroups.length > 0 && <ul className="item-grid" aria-label="片段分组">
          {visibleGroups.map(([name, entries]) => <li key={name}>
            <button className="item-card" type="button" onClick={() => changeGroup(name)}>
              <span className="item-icon vault-folder"><Icon name="folder" /></span>
              <span className="item-copy"><strong>{name}</strong><span>{entries.length} 个片段</span></span><Icon name="chevronRight" />
            </button>
          </li>)}
        </ul>}
        {visibleSnippets.length > 0 && <ul className="item-grid" aria-label="片段列表">
          {visibleSnippets.map((snippet) => <li key={snippet.id}>
            <button className="item-card" type="button" aria-label={`编辑片段 ${snippet.name}`} aria-pressed={draft?.id === snippet.id} onClick={(event) => openEditor(snippet, event.currentTarget)}>
              <span className="item-icon"><Icon name="snippet" /></span>
              <span className="item-copy"><strong>{snippet.name}</strong><code>{query && !group && snippet.group ? `${snippet.group} · ` : ''}{commandPreview(snippet.command)}</code></span>
            </button>
          </li>)}
        </ul>}
        {!visibleSnippets.length && !visibleGroups.length && <p className="vault-empty">{query ? '没有匹配的片段。请更换搜索词。' : group ? '这个分组还没有片段。' : '还没有片段。创建一个片段，下次即可从终端工具中复制。'}</p>}
        <p className="vault-note"><Icon name="lock" />{SECRET_NOTICE}</p>
      </div>
    </div>
    {draft && <SnippetEditor key={draft.id} snippet={draft} groups={groups.map(([name]) => name).filter(Boolean)} close={closeEditor}
      save={(snippet) => {
        save(snippet);
        if (group && snippet.group !== group) { setGroup(snippet.group); setSearch(''); }
        closeEditor();
        setFeedback({ text: `已保存「${snippet.name}」。` });
      }} remove={(id) => {
        remove(id);
        if (group && snippets.filter((snippet) => snippet.group === group).length === 1) { setGroup(''); setSearch(''); }
        closeEditor();
        setFeedback({ text: `已删除「${draft.name}」。` });
      }} />}
  </section>;
}

function SnippetEditor({ snippet, groups, close, save, remove }: SnippetActions & { snippet: Snippet; groups: string[]; close: () => void }) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [wrap, setWrap] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const commandInput = useRef<HTMLTextAreaElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const noticeId = useId();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirmDelete) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('name')).trim();
    const group = String(fields.get('group')).trim();
    const command = commandInput.current?.value ?? '';
    if (!name || !command.trim()) {
      setFeedback({ error: true, text: !name ? '请输入片段名称。' : '请输入要保存的命令。' });
      (!name ? nameInput.current : commandInput.current)?.focus();
      return;
    }
    try {
      save({ id: snippet.id || crypto.randomUUID(), name, group, command });
    } catch (error) {
      setFeedback({ error: true, text: failureMessage(error, '保存片段失败，请重试。') });
    }
  }

  function deleteSnippet() {
    try {
      remove(snippet.id);
    } catch (error) {
      setFeedback({ error: true, text: failureMessage(error, '删除片段失败，请重试。') });
    }
  }

  return <VaultDrawer title={snippet.id ? '编辑片段' : '新建片段'} close={close} locked={confirmDelete}>
    <form className="vault-drawer-form" noValidate onSubmit={submit}>
      <div className="drawer-body">
        <div className="drawer-section vault-fields">
          <label>名称<input ref={nameInput} name="name" required maxLength={120} autoFocus defaultValue={snippet.name} placeholder="片段名称" /></label>
          <label>分组 <span className="vault-optional">选填</span><input name="group" list={listId} maxLength={80} defaultValue={snippet.group} placeholder="选择或输入分组名称" />
            <datalist id={listId}>{groups.map((name) => <option key={name} value={name} />)}</datalist>
          </label>
        </div>
        <div className="drawer-section vault-fields">
          <label className="vault-command-label" htmlFor={`${listId}-command`}>命令</label>
          <div className="vault-code-editor">
            <div className="vault-code-bar"><span>Shell · 纯文本</span><button className="tool-button" type="button" aria-pressed={wrap} title="仅调整显示，不改写命令" onClick={() => setWrap((value) => !value)}>自动换行</button></div>
            <textarea id={`${listId}-command`} ref={commandInput} name="command" rows={8} wrap={wrap ? 'soft' : 'off'} spellCheck={false} autoCapitalize="none" autoCorrect="off" required aria-describedby={noticeId} defaultValue={snippet.command} placeholder="输入一行或多行 Shell 命令" />
          </div>
          <p className="vault-note" id={noticeId}>{SECRET_NOTICE}片段不会自动执行。</p>
        </div>
        {confirmDelete && <div className="drawer-section vault-confirm" aria-label="确认删除片段">
          <p>永久删除「{snippet.name}」？</p>
          <button className="tool-button" type="button" autoFocus onClick={() => { setConfirmDelete(false); requestAnimationFrame(() => deleteButton.current?.focus()); }}>保留片段</button>
          <button className="tool-button vault-danger" type="button" onClick={deleteSnippet}>确认删除</button>
        </div>}
        <FeedbackMessage feedback={feedback} />
      </div>
      <footer className="drawer-footer">
        {snippet.id && <button ref={deleteButton} className="icon-button vault-danger" type="button" title="删除片段" aria-label="删除片段" disabled={confirmDelete} onClick={() => { setFeedback(null); setConfirmDelete(true); }}><Icon name="trash" /></button>}
        <button className="tool-button vault-cancel" type="button" onClick={close}>取消</button>
        <button className="tool-button vault-primary" type="submit" disabled={confirmDelete}>保存片段</button>
      </footer>
    </form>
  </VaultDrawer>;
}

const keyAlgorithms = { ed25519: 'Ed25519', ecdsaP256: 'ECDSA P-256', rsa2048: 'RSA 2048' } as const;
type KeyAlgorithm = keyof typeof keyAlgorithms;

export type GeneratedKey = { id: string; label: string; publicKey: string; fingerprint: string; algorithm: KeyAlgorithm; encrypted: boolean; hasSavedPassphrase: boolean };

export function KeychainView({ hosts, desktop, editHost, addressLabel }: { hosts: HostProfile[]; desktop: boolean; editHost: (host: HostProfile) => void; addressLabel: (host: HostProfile) => string }) {
  const [search, setSearch] = useState('');
  const [drawer, setDrawer] = useState<{ type: 'choose' | 'generate' } | { type: 'details'; hostId: string } | { type: 'key'; keyId: string } | null>(null);
  const [hostChoice, setHostChoice] = useState('');
  const [hasPassphrase, setHasPassphrase] = useState(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const keyForm = useRef<HTMLFormElement>(null);
  const discard = useRef<HTMLDialogElement>(null);
  function requestClose() {
    if (busy || !keyForm.current) return;
    const fields = new FormData(keyForm.current);
    if (fields.get('label') || fields.get('passphrase') || fields.get('algorithm') !== 'ed25519') discard.current?.showModal();
    else closeDrawer();
  }
  const [savePassphrase, setSavePassphrase] = useState(false);
  const [keys, setKeys] = useState<GeneratedKey[]>([]);
  const [loadingKeys, setLoadingKeys] = useState(desktop);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [loadError, setLoadError] = useState('');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const newKeyButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const privateKeyHosts = desktop ? hosts.filter((host) => host.authMethod === 'privateKey') : [];
  const query = search.trim().toLowerCase();
  const visible = privateKeyHosts.filter((host) => `${host.name} ${host.username} ${addressLabel(host)}`.toLowerCase().includes(query));
  const selected = drawer?.type === 'details' ? privateKeyHosts.find(({ id }) => id === drawer.hostId) : undefined;
  const chosen = hosts.find(({ id }) => id === hostChoice);
  const visibleKeys = keys.filter((key) => `${key.label} ${key.fingerprint}`.toLowerCase().includes(query));
  const activeKey = drawer?.type === 'key' ? keys.find(({ id }) => id === drawer.keyId) : undefined;

  async function loadKeys() {
    setLoadingKeys(true);
    setLoadError('');
    try { setKeys(await invoke<GeneratedKey[]>('keys_list')); }
    catch (error) { setLoadError(failureMessage(error, '无法读取独立密钥。')); }
    finally { setLoadingKeys(false); }
  }
  useEffect(() => { if (desktop) void loadKeys(); }, [desktop]);

  function closeDrawer() {
    setDrawer(null);
    setConfirmDelete(false);
    setFeedback(null);
    requestAnimationFrame(() => (trigger.current?.isConnected ? trigger.current : newKeyButton.current)?.focus());
  }

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const label = String(fields.get('label') ?? '').trim();
    const algorithm = fields.get('algorithm') as KeyAlgorithm;
    const passphrase = String(fields.get('passphrase') ?? '');
    if (!label) { setFeedback({ text: '请输入密钥名称。', error: true }); return; }
    if (new TextEncoder().encode(passphrase).length > 256) { setFeedback({ text: '密钥口令不能超过 256 字节。', error: true }); return; }
    setBusy(true);
    setFeedback(null);
    try {
      const created = await invoke<GeneratedKey>('keys_generate', { label, options: { algorithm, passphrase: passphrase || null, savePassphrase: !!passphrase && fields.has('savePassphrase') } });
      setKeys((current) => [...current, created]);
      setDrawer({ type: 'key', keyId: created.id });
    } catch (error) { setFeedback({ text: failureMessage(error, '无法生成密钥。'), error: true }); }
    finally { setBusy(false); }
  }

  async function remove(key: GeneratedKey) {
    setBusy(true);
    setFeedback(null);
    try {
      await invoke('keys_delete', { id: key.id });
      setKeys((current) => current.filter(({ id }) => id !== key.id));
      closeDrawer();
    } catch (error) { setFeedback({ text: failureMessage(error, '无法删除此密钥。'), error: true }); }
    finally { setBusy(false); }
  }

  function chooseHost(host: HostProfile) {
    trigger.current?.focus();
    setDrawer(null);
    editHost(host);
  }

  return <section className="vault-workspace vault-tools" aria-labelledby={titleId}>
    <div className="vault-library">
      <div className="workspace-toolbar">
        <button ref={newKeyButton} className="tool-button vault-primary" type="button" disabled={!desktop || loadingKeys || !!loadError} onClick={(event) => {
          trigger.current = event.currentTarget;
          setShowPassphrase(false);
          setHasPassphrase(false);
          setSavePassphrase(false);
          setDrawer({ type: 'generate' });
        }}><Icon name="plus" />生成密钥</button>
        <button className="tool-button" type="button" disabled={!desktop || !hosts.length} onClick={(event) => {
          trigger.current = event.currentTarget;
          setHostChoice(hosts.length === 1 ? hosts[0]!.id : '');
          setDrawer({ type: 'choose' });
        }}><Icon name="plus" />设置私钥</button>
        <SearchBox label="搜索密钥或主机" value={search} change={setSearch} disabled={!desktop} />
      </div>
      <div className="library-content">
        <h1 className="section-title" id={titleId}>SSH 密钥</h1>
        <section className="item-section" aria-label="独立密钥">
          {loadingKeys && <p className="hint" role="status">正在加载密钥…</p>}
          {loadError && <><p className="field-error" role="alert">{loadError}</p><button className="tool-button" type="button" onClick={() => { void loadKeys(); }}>重试读取密钥</button></>}
          {!loadingKeys && !loadError && !visibleKeys.length && <p className="vault-empty">{query ? '没有匹配的独立密钥。' : '还没有独立密钥。生成的私钥只存入系统凭据库。'}</p>}
          <ul className="item-grid">{!loadError && visibleKeys.map((key) => <li key={key.id}>
            <button type="button" className="item-card" aria-pressed={activeKey?.id === key.id} aria-label={`查看独立密钥 ${key.label}`} onClick={(event) => {
              trigger.current = event.currentTarget;
              setDrawer({ type: 'key', keyId: key.id });
            }}><span className="item-icon"><Icon name="key" /></span><span className="item-copy"><strong>{key.label}</strong><small>{keyAlgorithms[key.algorithm]} · {key.fingerprint}</small></span></button>
          </li>)}</ul>
        </section>
        <h2 className="section-title">主机凭据</h2>
        {visible.length > 0 ? <ul className="item-grid" aria-label="配置了私钥认证的主机">
          {visible.map((host) => <li key={host.id}>
            <button className="item-card" type="button" aria-label={`查看 ${host.name} 的私钥引用，${host.hasStoredCredential ? '已保存' : '未保存'}`} aria-pressed={selected?.id === host.id} onClick={(event) => {
              trigger.current = event.currentTarget;
              setDrawer({ type: 'details', hostId: host.id });
            }}>
              <span className="item-icon vault-key"><Icon name="key" /></span>
              <span className="item-copy"><strong>{host.name}</strong><span>{host.hasStoredCredential ? '已保存' : '未保存'} · {host.username}@{addressLabel(host)}</span></span>
            </button>
          </li>)}
        </ul> : <p className="vault-empty">{!desktop ? '请在桌面应用中查看和设置主机私钥。' : !hosts.length ? '还没有主机。请先在主机页添加主机。' : query ? '没有匹配的私钥引用。请更换搜索词。' : '还没有主机使用私钥认证。请选择「设置私钥」，为主机配置私钥。'}</p>}
        <p className="vault-note"><Icon name="lock" />界面只显示公钥及主机凭据的保存状态，不读取或显示私钥。</p>
      </div>
    </div>
    {drawer?.type === 'generate' && <VaultDrawer title="生成 SSH 密钥" close={requestClose} locked={busy}
      action={<button className="button primary small" type="submit" form="generate-key" disabled={busy}>{busy ? '正在保存…' : '保存'}</button>}>
      <form id="generate-key" ref={keyForm} className="vault-drawer-form key-form" onSubmit={event => { void generate(event); }}>
        <div className="drawer-body">
          <fieldset className="drawer-section vault-fields" disabled={busy}>
            <label>名称<input name="label" required maxLength={80} autoFocus placeholder="例如：个人开发密钥" /></label>
            <div><strong id="algorithm-title">密钥类型</strong>
              <div className="segmented" role="radiogroup" aria-labelledby="algorithm-title">
                {Object.entries(keyAlgorithms).map(([value, label]) => <label key={value} title={label}>
                  <input type="radio" name="algorithm" aria-label={label} value={value} defaultChecked={value === 'ed25519'} /><span>{label.split(' ')[0]}</span>
                </label>)}
              </div>
            </div>
          </fieldset>
          <fieldset className="drawer-section vault-fields" disabled={busy}>
            <div className="key-passphrase">
              <label>密钥口令 <span className="vault-optional">可选</span><input name="passphrase" type={showPassphrase ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} maxLength={256} placeholder="设置口令可加密私钥" onChange={event => {
                const filled = event.currentTarget.value.length > 0;
                setHasPassphrase(filled);
                if (!filled) setSavePassphrase(false);
              }} /></label>
              <button type="button" className="icon-button" aria-label={showPassphrase ? '隐藏口令' : '显示口令'} onClick={() => setShowPassphrase(!showPassphrase)}><Icon name="eye" /></button>
            </div>
            <label className="check-control">保存口令<input name="savePassphrase" type="checkbox" role="switch" checked={savePassphrase} disabled={!hasPassphrase} onChange={event => setSavePassphrase(event.currentTarget.checked)} /></label>
            <p className="hint">{savePassphrase ? '口令将与私钥一起存入系统凭据库。' : hasPassphrase ? '每次连接时输入口令。遗忘后无法解锁私钥。' : '不设置口令时，私钥不会使用口令加密。'}</p>
          </fieldset>
          <FeedbackMessage feedback={feedback} />
          <p className="vault-note"><Icon name="lock" />保存后显示公钥和指纹。私钥仅存入本机系统凭据库。</p>
        </div>
      </form>
      <dialog className="host-dialog" ref={discard} aria-labelledby="discard-key-title" onKeyDown={event => event.stopPropagation()}>
        <h2 id="discard-key-title">放弃未保存的更改？</h2>
        <p>尚未生成密钥，放弃后将清除本次输入。</p>
        <div className="dialog-actions">
          <button type="button" className="button secondary" onClick={() => discard.current?.close()}>继续编辑</button>
          <button type="button" className="button destructive" onClick={closeDrawer}>放弃更改</button>
        </div>
      </dialog>
    </VaultDrawer>}
    {activeKey && <VaultDrawer title="独立密钥详情" close={closeDrawer} locked={busy || confirmDelete}>
      <div className="drawer-body">
        <div className="drawer-section key-summary">
          <span className="item-icon"><Icon name="key" /></span>
          <div><h3>{activeKey.label}</h3>
            <p className="hint">{keyAlgorithms[activeKey.algorithm]} · {activeKey.encrypted ? (activeKey.hasSavedPassphrase ? '口令已保存到系统凭据库' : '连接时输入口令') : '未设置口令'}</p>
          </div>
          <code className="fingerprint" aria-label="密钥指纹">{activeKey.fingerprint}</code>
        </div>
        <div className="drawer-section key-public">
          <h3>OpenSSH 公钥</h3>
          <pre className="public-key" aria-label="OpenSSH 公钥" tabIndex={0}>{activeKey.publicKey}</pre>
          <p className="hint">将公钥添加到你管理的服务器后，可在主机详情中选用。已绑定主机保存独立的凭据副本。</p>
        </div>
        <FeedbackMessage feedback={feedback} />
        {confirmDelete && <div className="notice danger"><p>删除这把独立密钥？服务器上的公钥和已绑定主机的凭据副本不会被移除。</p>
          <div className="notice-actions">
            <button className="button secondary" type="button" disabled={busy} onClick={() => { setConfirmDelete(false); setFeedback(null); }}>保留密钥</button>
            <button className="button destructive" type="button" disabled={busy} onClick={() => { void remove(activeKey); }}>确认删除密钥</button>
          </div>
        </div>}
      </div>
      <footer className="drawer-footer">
        <button className="tool-button vault-danger" type="button" disabled={busy || confirmDelete} onClick={() => setConfirmDelete(true)}>删除密钥</button>
        <button className="tool-button vault-primary vault-cancel" type="button" disabled={busy || confirmDelete} onClick={() => {
          void navigator.clipboard?.writeText(activeKey.publicKey).then(() => setFeedback({ text: '已复制公钥。' }),
            () => setFeedback({ text: '无法访问剪贴板，请手动复制公钥。', error: true }));
          if (!navigator.clipboard) setFeedback({ text: '无法访问剪贴板，请手动复制公钥。', error: true });
        }}><Icon name="copy" />复制公钥</button>
      </footer>
    </VaultDrawer>}
    {desktop && drawer?.type === 'choose' && <VaultDrawer title="设置主机私钥" close={closeDrawer}>
      <form className="vault-drawer-form" onSubmit={(event) => {
        event.preventDefault();
        if (chosen) chooseHost(chosen);
      }}>
        <div className="drawer-body">
          <div className="drawer-section vault-fields">
            <label>主机<select required autoFocus value={chosen?.id ?? ''} onChange={(event) => setHostChoice(event.target.value)}>
              <option value="" disabled>选择主机</option>
              {hosts.map((host) => <option key={host.id} value={host.id}>{host.name} · {host.username}@{addressLabel(host)}</option>)}
            </select></label>
            <p className="vault-note">选择主机后，在主机编辑器中选用私钥认证，并将新凭据保存到系统凭据库。</p>
          </div>
        </div>
        <footer className="drawer-footer">
          <button className="tool-button vault-cancel" type="button" onClick={closeDrawer}>取消</button>
          <button className="tool-button vault-primary" type="submit" disabled={!chosen}>编辑主机</button>
        </footer>
      </form>
    </VaultDrawer>}
    {selected && <VaultDrawer title="私钥引用" close={closeDrawer}>
      <div className="drawer-body">
        <div className="drawer-section vault-key-detail">
          <span className="item-icon vault-key"><Icon name="key" /></span><strong>{selected.name}</strong>
        </div>
        <dl className="drawer-section vault-details">
          <div><dt>连接身份</dt><dd>{selected.username}@{addressLabel(selected)}</dd></div>
          <div><dt>认证方式</dt><dd>SSH 私钥</dd></div>
          <div><dt>保存状态</dt><dd>{selected.hasStoredCredential ? '已保存到系统凭据库' : '未保存，连接时需自行提供'}</dd></div>
        </dl>
      </div>
      <footer className="drawer-footer">
        <button className="tool-button vault-primary vault-cancel" type="button" autoFocus onClick={() => chooseHost(selected)}>{selected.hasStoredCredential ? '编辑主机以替换私钥' : '编辑主机以保存私钥'}</button>
      </footer>
    </VaultDrawer>}
  </section>;
}

export function TerminalSnippets({ snippets, onManage, onInsert }: { snippets: Snippet[]; onManage: () => void; onInsert?: (command: string) => void }) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState('');
  const titleId = useId();
  const query = search.trim().toLowerCase();
  const groups = snippetGroups(snippets);
  const activeGroup = groups.find(([name]) => name === group);
  const entries = query ? snippets.filter(({ name, command, group }) => `${name} ${group} ${command}`.toLowerCase().includes(query))
    : activeGroup?.[1] ?? groups.find(([name]) => !name)?.[1] ?? [];
  return <section className="terminal-snippets" aria-labelledby={titleId}>
    <header className="terminal-snippets-header">
      <h2 id={titleId}><button className="tool-button" type="button" onClick={onManage}><Icon name="snippet" />管理片段</button></h2>
      <button className="icon-button" type="button" aria-label="搜索命令片段" title="搜索命令片段" aria-expanded={searching} onClick={() => {
        setSearching((value) => !value);
        setSearch('');
      }}><Icon name="search" size={19} /></button>
    </header>
    <div className="terminal-snippets-content">
      {searching && <input className="terminal-snippet-search" type="search" aria-label="搜索侧栏片段" placeholder="搜索片段" autoFocus value={search} onChange={(event) => setSearch(event.target.value)} />}
      <FeedbackMessage feedback={feedback} />
      {!groups.length && <p className="vault-empty">还没有可复制的片段。请在片段库中新建。</p>}
      {!query && (activeGroup ? <div className="terminal-breadcrumb"><button type="button" onClick={() => setGroup(null)}>全部片段</button><Icon name="chevronRight" size={12} />{activeGroup[0]}</div>
        : groups.filter(([name]) => name).map(([name, items]) => <button className="terminal-group-button" type="button" key={name} onClick={() => setGroup(name)}>
          <span>{name}</span><small>{items.length} 个片段</small><Icon name="chevronRight" size={14} />
        </button>))}
      {query && !entries.length && <p className="hint">没有匹配的片段。</p>}
      {entries.length > 0 && onInsert && <p className="hint">双击或按 Enter 填入当前终端，不附加回车。多行片段先预览。</p>}
      {entries.length > 0 && <ul className="terminal-snippet-list">
        {entries.map((snippet) => <li key={snippet.id}>
          <button type="button" className="item-copy" disabled={!onInsert} aria-label={`填入片段 ${snippet.name}`} title="双击填入终端，不附加回车"
            onKeyDown={event => { if (event.repeat) event.preventDefault(); }}
            onClick={event => { if (event.detail === 0) onInsert?.(snippet.command); }} onDoubleClick={() => onInsert?.(snippet.command)}>
            <strong>{snippet.name}</strong><code>{commandPreview(snippet.command)}</code>
          </button>
          <button className="icon-button" type="button" aria-label={`复制 ${snippet.name} 的命令`} title="复制命令，不执行" onClick={() => { void copyCommand(snippet, setFeedback); }}><Icon name="copy" /></button>
        </li>)}
      </ul>}
    </div>
  </section>;
}
