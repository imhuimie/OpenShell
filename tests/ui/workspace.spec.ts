import { expect, test, type Page } from '@playwright/test';

const host = { id: 'saved-host', name: '杭州生产服务区 · 长名称主机', host: 'shell.example.test', port: 2222, username: 'operator', authMethod: 'password', hasStoredCredential: true };
const fingerprint = 'SHA256:fixture-fingerprint';
const files = ['01-completed.txt', '02-check-target.txt', '03-retry.txt'];

type Call = { command: string; args: { id?: string; request?: { type?: string; id?: string; jumpHostId?: string; jumpSessionId?: string; hostId: string; confirmedFingerprint: string | null }; name?: string; conflict?: string } };

async function start(page: Page, scenario: 'loadFailure' | 'trust' | 'switch' | 'queue' | 'library' | 'authFailure' | 'interrupted' | 'changedKey' | 'exit') {
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript(({ host, fingerprint, files, scenario }) => {
    const profiles = new Map((scenario === 'library' ? [
      { ...host, group: '生产环境', tags: ['服务'] },
      { ...host, name: '数据仓库', host: 'db.example.test', id: 'database', group: '生产环境', tags: ['数据'] },
      { ...host, name: '测试节点', host: 'test.example.test', id: 'test', group: '开发环境', tags: ['服务'] },
    ] : [host]).map(profile => [profile.id, profile]));
    type Channel = { id: number };
    type Args = { id: string; localPort: number; remotePort: number; name: string; conflict: string; path: string; request: { hostId?: string; proxy?: unknown; jumpSessionId?: string; confirmedFingerprint: string | null }; onEvent: Channel };
    const calls: Call[] = [];
    const rules = new Map<string, { localPort: number; remotePort: number; failures: number }[]>();
    const callbacks = new Map<number, (data: unknown) => void>();
    let nextCallback = 0;
    let retries = 0;
    const directory = (path: string, names: string[] = []) => ({
      path, parent: null, truncated: false,
      entries: names.map((name) => ({ name, kind: 'file', size: 32, modified: null })),
    });
    const channels: ((message: unknown) => void)[] = [];
    const faults: unknown[] = [];
    Object.assign(window, { channels, faults, openshellCalls: calls, isTauri: true, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback(callback: (data: unknown) => void) { callbacks.set(++nextCallback, callback); return nextCallback; },
      unregisterCallback(id: number) { callbacks.delete(id); },
      async invoke(command: string, args: Args) {
        calls.push({ command, args });
        switch (command) {
          case 'hosts_list':
            if (scenario === 'loadFailure' && calls.filter(call => call.command === command).length === 1) throw '读取失败';
            return Array.from(profiles.values());
          case 'session_logs_list': return [{ id: 'log1', username: 'ops', host: 'log.test', port: 22, startedAt: 1234, sizeBytes: 100, active: false }];
          case 'session_logs_read': return '测试日志内容';
          case 'session_logs_delete': return;
          case 'keys_list': case 'known_hosts_list': return [];
          case 'keys_generate': {
            const { label, options } = args as unknown as { label: string; options: { algorithm: string; passphrase: string | null; savePassphrase: boolean } };
            if (label === '重名') throw new Error('密钥名称已存在');
            return { id: 'key-test', label, algorithm: options.algorithm, encrypted: !!options.passphrase, hasSavedPassphrase: options.savePassphrase,
              fingerprint, publicKey: `ssh-rsa ${'A'.repeat(380)} fixture` };
          }
          case 'diagnostic_run': return { status: 'replied', sampledAtMs: Date.now(), rttsMs: [11, 13], rttUpperBoundsMs: [], lossPercent: 0, target: host };
          case 'monitor_collect': {
            if (scenario !== 'library') throw '测试环境未提供采样数据';
            const request = args.request as unknown as { type: string };
            const tick = calls.filter(c => c.command === command).length;
            const base = { sampled_at_unix_seconds: 100 + tick, uptime_millis: tick * 1000 };
            if (request.type === 'processes') return { ...base, type: 'processes', clock_ticks_per_second: 100, entries: [
              { name: 'worker', pid: 1, start_time_ticks: 10, username: 'test', state: 'R', cpu_percent: 10, rss_bytes: 100, cpu_ticks: 20 },
              { name: 'database', pid: 2, start_time_ticks: 20, username: 'test', state: 'S', cpu_percent: 5, rss_bytes: 200, cpu_ticks: 10 },
            ] };
            const traffic = { bytes: tick * 1024, packets: tick, errors: 0, dropped: 0 };
            if (request.type === 'interfaces') return { ...base, type: 'interfaces', interfaces: [{ name: 'eth0', rx: traffic, tx: traffic }] };
            return { ...base, type: 'overview', cpu_cores: [
              { id: 0, times: { user: tick, idle: tick } }, { id: 3, times: { user: 0, idle: tick * 2 } },
            ], cpu_total: { user: tick, idle: tick * 3 },
              ...(request.type === 'inventory' ? { os_name: 'Fixture Linux', kernel: '6.1', filesystems: [{ mount: '/data', total_bytes: 4096, available_bytes: 1024 }] } : {}),
              memory: { total_bytes: 1024, available_bytes: 256, swap_total_bytes: 1024, swap_free_bytes: 512 },
              root_filesystem: { total_bytes: 1073741824, available_bytes: 0 }, load: { one: 1, five: 2, fifteen: 3 } };
          }
          case 'monitor_cancel': return;
          case 'hosts_delete': profiles.delete(args.id); return { cleanupPending: false };
          case 'hosts_save': {
            const request = args.request as unknown as Omit<typeof host, 'id'> & { id: string | null; proxyPassword?: string; clearProxy?: boolean; credential: { type: string } };
            const { credential, proxyPassword, clearProxy, ...fields } = request;
            const profile = { ...fields, id: fields.id ?? 'created', hasStoredCredential: credential.type !== 'clear' };
            profiles.set(profile.id, profile);
            return { profile, cleanupPending: false };
          }
          case 'local_start': {
            const emit = callbacks.get(args.onEvent.id)!;
            let index = 0;
            const send = (message: unknown) => emit({ index: index++, message });
            channels.push(send);
            send({ type: 'output', sequence: 1, bytes: Array.from(new TextEncoder().encode('本地测试输出')) });
            return;
          }
          case 'local_ack': case 'local_input': case 'local_resize': case 'local_close': return;
          case 'ssh_connect':
          case 'ssh_connect_saved': {
            const emit = callbacks.get(args.onEvent.id)!;
            const fault = faults.shift();
            let index = fault ? 1 : 2;
            channels.push(message => emit({ index: index++, message }));
            if (fault) {
              emit({ index: 0, message: fault });
              return;
            }
            if (scenario === 'library' && (args.request.jumpSessionId || args.request.proxy) && !args.request.confirmedFingerprint) {
              emit({ index: 0, message: { type: 'progress', stage: args.request.proxy ? 'connectTcp' : 'openJumpChannel' } });
              emit({ index: 1, message: { type: 'progress', stage: 'handshake' } });
              emit({ index: 2, message: { type: 'unknownHost', fingerprint } });
              return;
            }
            if (calls.filter(call => call.command === 'ssh_connect_saved').length === 1) {
              if (scenario === 'authFailure') {
                ['connectTcp', 'handshake', 'authenticate'].forEach((stage, index) => emit({ index, message: { type: 'progress', stage } }));
                emit({ index: 3, message: { type: 'error', message: '拒绝登录' } });
                return;
              }
              if (scenario === 'changedKey') {
                emit({ index: 0, message: { type: 'progress', stage: 'handshake' } });
                emit({ index: 1, message: { type: 'hostKeyChanged', expected: 'old-key', actual: 'new-key' } });
                return;
              }
              if (scenario === 'interrupted' || scenario === 'exit') {
                emit({ index: 0, message: { type: 'ready' } });
                emit({ index: 1, message: scenario === 'exit' ? { type: 'closed', code: 23 } : { type: 'error', message: '会话中断' } });
                return;
              }
            }
            if (scenario === 'library' && args.request.hostId === 'test' && !args.request.jumpSessionId) {
              emit({ index: 0, message: { type: 'error', message: '测试连接被拒绝' } });
              return;
            }
            emit({ index: 0, message: { type: 'ready' } });
            const bytes = Array.from(new TextEncoder().encode('首行 [日志]\r\n普通输出\r\n末行 [日志]\r\n'));
            emit({ index: 1, message: { type: 'output', sequence: 1, bytes } });
            return;
          }
          case 'forward_list': return rules.get(args.id) ?? [];
          case 'forward_start': {
            if (args.localPort === 9090) throw '本机端口已被占用，请更换端口。';
            const entry = { localPort: args.localPort, remotePort: args.remotePort, failures: 0 };
            rules.set(args.id, [...(rules.get(args.id) ?? []), entry]);
            return;
          }
          case 'forward_stop': rules.set(args.id, (rules.get(args.id) ?? []).filter((rule) => rule.localPort !== args.localPort)); return;
          case 'ssh_ack': return;
          case 'ssh_resize': case 'ssh_input': case 'ssh_close': case 'sftp_watch_drops': case 'sftp_disconnect': case 'sftp_local_close': return;
          case 'sftp_connect':
            if ((scenario === 'trust' || args.request.jumpSessionId || args.request.proxy) && args.request.confirmedFingerprint !== fingerprint) return { type: 'unknownHost', fingerprint };
            return { type: 'ready', directory: directory('/remote/workspace') };
          case 'sftp_local_choose': return { id: 'local-root', directory: directory('/local', files) };
          case 'sftp_list': return directory(args.path);
          case 'sftp_copy':
            if (args.name === files[0]) return { type: 'saved', name: args.name };
            if (args.name === files[1]) throw '远端发布应答未收到。';
            if (retries++ === 0) return { type: 'disconnected', sourceClosed: false, targetClosed: true, retryable: true, message: '远程文件未发布，临时文件已清理。' };
            return { type: 'conflict', name: args.name, canReplace: true };
          default: throw new Error(`Unhandled IPC: ${command}`);
        }
      },
    } });
  }, { host, fingerprint, files, scenario });
  await page.goto('/');
  return errors;
}

function calls(page: Page, command: string) {
  return page.evaluate((command) => (window as unknown as { openshellCalls: Call[] }).openshellCalls.filter((call) => call.command === command), command);
}

test('密钥抽屉保护草稿，右上角保存后只展示公钥和指纹', async ({ page }) => {
  await start(page, 'library');
  await page.getByRole('button', { name: '密钥库' }).click();
  const generate = page.getByRole('button', { name: '生成密钥', exact: true });
  await generate.click();
  const drawer = page.getByRole('complementary', { name: '生成 SSH 密钥' });
  const save = drawer.locator('header').getByRole('button', { name: '保存', exact: true });
  const name = drawer.getByLabel('名称');
  const passphrase = drawer.getByLabel(/密钥口令/);
  const toggle = drawer.getByRole('switch');
  await expect(save).toBeInViewport();
  await expect(drawer.getByRole('radio', { name: 'Ed25519' })).toBeChecked();
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveCSS('width', '36px');
  await name.fill('重名');
  await drawer.getByText('RSA', { exact: true }).click();
  await passphrase.fill('fixture');
  await toggle.check();
  await passphrase.press('Escape');
  await page.getByRole('button', { name: '继续编辑' }).click();
  await expect(toggle).toBeChecked();
  expect(await calls(page, 'keys_generate')).toHaveLength(0);
  await save.click();
  await expect(drawer.getByRole('alert')).toHaveText('密钥名称已存在');
  await name.fill('测试密钥');
  await passphrase.fill('');
  await expect(toggle).not.toBeChecked();
  await save.click();
  const key = page.getByLabel('OpenSSH 公钥');
  await expect(key).toContainText('ssh-rsa');
  await expect(page.getByText(fingerprint, { exact: true })).toBeVisible();
  expect((await calls(page, 'keys_generate')).map(c => c.args)).toEqual([
    { label: '重名', options: { algorithm: 'rsa2048', passphrase: 'fixture', savePassphrase: true } },
    { label: '测试密钥', options: { algorithm: 'rsa2048', passphrase: null, savePassphrase: false } },
  ]);
  await expect(page.getByRole('button', { name: '复制公钥' })).toBeInViewport();
  await expect(passphrase).toHaveCount(0);
  await page.getByLabel('关闭独立密钥详情面板').click();
  await generate.click();
  await name.fill('未保存');
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await page.getByRole('button', { name: '放弃更改' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(generate).toBeVisible();
  expect(await calls(page, 'keys_generate')).toHaveLength(2);
});

test('命令面板按名称打开片段、模板与新建主机，不自动执行或连接', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('openshell.snippets', JSON.stringify([{ id: 'a', name: '检查磁盘', group: '运维', command: 'df -h\npwd' }]));
    localStorage.setItem('openshell.splitTemplates', JSON.stringify(['默认布局', '夜间布局'].map(name => ({ name, axis: 'row', ratio: 50, slots: [{ hostId: 'a' }, { hostId: 'b' }] }))));
  });
  await start(page, 'library');
  async function choose(query: string) {
    await page.getByRole('button', { name: '命令面板', exact: true }).click();
    const input = page.getByRole('combobox', { name: '搜索命令、标签和主机' });
    await input.fill(query);
    await input.press('Enter');
  }
  await choose('检查磁盘');
  await expect(page.getByRole('complementary', { name: '编辑片段' }).locator('textarea')).toHaveValue('df -h\npwd');
  await page.getByLabel('关闭编辑片段面板').click();
  await choose('夜间布局');
  await expect(page.getByRole('dialog').locator('h3').first()).toContainText('夜间布局');
  await page.getByLabel('关闭工作区模板').click();
  await choose('新建主机');
  await expect(page.getByRole('complementary', { name: '新建主机' })).toBeVisible();
  expect(await calls(page, 'ssh_connect')).toHaveLength(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
});

async function openSettings(page: Page) {
  await page.getByRole('button', { name: '应用菜单' }).click();
  await page.getByRole('menuitem', { name: '应用设置' }).click();
}

async function selectHost(page: Page) {
  await page.getByRole('button', { name: `主机 ${host.name}`, exact: true }).press('Enter');
  const actions = page.getByRole('group', { name: `${host.name} 的连接操作` });
  await expect(actions.getByRole('button', { name: '连接终端' })).toBeFocused();
  await expect(actions.getByRole('button', { name: '打开 SFTP' })).toBeInViewport({ ratio: 1 });
  return actions;
}

async function chooseLocal(page: Page, side: '左' | '右') {
  await page.getByRole('button', { name: `选择${side}侧位置` }).click();
  await page.getByRole('button', { name: '选择本地文件夹' }).click();
  await expect(page.getByRole('grid').filter({ hasText: files[0] })).toBeVisible();
}

test('本机日志书签与备注可搜索，删除日志时一并清除', async ({ page }) => {
  const errors = await start(page, 'switch');
  const open = () => page.getByRole('button', { name: '会话日志', exact: true }).click();
  await open();
  await page.getByText('ops@log.test').click();
  await page.getByLabel('日志书签').check();
  await page.getByLabel('日志备注').fill('升级复核');
  await page.reload();
  await open();
  await page.getByLabel('搜索会话日志').fill('升级复核');
  await page.getByText('ops@log.test', { exact: false }).click();
  await expect(page.getByLabel('日志书签')).toBeChecked();
  await expect(page.getByLabel('日志备注')).toHaveValue('升级复核');
  await page.getByText('删除日志', { exact: true }).click();
  await page.getByText('确认删除日志').click();
  await expect(page.getByText('没有匹配的日志')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('openshell.logNotes'))).toBe('[]');
  expect(errors).toEqual([]);
});

async function advancedSettings(page: Page) {
  await selectHost(page);
  await page.getByRole('button', { name: '编辑主机', exact: true }).click();
  const drawer = page.locator('.host-editor');
  await drawer.getByText('高级设置', { exact: true }).click();
  return {
    timeout: drawer.getByLabel('SSH 连接超时'),
    keepalive: drawer.getByLabel('SSH 保活间隔'), directory: drawer.getByLabel('SFTP 默认目录'),
    save: drawer.getByRole('button', { name: '保存', exact: true }),
    connect: drawer.getByRole('button', { name: '连接', exact: true }),
  };
}

test('SSH 超时独立覆盖全局，重连沿用，恢复继承后使用全局值', async ({ page }) => {
  const errors = await start(page, 'switch');
  await openSettings(page);
  await page.getByRole('dialog').getByRole('button', { name: '连接', exact: true }).click();
  const global = page.getByLabel('SSH 连接超时');
  await expect(global).toHaveValue('standard');
  await global.selectOption('extended');
  await page.keyboard.press('Escape');
  const first = await advancedSettings(page);
  await expect(first.timeout).toHaveValue('inherit');
  await first.timeout.selectOption('short');
  await first.connect.click();
  await page.getByRole('button', { name: '会话详情' }).click();
  await page.getByText('断开连接').click();
  await page.getByText('用已存凭据重连').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(2);
  for (const session of sessions) expect(session.args.request).toMatchObject({ setupTimeout: 'short', keepalive: 'standard' });
  await page.reload();
  const again = await advancedSettings(page);
  await expect(again.timeout).toHaveValue('short');
  await again.timeout.selectOption('inherit');
  await again.connect.click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[0].args.request).toMatchObject({ setupTimeout: 'extended' });
  expect(errors).toEqual([]);
});

test('主机保活覆盖全局、隔离其他主机，恢复继承后使用全局设置', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.evaluate(() => localStorage.setItem('openshell.keepalive', 'long'));
  const first = await advancedSettings(page);
  await expect(first.keepalive).toHaveValue('inherit');
  await first.keepalive.selectOption('off');
  await first.connect.click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[0].args.request).toMatchObject({ keepalive: 'off' });
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: '主机 数据仓库' }).dblclick();
  await expect(page.getByRole('tab', { name: '数据仓库，已连接' })).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[1].args.request).toMatchObject({ keepalive: 'long' });
  await page.reload();
  const again = await advancedSettings(page);
  await expect(again.keepalive).toHaveValue('off');
  await again.keepalive.selectOption('inherit');
  await again.connect.click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[0].args.request).toMatchObject({ keepalive: 'long' });
  expect(errors).toEqual([]);
});

test('高级设置拒绝相对路径，默认目录可由 SFTP 读取且不随身份改变', async ({ page }) => {
  const errors = await start(page, 'switch');
  const first = await advancedSettings(page);
  await first.directory.fill('var/log');
  await first.save.click();
  await expect(page.getByRole('alert')).toContainText('绝对路径');
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  await first.directory.fill('/srv/site data');
  await first.save.click();
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  await page.getByRole('button', { name: '连接 SFTP' }).click();
  await page.getByRole('button', { name: '输入路径' }).click();
  await expect(page.getByRole('textbox', { name: /侧路径/ })).toHaveValue('/srv/site data');
  await page.reload();
  const again = await advancedSettings(page);
  await expect(again.directory).toHaveValue('/srv/site data');
  await page.locator('.host-editor').getByPlaceholder('SSH 用户名').fill('other');
  await expect(again.directory).toHaveValue('');
  await page.locator('.host-editor').getByPlaceholder('SSH 用户名').fill(host.username);
  await expect(again.directory).toHaveValue('/srv/site data');
  await again.directory.fill('');
  await again.save.click();
  await expect(page.locator('.host-editor')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('openshell.sftp.home.saved-host'))).toBeNull();
  expect(errors).toEqual([]);
});

test('SFTP 默认目录仅沿用原跳板路径，改为直连时不泄露旧目录', async ({ page }) => {
  const errors = await start(page, 'library');
  const editor = page.locator('.host-editor');
  const route = editor.getByLabel('保存 SSH 跳板');
  const directory = editor.getByLabel('SFTP 默认目录');
  const edit = async () => {
    await page.getByRole('button', { name: '主机 数据仓库' }).press('Shift+F10');
    await page.getByRole('menuitem', { name: '编辑主机' }).click();
    await editor.getByText('高级设置').click();
    await expect(directory).toBeEnabled();
  };
  await edit();
  await route.selectOption(host.id);
  await directory.fill('/internal-only');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await edit();
  await expect(directory).toHaveValue('/internal-only');
  await route.selectOption('test');
  await expect(directory).toHaveValue('');
  await route.selectOption(host.id);
  await expect(directory).toHaveValue('/internal-only');
  await route.selectOption('');
  await expect(directory).toHaveValue('');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  await page.getByRole('button', { name: '连接 SFTP' }).click();
  await expect(page.getByRole('grid')).toBeVisible();
  expect((await calls(page, 'sftp_list')).some(call => call.args.path === '/internal-only')).toBe(false);
  expect(errors).toEqual([]);
});

test('高级偏好写入失败明确提示档案已保存且不自动连接', async ({ page }) => {
  const errors = await start(page, 'switch');
  const { keepalive, connect } = await advancedSettings(page);
  await keepalive.selectOption('short');
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
  await connect.click();
  await expect(page.getByText(/主机已保存。.*未能保存SSH 保活间隔.*未发起连接/)).toBeVisible();
  expect(await calls(page, 'hosts_save')).toHaveLength(1);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('远端默认目录按主机恢复，保留原主目录入口', async ({ page }) => {
  const errors = await start(page, 'switch');
  const open = async () => {
    await (await selectHost(page)).getByRole('button', { name: '打开 SFTP' }).click();
    await page.getByRole('button', { name: '连接 SFTP' }).click();
    await page.getByRole('button', { name: '输入路径' }).click();
  };
  await open();
  const input = page.getByRole('textbox', { name: /侧路径/ });
  await input.fill('/var/log');
  await input.press('Enter');
  await page.getByLabel('更多文件操作').click();
  await page.getByText('设为默认目录').click();
  await expect(page.getByText(/已在本机保存默认目录/)).toBeVisible();
  await page.reload();
  await open();
  await expect(input).toHaveValue('/var/log');
  await page.getByLabel('更多文件操作').click();
  await page.getByRole('menuitem', { name: '主目录', exact: true }).click();
  await expect(input).toHaveValue('/remote/workspace');
  await page.getByLabel('更多文件操作').click();
  await page.getByText('恢复默认主目录').click();
  await expect(page.getByText('已恢复默认主目录。')).toBeVisible();
  expect(errors).toEqual([]);
});

test('认证失败显示实际阶段和耗时，重试不继承会话日志授权', async ({ page }) => {
  const errors = await start(page, 'authFailure');
  await page.getByRole('button', { name: `主机 ${host.name}`, exact: true }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '连接选项' }).click();
  await page.getByLabel('保存本次会话输出').check();
  await page.locator('.connection').getByRole('button', { name: '连接', exact: true }).click();
  const progress = page.getByRole('region', { name: 'SSH 连接进度' });
  await expect(progress.getByRole('status')).toHaveText('验证登录凭据失败');
  await expect(progress.getByRole('alert')).toContainText('请核对用户名');
  await expect(progress.getByRole('alert')).toContainText('拒绝登录');
  await progress.getByText('显示日志').click();
  const steps = progress.getByRole('listitem');
  await expect(steps).toHaveCount(4);
  await expect(steps.last()).toContainText(/\d+ ms · 连接出错/);
  await expect(progress.getByText('解析主机地址')).toHaveCount(0);
  await progress.getByText('重新连接').click();
  await expect(page.getByLabel('保存本次会话输出')).not.toBeChecked();
  await page.getByText('重试连接', { exact: true }).click();
  await page.getByRole('button', { name: '会话详情' }).click();
  await expect(page.getByText(/第 2 次连接 · 建立耗时 \d+ ms/)).toBeVisible();
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions[0].args.request).toMatchObject({ recordLog: true });
  expect(sessions[1].args.request).toMatchObject({ recordLog: false });
  expect(errors).toEqual([]);
});

test('指纹变更不显示通用握手建议或信任按钮', async ({ page }) => {
  const errors = await start(page, 'changedKey');
  await (await selectHost(page)).getByText('连接终端').click();
  const progress = page.getByRole('region', { name: 'SSH 连接进度' });
  await expect(progress.getByRole('status')).toHaveText('主机密钥已变更');
  await expect(progress.getByRole('alert')).toContainText('old-key');
  await expect(progress.getByRole('alert')).toContainText('new-key');
  await expect(progress.getByText('信任并重新连接')).toHaveCount(0);
  await expect(progress.getByText(/确认目标端口/)).toHaveCount(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  expect(errors).toEqual([]);
});

for (const scenario of ['interrupted', 'exit'] as const) test(`就绪后区分中断与退出并手动重连 ${scenario}`, async ({ page }) => {
  const errors = await start(page, scenario);
  await (await selectHost(page)).getByText('连接终端').click();
  if (scenario === 'exit') await expect(page.getByText(/退出码 23/)).toBeVisible();
  else await expect(page.getByRole('alert')).toContainText('请先核对上次操作是否完成');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  await page.getByText('用已存凭据重连').click();
  await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  await expect(page.getByText(/退出码 23|请先核对上次操作是否完成/)).toHaveCount(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

const networkFailure = { type: 'error', message: '传输已中断', retryable: true };

async function interrupt(page: Page, channel = 0, event: object = networkFailure, faults: object[] = []) {
  await page.evaluate(({ channel, event, faults }) => {
    const mock = window as unknown as { channels: ((event: object) => void)[]; faults: object[] };
    mock.faults.push(...faults);
    mock.channels[channel]!(event);
  }, { channel, event, faults });
}

test('自动重连默认关闭，恢复时换会话、不重放旧输入并忽略迟到事件', async ({ page }) => {
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const toggle = page.getByRole('button', { name: '自动重连', exact: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await interrupt(page);
  await expect(page.getByText('用已存凭据重连')).toBeVisible();
  await page.getByText('用已存凭据重连').click();
  await toggle.click();
  await page.getByLabel('SSH 终端输入').press('x');
  await expect.poll(async () => (await calls(page, 'ssh_input')).length).toBe(1);
  await interrupt(page, 1);
  await expect(page.getByText(/秒后重连/)).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await interrupt(page, 1);
  await page.getByRole('button', { name: '会话详情' }).click();
  await expect(page.getByText(/在线时长/)).toBeVisible();
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(3);
  expect(new Set(sessions.map(s => s.args.id)).size).toBe(3);
  expect(sessions[2].args.request).toMatchObject({ recordLog: false, confirmedFingerprint: null, auth: null });
  expect(await calls(page, 'ssh_input')).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('重连倒计时关闭标签不会留后台任务，重新打开不继承授权', async ({ page }) => {
  await page.clock.install();
  await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const toggle = page.getByRole('button', { name: '自动重连', exact: true });
  await toggle.click();
  await interrupt(page);
  await page.getByRole('tab', { name: /等待重连/ }).press('Delete');
  await expect(page.getByRole('tab', { name: /等待重连/ })).toHaveCount(0);
  await page.clock.fastForward(60_000);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
});

test('多次网络失败有重试上限，取消后不再建连', async ({ page }) => {
  await page.clock.install();
  await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const toggle = page.getByRole('button', { name: '自动重连', exact: true });
  await toggle.click();
  await interrupt(page);
  await page.getByText('取消重连').click();
  await page.clock.fastForward(40_000);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  await page.getByText('用已存凭据重连').click();
  await toggle.click();
  await interrupt(page, 1, networkFailure, Array(5).fill(networkFailure));
  for (let n = 1; n <= 5; n++) {
    await expect(page.getByText(new RegExp(`秒后重连.*${n}/5`))).toBeVisible();
    await page.getByText('立即重连').click();
  }
  await expect(page.getByText(/自动重连已停止/)).toBeVisible();
  await page.clock.fastForward(60_000);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(7);
});

test('短暂恢复不重置重试预算，稳定后重置，未知指纹必须人工核验', async ({ page }) => {
  await page.clock.install();
  await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const toggle = page.getByRole('button', { name: '自动重连', exact: true });
  await toggle.click();
  for (const channel of [0, 1]) {
    await interrupt(page, channel);
    await expect(page.getByText(new RegExp(`秒后重连.*${channel + 1}/5`))).toBeVisible();
    await page.getByText('立即重连').click();
    await expect(toggle).toBeVisible();
  }
  await page.clock.fastForward(31_000);
  await interrupt(page, 2, networkFailure, [{ type: 'unknownHost', fingerprint }]);
  await expect(page.getByText(/秒后重连.*1\/5/)).toBeVisible();
  await page.getByText('立即重连').click();
  await expect(page.getByRole('button', { name: '信任并重新连接' })).toBeVisible();
  await page.clock.fastForward(60_000);
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(4);
  expect(sessions.every(s => s.args.request?.confirmedFingerprint === null)).toBe(true);
});

test('自动重连遇指纹变更、安全错误或远程退出不再尝试', async ({ page }) => {
  await page.clock.install();
  await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const toggle = page.getByRole('button', { name: '自动重连', exact: true });
  await toggle.click();
  await interrupt(page, 0, { type: 'closed', code: 0 });
  await page.getByText('用已存凭据重连').click();
  await toggle.click();
  await interrupt(page, 1, { type: 'error', message: '网络中断', retryable: false });
  await page.getByText('用已存凭据重连').click();
  await toggle.click();
  await interrupt(page, 2, networkFailure, [{ type: 'hostKeyChanged', expected: 'old-key', actual: 'new-key' }]);
  await page.getByText('立即重连').click();
  await expect(page.getByRole('heading', { name: '连接已阻止' })).toBeVisible();
  await page.clock.fastForward(60_000);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(4);
});

async function recordKey(page: Page, label: string, key: string) {
  const button = page.getByRole('button', { name: `录制${label}`, exact: true });
  await button.click();
  await button.press(key);
}

test('快捷键录制、冲突、搜索、单项和全部还原，兼容原命令面板偏好', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('openshell.commandKey', 'J'));
  const errors = await start(page, 'switch');
  await openSettings(page);
  await page.getByText('快捷键', { exact: true }).click();
  await expect(page.getByLabel('命令面板快捷键')).toHaveValue('J');
  await recordKey(page, '查找当前终端', 'Control+Shift+j');
  await expect(page.getByRole('alert')).toContainText('命令面板');
  await recordKey(page, '查找当前终端', 'Control+c');
  await expect(page.getByRole('alert')).toContainText('修饰键');
  await recordKey(page, '查找当前终端', 'Escape');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByLabel('搜索快捷键').fill('查找当前');
  await expect(page.getByLabel('录制关闭当前终端')).toHaveCount(0);
  await recordKey(page, '查找当前终端', 'Control+Shift+u');
  await expect(page.getByLabel('录制查找当前终端')).toHaveText('Ctrl + Shift + U');
  await page.getByLabel('恢复查找当前终端默认').click();
  await expect(page.getByLabel('录制查找当前终端')).toHaveText('Ctrl + Shift + F');
  await page.getByText('全部恢复默认').click();
  await page.getByText('确认恢复').click();
  await page.reload();
  await expect(page.getByRole('button', { name: '命令面板', exact: true })).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+P');
  expect(errors).toEqual([]);
});

test('自定义终端快捷键隔离 SSH 输入、编辑框、分屏及关闭确认', async ({ page }) => {
  const errors = await start(page, 'switch');
  await openSettings(page);
  await page.getByText('快捷键', { exact: true }).click();
  for (const [label, key] of [['查找当前终端','u'], ['清空滚动缓冲','l'], ['放大字号','b'], ['关闭当前终端','h'], ['下一个终端','g'], ['与下一终端左右分屏','d'], ['退出分屏','e'], ['工作区模板','y'], ['新建临时连接','o']] as const) {
    await recordKey(page, label, `Control+Shift+${key}`);
  }
  await page.reload();
  const search = page.getByLabel('查找主机或输入 SSH 地址');
  await search.press('Control+Shift+o');
  await expect(page.getByRole('complementary', { name: '新建 SSH 连接' })).toHaveCount(0);
  await (await selectHost(page)).getByText('连接终端').click();
  const input = page.getByLabel('SSH 终端输入').first();
  await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  await input.press('Control+Shift+b');
  await expect(page.locator('.xterm-rows')).toHaveCSS('font-size', '15px');
  await input.press('Control+Shift+u');
  await page.getByRole('textbox', { name: '查找终端输出' }).press('Escape');
  await input.press('Control+Shift+l');
  await expect(page.locator('.xterm-rows')).not.toContainText('普通输出');
  await input.press('Control+Shift+y');
  await expect(page.getByRole('dialog', { name: '工作区模板' })).toBeVisible();
  await page.keyboard.press('Escape');
  const tabs = page.getByRole('tab', { name: /，已连接$/ });
  await tabs.first().press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  await page.keyboard.press('Control+Shift+g');
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await input.press('Control+Shift+d');
  await expect(page.locator('.session-pane[data-position]')).toHaveCount(2);
  await input.press('Control+Shift+e');
  await expect(page.locator('.session-pane[data-position]')).toHaveCount(0);
  await input.press('Control+Shift+h');
  await page.getByRole('dialog').getByText('取消').click();
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  await input.press('Control+Shift+h');
  await page.getByRole('dialog').getByText('确认关闭').click();
  await expect(tabs).toHaveCount(1);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(await calls(page, 'ssh_close')).toHaveLength(1);
  await tabs.first().press('Control+Shift+o');
  await expect(page.getByRole('complementary', { name: '新建 SSH 连接' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('自定义快捷键写入失败保留原绑定，本地终端查找和缩放不发送字符', async ({ page }) => {
  const errors = await start(page, 'switch');
  await openSettings(page);
  await page.getByText('快捷键', { exact: true }).click();
  await recordKey(page, '查找当前终端', 'Control+Shift+u');
  await recordKey(page, '放大字号', 'Control+Shift+b');
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'openshell.shortcuts') throw new DOMException('full');
      write.call(this, key, value);
    };
  });
  await recordKey(page, '查找当前终端', 'Control+Shift+i');
  await expect(page.getByRole('alert')).toContainText('原绑定保持不变');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '应用菜单' }).click();
  await page.getByRole('menuitem', { name: '新建本地终端' }).click();
  await page.getByRole('button', { name: 'Bash', exact: true }).click();
  const input = page.getByLabel('本地终端输入');
  await input.press('Control+Shift+b');
  await expect(page.locator('.xterm-rows')).toHaveCSS('font-size', '15px');
  await input.press('Control+Shift+u');
  await expect(page.getByRole('textbox', { name: '查找本地输出' })).toBeFocused();
  expect(await calls(page, 'local_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('自定义命令面板快捷键，清屏和已存凭据重连不重放输入', async ({ page }) => {
  const errors = await start(page, 'switch');
  await openSettings(page);
  await page.getByText('快捷键', { exact: true }).click();
  await page.getByLabel('命令面板快捷键').selectOption('K');
  await page.getByRole('dialog').getByRole('button', { name: '连接', exact: true }).click();
  await page.getByLabel('SSH 保活间隔').selectOption('long');
  await page.reload();
  await expect(page.getByRole('button', { name: `主机 ${host.name}`, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '命令面板', exact: true })).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+K');
  await page.keyboard.press('Control+Shift+K');
  await expect(page.getByRole('dialog', { name: '命令面板' })).toBeVisible();
  await page.keyboard.press('Escape');
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  await page.getByRole('button', { name: '会话详情' }).click();
  await page.getByText('清空滚动缓冲').click();
  await expect(page.locator('.xterm-rows')).not.toContainText('普通输出');
  await page.getByText('断开连接').click();
  await page.getByText('用已存凭据重连').click();
  await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(2);
  expect(sessions[0].args.id).not.toBe(sessions[1].args.id);
  expect(sessions[1].args.request).toMatchObject({ keepalive: 'long', recordLog: false, confirmedFingerprint: null });
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('端口转发限定就绪会话，处理端口冲突并独立启停', async ({ page }) => {
  const errors = await start(page, 'switch');
  const open = page.getByRole('button', { name: '端口转发', exact: true });
  await open.click();
  await expect(page.getByText('先连接一个 SSH 终端')).toBeVisible();
  await page.getByRole('button', { name: '前往主机库' }).click();
  await (await selectHost(page)).getByRole('button', { name: '连接终端' }).click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tabs.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  const sessions = await calls(page, 'ssh_connect_saved');
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('端口转发');
  await page.keyboard.press('Enter');
  const select = page.getByRole('combobox', { name: 'SSH 会话' });
  const local = page.getByRole('spinbutton', { name: '本机端口' });
  const remote = page.getByRole('spinbutton', { name: '服务器端口' });
  const startRule = page.getByRole('button', { name: '启动转发' });
  await expect(startRule).toBeEnabled();
  await local.fill('80');
  await remote.fill('8080');
  await startRule.click();
  expect(await calls(page, 'forward_start')).toHaveLength(0);
  await local.fill('9090');
  await startRule.click();
  await expect(page.getByRole('alert')).toContainText('端口已被占用');
  await local.fill('18080');
  await startRule.click();
  const stop = page.getByRole('button', { name: '停止转发 18080' });
  await expect(stop).toBeVisible();
  expect((await calls(page, 'forward_start'))[1].args).toEqual({ id: sessions[0].args.id, localPort: 18080, remotePort: 8080 });
  await expect(stop).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('status')).toContainText('本机端口 18080 已开始监听');
  await select.selectOption({ index: 1 });
  await expect(page.getByText('此会话没有正在监听的端口。')).toBeVisible();
  await expect(stop).toHaveCount(0);
  await select.selectOption({ index: 0 });
  await stop.click();
  await expect(stop).toHaveCount(0);
  expect((await calls(page, 'forward_stop'))[0].args).toEqual({ id: sessions[0].args.id, localPort: 18080 });
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    await tabs.first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '关闭标签' }).click();
    await expect(tabs).toHaveCount(1 - i);
  }
  await expect(page.getByText('先连接一个 SSH 终端')).toBeVisible();
  expect(errors).toEqual([]);
});

test('主应用脚本尚未加载时启动页已使用本机深色偏好', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.addInitScript(() => localStorage.setItem('openshell.interface', JSON.stringify({ theme: 'dark', compact: true })));
  await page.route('**/assets/*.js', (route) => route.abort());
  await page.goto('/');
  await expect(page.locator('.startup')).toHaveCSS('background-color', 'rgb(16, 22, 34)');
  await expect(page.locator('.startup-nav')).toHaveCSS('background-color', 'rgb(22, 30, 45)');
});

test('偏好损坏或不可写时应用仍可使用并提示当前窗口生效', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const errors = await start(page, 'switch');
  await page.evaluate(() => localStorage.setItem('openshell.interface', '{'));
  await page.reload();
  await openSettings(page);
  await expect(page.getByRole('button', { name: /混合/ })).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
  await page.getByRole('button', { name: '深色', exact: true }).click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.getByRole('alert')).toContainText('当前窗口有效');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '新建主机' })).toBeEnabled();
  expect(errors).toEqual([]);
});

test('混合主题默认主机浅色、终端深色，保留明确选择且切换不重连', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const errors = await start(page, 'switch');
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-mode', 'mixed');
  await expect(root).toHaveCSS('color-scheme', 'light');
  await openSettings(page);
  await expect(page.getByRole('button', { name: /混合/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'light' });
  await (await selectHost(page)).getByRole('button', { name: '连接终端' }).click();
  const tab = page.getByRole('tab', { name: `${host.name}，已连接` });
  await expect(tab).toBeVisible();
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await expect(page.locator('.terminal-body')).toHaveCSS('background-color', 'rgb(21, 24, 39)');
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await expect(root).toHaveCSS('color-scheme', 'light');
  await tab.click();
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await page.getByRole('tab', { name: '工作区' }).click();
  await expect(root).toHaveCSS('color-scheme', 'light');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  await openSettings(page);
  await page.getByRole('button', { name: '跟随系统' }).click();
  await page.reload();
  await expect(root).toHaveAttribute('data-mode', 'system');
  await openSettings(page);
  await page.getByRole('button', { name: /混合/ }).click();
  await page.reload();
  await expect(root).toHaveAttribute('data-mode', 'mixed');
  expect(errors).toEqual([]);
});

test('应用设置跟随系统、固定主题与紧凑布局在刷新后生效', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const errors = await start(page, 'library');
  const root = page.locator('html');
  const dialog = page.getByRole('dialog', { name: '应用设置' });
  await expect(root).toHaveCSS('color-scheme', 'light');
  await openSettings(page);
  await dialog.getByRole('button', { name: '跟随系统' }).click();
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveCSS('color-scheme', 'dark');
  const card = page.getByRole('button', { name: '主机 数据仓库' });
  await expect(card).toBeVisible();
  const height = (await card.boundingBox())!.height;
  await openSettings(page);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: '深色' }).click();
  await dialog.getByRole('switch', { name: '紧凑布局' }).check();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await expect(dialog.getByRole('button', { name: /终端外观/ })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: '快捷键' }).click();
  await expect(dialog.getByText('Ctrl + Shift + P')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '应用菜单' })).toBeFocused();
  await page.reload();
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await expect(root).toHaveAttribute('data-density', 'compact');
  await expect(card).toBeVisible();
  expect((await card.boundingBox())!.height).toBeLessThan(height);
  await expect(page.locator('.host-card').first()).toHaveCSS('background-color', 'rgb(31, 41, 58)');
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await chooseLocal(page, '左');
  await expect(page.locator('.sftp-pane').first()).toHaveCSS('background-color', 'rgb(16, 22, 34)');
  await page.keyboard.press('Control+Shift+p');
  const query = page.getByRole('combobox', { name: '搜索命令、标签和主机' });
  await query.fill('深色');
  await query.press('Enter');
  await dialog.getByRole('button', { name: '浅色' }).click();
  await expect(root).toHaveCSS('color-scheme', 'light');
  await dialog.getByRole('button', { name: '跟随系统' }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await dialog.getByRole('button', { name: /终端外观/ }).click();
  await expect(page.getByRole('dialog', { name: '终端外观' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('暂停记录保留已有条目，清空后不记录新连接，恢复后重新记录', async ({ page }) => {
  const errors = await start(page, 'library');
  const dialog = page.getByRole('dialog', { name: '应用设置' });
  const privacy = dialog.getByRole('button', { name: '隐私' });
  const remember = dialog.getByRole('switch', { name: '记录最近连接' });
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('openshell.hosts.preferences')!).recent);
  const connect = async (name: string) => {
    await page.getByRole('button', { name: `主机 ${name}`, exact: true }).dblclick();
    await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(`${name}，已连接`);
  };
  await connect(host.name);
  await openSettings(page);
  await privacy.click();
  await remember.uncheck();
  await expect(dialog.getByText(/最近连接 · 1 台/)).toBeVisible();
  await page.reload();
  await connect('数据仓库');
  await openSettings(page);
  await privacy.click();
  await expect(remember).not.toBeChecked();
  expect(await saved()).toEqual([host.id]);
  await dialog.getByRole('button', { name: '清空最近记录' }).click();
  await expect.poll(saved).toEqual([]);
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: '工作区' }).click();
  await connect(host.name);
  await openSettings(page);
  await privacy.click();
  await expect(dialog.getByRole('button', { name: '清空最近记录' })).toBeDisabled();
  await remember.check();
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: '工作区' }).click();
  await connect('数据仓库');
  await expect.poll(saved).toEqual(['database']);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('系统信息按窗口宽度停靠，支持调整、收起和恢复偏好', async ({ page }) => {
  const errors = await start(page, 'library');
  const connect = async () => (await selectHost(page)).getByText('连接终端').click();
  await connect();
  const sidebar = page.getByRole('complementary', { name: '系统信息' });
  const expand = page.getByRole('button', { name: '展开系统信息' });
  const wide = page.viewportSize()!.width >= 1000;
  if (!wide) {
    await expect(expand).toBeVisible();
    expect(await calls(page, 'monitor_collect')).toHaveLength(0);
    await expand.click();
  }
  await expect(sidebar).toHaveCSS('width', '240px');
  await expect(sidebar).toContainText('Fixture Linux');
  const divider = sidebar.getByRole('separator');
  await divider.press('Home');
  await expect(sidebar).toHaveCSS('width', '200px');
  const box = (await divider.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 84, box.y + 20);
  await page.mouse.up();
  await expect(sidebar).toHaveCSS('width', '280px');
  await sidebar.getByRole('button', { name: '收起系统信息' }).click();
  await expect(expand).toBeVisible();
  await page.reload();
  await connect();
  await expect(expand).toBeVisible();
  expect(await calls(page, 'monitor_collect')).toHaveLength(0);
  await expand.click();
  await expect(sidebar).toHaveCSS('width', '280px');
  await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  expect(errors).toEqual([]);
});

test('系统信息在最小栏宽展示各核使用率和资源趋势，不额外打开工作区', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  const sidebar = page.locator('.system-sidebar');
  if (page.viewportSize()!.width < 1000) await page.getByRole('button', { name: '展开系统信息' }).click();
  await sidebar.getByRole('separator').press('Home');
  const toggle = sidebar.getByText('资源趋势与各核负载');
  const cores = sidebar.getByRole('group', { name: '各核 CPU 使用率' });
  await expect(toggle).toBeVisible();
  await expect(cores).toHaveCount(0);
  await toggle.press('Enter');
  await expect(cores.locator('b')).toHaveText(['CPU 0', 'CPU 3']);
  await expect(cores.locator('strong')).toHaveText(['50%', '0%'], { timeout: 10000 });
  const details = sidebar.locator('.ss-resources');
  await expect(details).toContainText('峰值 25%');
  for (const [name, peak] of [['内存', '75%'], ['Swap', '50%']]) {
    await details.getByRole('button', { name, exact: true }).click();
    await expect(details.getByRole('img', { name: `${name} 使用率趋势，0 至 100%` })).toBeVisible();
    await expect(details).toContainText(`峰值 ${peak}`);
  }
  expect(await details.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await toggle.click();
  await expect(cores).toHaveCount(0);
  await expect(page.locator('.session-monitor')).toHaveCount(0);
  expect(await calls(page, 'sftp_connect')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('系统信息在浅深主题与各栏宽无横向溢出，磁盘满载可辨识', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  const sidebar = page.locator('.system-sidebar');
  if (page.viewportSize()!.width < 1000) await page.getByRole('button', { name: '展开系统信息' }).click();
  await expect(sidebar).toContainText('Fixture Linux');
  await expect(sidebar.getByRole('meter', { name: '/', exact: true })).toHaveAttribute('aria-valuenow', '100');
  await expect(sidebar.locator('.ss-warn').filter({ hasText: '高 100%' })).toContainText('0 B / 1 GiB');
  const divider = sidebar.getByRole('separator');
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    for (const key of ['Home', 'Enter', 'End']) {
      await divider.press(key);
      expect(await sidebar.locator('.system-sidebar-content, .system-summary section, .ss-gauge, .ss-rank').evaluateAll(nodes =>
        nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className))).toEqual([]);
    }
  }
  expect(await calls(page, 'diagnostic_run')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('系统信息共享采样、进程钻取与按需 Ping，关闭后停止采集', async ({ page }) => {
  await page.clock.install();
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  const sidebar = page.locator('.system-sidebar');
  const wide = page.viewportSize()!.width >= 1000;
  if (!wide) await page.getByRole('button', { name: '展开系统信息' }).click();
  await expect(sidebar).toContainText('/data');
  await expect(sidebar.getByLabel('选择网卡')).toHaveValue('eth0');
  const rows = sidebar.locator('button.ss-rank');
  await expect(rows.first()).toContainText('worker');
  await sidebar.getByRole('button', { name: 'RSS' }).click();
  await expect(rows.first()).toContainText('database');
  await expect(sidebar).toContainText('1 KiB/s', { timeout: 10000 });
  await expect(sidebar.locator('.ss-gauge').first()).toContainText('25%');
  await expect(sidebar).toContainText('Fixture Linux');
  expect(await calls(page, 'diagnostic_run')).toHaveLength(0);
  await sidebar.getByText('开始 Ping').click();
  await expect(sidebar).toContainText('12 ms');
  if (wide) {
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.screenshot({ path: test.info().outputPath('system-sidebar.png') });
  }
  await sidebar.getByText('停止 Ping').click();
  await rows.first().click();
  await expect(page.getByRole('region', { name: '进程详情' })).toContainText('PID 2');
  await page.locator('.mon-tabs').getByText('概览').click();
  await expect(page.locator('.mon-trend-cpu strong')).toHaveText('25%');
  const requests = await calls(page, 'monitor_collect');
  expect(requests.filter(c => c.args.request?.type === 'inventory')).toHaveLength(1);
  await page.getByText('关闭监控').click();
  if (wide) await sidebar.getByRole('button', { name: '收起系统信息' }).click();
  const stopped = await calls(page, 'monitor_collect');
  await page.clock.fastForward(10000);
  expect(await calls(page, 'monitor_collect')).toEqual(stopped);
  expect(await calls(page, 'diagnostic_run')).toHaveLength(1);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('断开保留过期样本，重连后使用新会话且重置 CPU 基线', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  const sidebar = page.locator('.system-sidebar');
  const narrow = page.viewportSize()!.width < 1000;
  if (narrow) await page.getByRole('button', { name: '展开系统信息' }).click();
  await expect(sidebar).toContainText('Fixture Linux');
  await page.getByRole('button', { name: '会话详情' }).click();
  await page.getByText('断开连接').click();
  await expect(sidebar).toContainText('已过期');
  await expect(sidebar).toContainText('Fixture Linux');
  await expect(sidebar.getByText('开始 Ping')).toBeDisabled();
  if (narrow) await sidebar.getByRole('button', { name: '收起系统信息' }).click();
  await page.getByText('用已存凭据重连').click();
  if (narrow) await page.getByRole('button', { name: '展开系统信息' }).click();
  await expect(sidebar).toContainText('采样中');
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(2);
  expect((await calls(page, 'monitor_collect')).at(-1)?.args.id).toBe(sessions[1].args.id);
  expect(errors).toEqual([]);
});

test('概览展示根文件系统可用容量和 Swap 趋势，不将零容量当成缺失', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  await page.getByRole('button', { name: '主机监控' }).click();
  await expect(page.locator('.mon-panel').getByText('0 B / 1 GiB', { exact: true })).toBeVisible();
  await expect(page.locator('.mon-trend-swap strong')).toHaveText('50%');
  expect(errors).toEqual([]);
});

test('切换应用主题保留连接和终端内容，监控跟随应用配色', async ({ page }) => {
  const errors = await start(page, 'switch');
  const actions = await selectHost(page);
  await actions.getByRole('button', { name: '连接终端' }).click();
  await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  const terminal = page.locator('.terminal-body');
  const background = await terminal.evaluate((node) => getComputedStyle(node).backgroundColor);
  await page.getByRole('button', { name: '主机监控' }).click();
  const monitor = page.locator('.mon-panel');
  for (const [name, scheme] of [['深色', 'dark'], ['浅色', 'light']]) {
    await openSettings(page);
    await page.getByRole('button', { name, exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(monitor).toHaveCSS('color-scheme', scheme);
    await expect(terminal).toHaveCSS('background-color', background);
    await expect(page.locator('.xterm-rows')).toContainText('普通输出');
  }
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('分组路径不混淆相似前缀，旧名称原样可用，列表双击仍连接原主机', async ({ page }) => {
  await start(page, 'library');
  await page.evaluate(() => {
    const api = (window as unknown as { __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (name, args) => {
      const result = await invoke(name, args);
      if (name !== 'hosts_list') return result;
      return (result as object[]).map((profile, i) => ({ ...profile, group: ['华东/开发', '华东区/开发', '华东//历史'][i] }));
    };
  });
  await page.getByLabel('刷新主机').click();
  await page.getByLabel('列表视图').click();
  await page.getByTitle('华东//历史', { exact: true }).click();
  await expect(page.getByRole('button', { name: /^主机 / })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '主机 测试节点' })).toBeVisible();
  await page.getByRole('button', { name: '全部主机' }).click();
  await page.getByTitle('华东', { exact: true }).click();
  await expect(page.getByRole('button', { name: /^主机 / })).toHaveCount(1);
  await page.getByRole('button', { name: `主机 ${host.name}` }).dblclick();
  await expect(page.getByRole('tab', { name: /已连接/ })).toBeVisible();
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  expect((await calls(page, 'ssh_connect_saved')).map(c => c.args.request?.hostId)).toEqual([host.id]);
});

test('主机拖到分组只预填，取消不写，确认后保留凭据，活动主机禁止移动', async ({ page }) => {
  const errors = await start(page, 'library');
  const card = page.getByRole('button', { name: '主机 数据仓库' });
  const target = page.getByRole('button', { name: /开发环境.*1 台主机/ });
  const drawer = page.getByRole('complementary', { name: '主机配置' });
  await card.dragTo(target);
  await expect(drawer.getByLabel('移至分组')).toHaveValue('开发环境');
  await drawer.getByRole('button', { name: '取消' }).click();
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  await card.dragTo(target);
  await drawer.getByRole('button', { name: '保存更改 1 台' }).click();
  await expect(page.getByRole('button', { name: /开发环境.*2 台主机/ })).toBeVisible();
  expect((await calls(page, 'hosts_save'))[0].args.request).toMatchObject({ id: 'database', group: '开发环境', credential: { type: 'keep' } });
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('tab', { name: /已连接/ })).toBeVisible();
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: `主机 ${host.name}` }).press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: '移动到分组' })).toBeDisabled();
  expect(errors).toEqual([]);
});

test('主机多级分组按段筛选，父组包含下级，新建继承路径，批量移出不清凭据', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.getByRole('button', { name: '主机 数据仓库' }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '移动到分组' }).click();
  const drawer = page.getByRole('complementary', { name: '主机配置' });
  await drawer.getByLabel('移至分组').fill('生产环境/华东/数据库');
  await drawer.getByRole('button', { name: '保存更改 1 台' }).click();
  const cards = page.getByRole('button', { name: /^主机 / });
  await page.getByRole('button', { name: /生产环境.*2 台主机/ }).click();
  await expect(cards).toHaveCount(2);
  await page.getByRole('button', { name: /华东.*1 台主机/ }).click();
  await expect(cards).toHaveCount(1);
  await page.getByRole('button', { name: /数据库.*1 台主机/ }).click();
  await page.getByRole('button', { name: '新建主机' }).click();
  await expect(page.getByLabel('分组', { exact: true })).toHaveValue('生产环境/华东/数据库');
  await page.getByLabel('关闭主机面板').click();
  await page.getByRole('navigation', { name: '分组路径' }).getByText('生产环境').click();
  await expect(cards).toHaveCount(2);
  await page.getByRole('button', { name: '导入与管理' }).click();
  await drawer.getByText('批量编辑').click();
  await drawer.getByLabel('筛选批量编辑主机').fill('生产环境');
  await drawer.getByLabel(/全选可编辑主机/).check();
  await drawer.getByLabel('移出分组').check();
  await drawer.getByRole('button', { name: '保存更改 2 台' }).click();
  await expect(cards).toHaveCount(3);
  const writes = await calls(page, 'hosts_save');
  expect(writes.map(c => c.args.request)).toMatchObject([
    { id: 'database', group: '生产环境/华东/数据库', tags: ['数据'], credential: { type: 'keep' } },
    { id: host.id, group: null, tags: ['服务'], credential: { type: 'keep' } },
    { id: 'database', group: null, tags: ['数据'], credential: { type: 'keep' } },
  ]);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('主机收藏置顶与图标在刷新后保留，筛选和删除不影响其他主机', async ({ page }) => {
  const errors = await start(page, 'library');
  const cards = page.getByRole('button', { name: /^主机 / });
  const star = page.getByRole('button', { name: '收藏 数据仓库' });
  await expect(cards).toHaveCount(3);
  await star.click();
  await expect(cards.first()).toHaveAccessibleName('主机 数据仓库');
  await page.getByRole('button', { name: '数据仓库 的操作' }).click();
  await page.getByRole('menuitem', { name: '主机图标' }).click();
  const drawer = page.getByRole('complementary', { name: '主机图标' });
  await drawer.getByRole('button', { name: '数据库' }).click();
  await drawer.getByRole('button', { name: '松绿' }).click();
  await expect(drawer.getByText(/仅更改本机主机库/)).toBeInViewport({ ratio: 1 });
  await drawer.getByRole('button', { name: '应用' }).click();
  await page.reload();
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await expect(cards.first().getByTitle('数据库')).toHaveAttribute('data-color', '4');
  await expect(page.getByRole('button', { name: '列表视图' })).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '列表视图' }).click();
  await page.getByRole('button', { name: '收藏', exact: true }).click();
  await expect(cards).toHaveCount(1);
  const tags = page.getByLabel('按主机标签筛选');
  await tags.selectOption('服务');
  await expect(cards).toHaveCount(0);
  await tags.selectOption('数据');
  await expect(cards).toHaveCount(1);
  await tags.selectOption('');
  await expect(star).toBeInViewport({ ratio: 1 });
  await cards.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '删除主机' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除主机' }).click();
  await expect(page.getByText('还没有收藏主机')).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('openshell.hosts.preferences'))).not.toContain('database');
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expect(cards).toHaveCount(2);
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('主机偏好损坏或无法写入时主机仍可连接并明确提示', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.evaluate(() => localStorage.setItem('openshell.hosts.preferences', '{'));
  await page.reload();
  const star = page.getByRole('button', { name: '收藏 数据仓库' });
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
  await star.click();
  await expect(page.getByRole('alert')).toContainText('仅在当前窗口有效');
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '主机 数据仓库' }).dblclick();
  await expect(page.getByRole('tab', { name: '数据仓库，已连接' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('最近连接只记录已就绪的主机并去重，清空不改收藏和连接', async ({ page }) => {
  const errors = await start(page, 'library');
  const cards = page.getByRole('button', { name: /^主机 / });
  await page.getByRole('button', { name: '收藏 数据仓库' }).click();
  for (const name of [host.name, '数据仓库', host.name, '测试节点']) {
    await page.getByRole('button', { name: `主机 ${name}`, exact: true }).dblclick();
    await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(`${name}，${name === '测试节点' ? '连接出错' : '已连接'}`);
    await page.getByRole('tab', { name: '工作区' }).click();
  }
  await page.reload();
  await page.getByRole('button', { name: '最近连接', exact: true }).click();
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveAccessibleName(`主机 ${host.name}`);
  await expect(cards.last()).toHaveAccessibleName('主机 数据仓库');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('openshell.hosts.preferences')!));
  expect(stored).toEqual({ favorites: ['database'], recent: [host.id, 'database'], badges: {}, rememberRecent: true });
  await page.getByRole('button', { name: '清空最近记录' }).click();
  await expect(page.getByText('暂无最近连接')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '最近连接', exact: true }).click();
  await expect(page.getByText('暂无最近连接')).toBeVisible();
  await page.getByRole('button', { name: '收藏', exact: true }).click();
  await expect(cards).toHaveCount(1);
  expect(await calls(page, 'hosts_delete')).toHaveLength(0);
  expect(errors).toEqual([]);
});

for (const custom of [false, true]) test(`新建主机${custom ? '保留自定义名称' : '自动使用主机地址'}并保存连接`, async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.getByRole('button', { name: '新建主机' }).click();
  const drawer = page.getByRole('complementary', { name: '新建主机' });
  const address = drawer.getByPlaceholder('主机名或 IP');
  const name = drawer.getByRole('textbox', { name: '名称', exact: true });
  await address.fill('192.0.2.8');
  await expect(name).toHaveValue('192.0.2.8');
  await address.fill('server.example.test');
  await expect(name).toHaveValue('server.example.test');
  await name.fill('开发机');
  await address.fill('2001:db8::5');
  await expect(name).toHaveValue('开发机');
  if (!custom) {
    await name.fill('');
    await address.fill(' 192.0.2.9 ');
    await expect(name).toHaveValue('192.0.2.9');
  }
  await drawer.getByPlaceholder('SSH 用户名').fill('tester');
  await drawer.getByPlaceholder('输入 SSH 密码').fill('fixture-only');
  await drawer.getByRole('button', { name: '连接', exact: true }).click();
  const expected = custom ? '开发机' : '192.0.2.9';
  await expect(page.getByRole('tab', { name: `${expected}，已连接` })).toBeVisible();
  expect((await calls(page, 'hosts_save'))[0].args.request).toMatchObject({ name: expected, host: custom ? '2001:db8::5' : '192.0.2.9', credential: { type: 'clear' } });
  expect(errors).toEqual([]);
});

test('应用菜单新建主机，右上角保存不需要密码，编辑不新建会话', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.getByRole('button', { name: '应用菜单' }).press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: '主机库' })).toBeFocused();
  await page.getByRole('menuitem', { name: '新建主机' }).click();
  const drawer = page.locator('.host-editor');
  const save = drawer.getByRole('button', { name: '保存', exact: true });
  await drawer.getByPlaceholder('主机名或 IP').fill('offline.test');
  await drawer.getByPlaceholder('SSH 用户名').fill('tester');
  await drawer.getByPlaceholder('输入 SSH 密码').focus();
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click();
  await expect(drawer).toHaveCount(0);
  const details = page.getByRole('complementary', { name: '主机详情' });
  await details.getByRole('button', { name: '编辑主机' }).click();
  await expect(save).toBeDisabled();
  await drawer.getByLabel('名称', { exact: true }).fill('离线主机');
  await save.click();
  await expect(page.getByRole('button', { name: '主机 离线主机', exact: true })).toBeVisible();
  const saves = await calls(page, 'hosts_save');
  expect(saves).toHaveLength(2);
  expect(saves[0].args.request).toMatchObject({ id: null, credential: { type: 'clear' } });
  expect(saves[1].args.request).toMatchObject({ id: 'created', name: '离线主机' });
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await expect(page.getByRole('tab')).toHaveCount(2);
  await page.keyboard.press('Control+,');
  await expect(page.getByRole('dialog', { name: '应用设置' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('主机草稿外点、Esc 和关闭均保护输入，丢弃不写盘', async ({ page }) => {
  const errors = await start(page, 'library');
  const create = page.getByRole('button', { name: '新建主机' });
  const drawer = page.locator('.host-editor');
  await create.click();
  await drawer.getByPlaceholder('主机名或 IP').press('Escape');
  await expect(drawer).toHaveCount(0);
  await create.click();
  const address = drawer.getByPlaceholder('主机名或 IP');
  await address.fill('draft.test');
  await page.mouse.click(22, 70);
  const confirm = page.getByRole('dialog', { name: '放弃未保存的更改？' });
  await expect(confirm.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).not.toBeVisible();
  await expect(address).toHaveValue('draft.test');
  await address.press('Escape');
  await confirm.getByText('继续编辑').click();
  await drawer.getByLabel('关闭主机面板').click();
  await confirm.getByText('放弃更改').click();
  await expect(drawer).toHaveCount(0);
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('保存失败保留输入，重试不连接也不提交临时密码', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.evaluate(() => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = (command: string, args: unknown) => {
      if (command !== 'hosts_save') return invoke(command, args);
      ipc.invoke = invoke;
      return Promise.reject('测试写入失败');
    };
  });
  await page.getByRole('button', { name: '新建主机' }).click();
  const drawer = page.locator('.host-editor');
  const address = drawer.getByPlaceholder('主机名或 IP');
  await address.fill('retry.test');
  await drawer.getByPlaceholder('SSH 用户名').fill('tester');
  await drawer.getByPlaceholder('输入 SSH 密码').fill('temporary-fixture');
  const save = drawer.getByRole('button', { name: '保存', exact: true });
  await save.click();
  await expect(drawer.getByRole('alert')).toHaveText('测试写入失败');
  await expect(address).toHaveValue('retry.test');
  await save.click();
  await expect(drawer).toHaveCount(0);
  expect(JSON.stringify(await calls(page, 'hosts_save'))).not.toContain('temporary-fixture');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('详情复制主机不继承凭据，连接时再询问', async ({ page }) => {
  const errors = await start(page, 'library');
  await selectHost(page);
  await page.getByLabel('更多主机操作').click();
  await page.getByRole('menuitem', { name: '复制主机' }).click();
  const drawer = page.locator('.host-editor');
  await expect(drawer.getByLabel('名称', { exact: true })).toHaveValue(`${host.name} 副本`);
  await expect(drawer.getByLabel('分组')).toHaveValue('生产环境');
  await drawer.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByLabel('关闭连接面板')).toBeVisible();
  expect((await calls(page, 'hosts_save'))[0].args.request).toMatchObject({ id: null, tags: ['服务'], credential: { type: 'clear' } });
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  expect(errors).toEqual([]);
});

async function workspaceCommand(page: Page, query = '工作区模板') {
  await page.keyboard.press('Control+Shift+P');
  const field = page.getByRole('combobox', { name: '搜索命令、标签和主机' });
  await field.fill(query);
  await field.press('Enter');
}

test('工作区缺少连接或同名会话有歧义时不提供快速切换，保存失败不丢原模板', async ({ page }) => {
  await page.addInitScript(id => {
    localStorage.setItem('openshell.splitTemplates', JSON.stringify([{ name: '轮班', axis: 'row', ratio: 50, slots: [{ hostId: id }] }]));
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'openshell.splitTemplates') throw new Error('quota');
      write.call(this, key, value);
    };
  }, host.id);
  const errors = await start(page, 'switch');
  async function noSwitch() {
    await page.keyboard.press('Control+Shift+P');
    await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('切换工作区 轮班');
    await expect(page.getByText(/没有匹配项/)).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await noSwitch();
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: /，已连接$/ });
  await tabs.first().press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  await noSwitch();
  await workspaceCommand(page, '轮班');
  await page.getByText('移除模板').click();
  await page.getByText('确认移除').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('无法保存更改');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('openshell.splitTemplates')!)[0].name)).toBe('轮班');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('单屏工作区命名、改名、确认更新和移除，不写入地址或凭据', async ({ page }) => {
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tab = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tab.press('F2');
  await page.getByRole('combobox', { name: '标签颜色' }).selectOption('0');
  await page.getByRole('dialog').getByText('保存', { exact: true }).click();
  await expect(tab.locator('.tab-mark')).toHaveAttribute('data-color', '0');
  await workspaceCommand(page);
  const dialog = page.getByRole('dialog', { name: '工作区模板' });
  const storage = () => page.evaluate(() => JSON.parse(localStorage.getItem('openshell.splitTemplates')!));
  await dialog.getByLabel('模板名称').fill('白班');
  await dialog.getByText('保存当前标签').click();
  expect(await storage()).toEqual([{ name: '白班', slots: [{ hostId: host.id, color: 0 }], axis: 'row', ratio: 50 }]);
  await dialog.getByLabel('模板名称').fill('白班');
  await dialog.getByText('保存当前标签').click();
  await expect(dialog.getByRole('alert')).toContainText('已存在');
  await dialog.getByText('重命名模板').click();
  await dialog.getByLabel('新模板名称').fill('值班');
  await dialog.getByText('确认重命名').click();
  await page.keyboard.press('Escape');
  await tab.press('F2');
  await page.getByRole('combobox', { name: '标签颜色' }).selectOption('3');
  await page.getByRole('dialog').getByText('保存', { exact: true }).click();
  await workspaceCommand(page);
  await dialog.getByText('更新模板').click();
  expect((await storage())[0].slots[0].color).toBe(0);
  await dialog.getByText('确认更新').click();
  expect((await storage())[0]).toMatchObject({ name: '值班', slots: [{ color: 3 }] });
  await dialog.getByText('移除模板').click();
  await dialog.getByText('取消', { exact: true }).click();
  await expect(dialog.locator('h3')).toContainText('值班');
  await dialog.getByText('移除模板').click();
  await dialog.getByText('确认移除').click();
  expect(await storage()).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(tab).toBeVisible();
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('三屏与单屏工作区快速切换恢复比例及标签颜色，不重连不串输入', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.getByRole('button', { name: /生产环境.*2 台主机/ }).click();
  await page.getByText('导入与管理').click();
  await page.getByText('批量连接').click();
  await page.getByLabel(/全选可连接主机/).check();
  await page.getByText('确认直连 2 台').click();
  const tabs = page.getByRole('tab', { name: /，已连接$/ });
  await expect(tabs).toHaveCount(2);
  await tabs.last().press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(3);
  await tabs.nth(1).press('F2');
  await page.getByLabel('标签名称').fill('主库');
  await page.getByLabel('标签名称').press('Enter');
  await tabs.last().press('F2');
  await page.getByRole('combobox', { name: '标签颜色' }).selectOption('2');
  await page.getByRole('dialog').getByText('保存', { exact: true }).click();
  await workspaceCommand(page);
  await page.getByLabel('模板名称').fill('单独');
  await page.getByText('保存当前标签').click();
  await page.keyboard.press('Escape');
  await tabs.first().press('Shift+F10');
  await page.getByRole('menuitem', { name: '与当前终端左右分屏' }).click();
  await tabs.nth(1).press('Shift+F10');
  await page.getByRole('menuitem', { name: '加入当前分屏' }).click();
  const cols = page.getByRole('separator', { name: '调整分屏列宽' });
  const rows = page.getByRole('separator', { name: '调整分屏行高' });
  await cols.press('ArrowRight');
  await rows.press('ArrowUp');
  await workspaceCommand(page);
  await page.getByLabel('模板名称').fill('巡检');
  await page.getByText('保存当前分屏').click();
  await page.keyboard.press('Escape');
  await workspaceCommand(page, '切换工作区 单独');
  await expect(cols).toHaveCount(0);
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await tabs.last().press('F2');
  await page.getByRole('combobox', { name: '标签颜色' }).selectOption('');
  await page.getByRole('dialog').getByText('保存', { exact: true }).click();
  await workspaceCommand(page, '切换工作区 巡检');
  await expect(page.locator('.session-pane[data-position]')).toHaveCount(3);
  await expect(cols).toHaveAttribute('aria-valuenow', '55');
  await expect(rows).toHaveAttribute('aria-valuenow', '45');
  await expect(tabs.last().locator('.tab-mark')).toHaveAttribute('data-color', '2');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(3);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('工作区模板恢复双分屏比例不新建连接', async ({ page }) => {
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tabs.first().click({ button: 'right' });
  await page.getByText('复制会话').click();
  await expect(tabs).toHaveCount(2);
  await tabs.first().click({ button: 'right' });
  await page.getByText('与当前终端左右分屏').click();
  const divider = page.getByRole('separator');
  await divider.press('ArrowRight');
  async function templates() {
    await page.keyboard.press('Control+Shift+P');
    await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('工作区模板');
    await page.keyboard.press('Enter');
  }
  await templates();
  await page.getByLabel('模板名称').fill('运维');
  await page.getByText('保存当前分屏').click();
  await page.keyboard.press('Escape');
  await page.getByText('退出分屏').first().click();
  await templates();
  await page.getByText('应用布局和别名').click();
  await expect(divider).toHaveAttribute('aria-valuenow', '55');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('四屏网络中断保留原位、限流、取消释放排队任务', async ({ page }) => {
  await page.clock.install();
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  async function menu(n: number, name: string) {
    await tabs.nth(n).press('Shift+F10');
    await page.getByRole('menuitem', { name, exact: true }).click();
  }
  for (let n = 0; n < 3; n++) await menu(n, '复制会话');
  await menu(0, '与当前终端左右分屏');
  await menu(1, '加入当前分屏');
  await menu(2, '加入当前分屏');
  const panes = page.locator('.session-pane[data-position]');
  await expect(panes).toHaveCount(4);
  for (const button of await panes.getByRole('button', { name: '自动重连', exact: true }).all()) await button.click();
  await interrupt(page);
  const first = page.locator('[data-position=second]');
  await first.getByText('立即重连').click();
  await expect(first.getByRole('button', { name: '自动重连', exact: true })).toBeVisible();
  await expect(panes).toHaveCount(4);
  await interrupt(page, 4, networkFailure, Array(3).fill({ type: 'progress', stage: 'connectTcp' }));
  for (const i of [1, 2, 3]) await interrupt(page, i);
  await page.clock.fastForward(3000);
  await expect(page.getByText(/等待重连名额/)).toHaveCount(2);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(7);
  await page.locator('.session-pane').filter({ hasText: '等待重连名额' }).first().getByText('取消重连').click();
  await expect(panes).toHaveCount(3);
  await page.locator('.session-pane').filter({ hasText: '正在重连' }).first().getByText('取消重连').click();
  await expect(panes).toHaveCount(2);
  await expect.poll(async () => (await calls(page, 'ssh_connect_saved')).length).toBe(8);
  await expect(page.getByText(/等待重连名额/)).toHaveCount(0);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('加入三屏和四屏、放大还原、关闭降级均保留原有 SSH 会话', async ({ page }) => {
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  async function menu(index: number, name: string) {
    await tabs.nth(index).press('Shift+F10');
    await page.getByRole('menuitem', { name, exact: true }).click();
  }
  for (let n = 1; n < 4; n++) {
    await menu(n - 1, '复制会话');
    await expect(tabs).toHaveCount(n + 1);
  }
  const sessions = await calls(page, 'ssh_connect_saved');
  await menu(0, '与当前终端左右分屏');
  await menu(1, '加入当前分屏');
  const panes = page.locator('.session-pane[data-position]');
  const third = page.locator('[data-position=third]');
  await expect(panes).toHaveCount(3);
  expect((await third.boundingBox())!.width).toBeGreaterThan((await panes.first().boundingBox())!.width);
  await menu(2, '加入当前分屏');
  await expect(panes).toHaveCount(4);
  const fourth = page.locator('[data-position=fourth]');
  expect((await third.boundingBox())!.x).toBeLessThan((await fourth.boundingBox())!.x);
  const cols = page.getByRole('separator', { name: '调整分屏列宽' });
  const rows = page.getByRole('separator', { name: '调整分屏行高' });
  await cols.press('ArrowLeft');
  await rows.press('ArrowUp');
  await expect(cols).toHaveAttribute('aria-valuenow', '45');
  await expect(rows).toHaveAttribute('aria-valuenow', '45');
  for (const pane of await panes.all()) {
    expect(await pane.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
  }
  await third.locator('.split-heading strong').dblclick();
  await expect(panes).toHaveCount(1);
  await expect(third.getByRole('button', { name: '还原分屏' })).toBeVisible();
  await expect(third.getByLabel('SSH 终端输入')).toBeFocused();
  await page.keyboard.press('x');
  await expect.poll(() => calls(page, 'ssh_input')).toMatchObject([{ args: { id: sessions[1].args.id, bytes: [120] } }]);
  await third.getByRole('button', { name: '还原分屏' }).click();
  await expect(panes).toHaveCount(4);
  await expect(cols).toHaveAttribute('aria-valuenow', '45');
  await expect(rows).toHaveAttribute('aria-valuenow', '45');
  await menu(2, '关闭标签');
  await expect(panes).toHaveCount(3);
  await menu(1, '关闭标签');
  await expect(panes).toHaveCount(2);
  await expect(page.getByRole('separator', { name: '调整分屏比例' })).toHaveAttribute('aria-valuenow', '45');
  await panes.first().getByText('退出分屏').click();
  await expect(panes).toHaveCount(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(4);
  expect((await calls(page, 'ssh_close')).map(c => c.args.id)).toEqual([sessions[2].args.id, sessions[1].args.id]);
  expect(errors).toEqual([]);
});

test('两个已连接终端分屏时输入、缩放和关闭相互隔离', async ({ page }) => {
  const errors = await start(page, 'switch');
  const actions = await selectHost(page);
  await actions.getByRole('button', { name: '连接终端' }).click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tabs.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  const sessions = await calls(page, 'ssh_connect_saved');
  const first = page.locator('.session-pane[data-position=first]');
  const second = page.locator('.session-pane[data-position=second]');
  const divider = page.getByRole('separator', { name: '调整分屏比例' });
  await tabs.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '与当前终端左右分屏' }).click();
  await expect(page.getByRole('textbox', { name: 'SSH 终端输入' })).toHaveCount(2);
  await expect(divider).toHaveAttribute('aria-orientation', 'vertical');
  await expect(second.getByRole('textbox', { name: 'SSH 终端输入' })).toBeFocused();
  await page.keyboard.press('Control+Shift+m');
  await expect(second.getByRole('button', { name: '还原分屏' })).toBeVisible();
  await expect(first).toBeHidden();
  await page.keyboard.press('Control+Shift+m');
  await expect(first).toBeVisible();
  await page.keyboard.press('Control+=');
  await expect(second.locator('.xterm-rows')).toHaveCSS('font-size', '15px');
  await expect(first.locator('.xterm-rows')).toHaveCSS('font-size', '14px');
  await page.keyboard.press('a');
  await first.locator('.xterm-screen').click();
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('b');
  await expect.poll(async () => (await calls(page, 'ssh_input')).length).toBe(2);
  expect((await calls(page, 'ssh_input')).map(({ args }) => args)).toMatchObject([
    { id: sessions[0].args.id, bytes: [97] }, { id: sessions[1].args.id, bytes: [98] },
  ]);
  const before = await first.boundingBox();
  await divider.press('ArrowRight');
  await expect.poll(async () => (await first.boundingBox())?.width).toBeGreaterThan(before!.width);
  const box = await divider.boundingBox();
  await page.mouse.move(box!.x + 4, box!.y + 20);
  await page.mouse.down();
  await page.mouse.move(box!.x - 100, box!.y + 20, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await first.boundingBox())?.width).toBeLessThan(before!.width);
  await divider.dblclick();
  await expect(divider).toHaveAttribute('aria-valuenow', '50');
  await expect.poll(async () => new Set((await calls(page, 'ssh_resize')).map(({ args }) => args.id)).size).toBe(2);
  await expect(first.getByText('标签 2', { exact: true })).toBeVisible();
  await expect(second.getByText('标签 1', { exact: true })).toBeVisible();
  await first.getByRole('button', { name: '退出分屏' }).click();
  await expect(divider).toHaveCount(0);
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await tabs.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '与当前终端上下分屏' }).click();
  await expect(divider).toHaveAttribute('aria-orientation', 'horizontal');
  expect((await first.boundingBox())!.y).toBeLessThan((await second.boundingBox())!.y);
  await divider.press('ArrowDown');
  await expect(divider).toHaveAttribute('aria-valuenow', '55');
  await page.getByRole('tab', { name: '工作区' }).click();
  await expect(divider).toHaveCount(0);
  await tabs.first().click();
  await expect(divider).toBeVisible();
  await expect(divider).toHaveAttribute('aria-valuenow', '55');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  await tabs.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭标签' }).click();
  await expect(tabs).toHaveCount(1);
  await expect(divider).toHaveCount(0);
  await expect(tabs).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('textbox', { name: 'SSH 终端输入' })).toBeFocused();
  expect((await calls(page, 'ssh_close')).map(({ args }) => args.id)).toEqual([sessions[0].args.id]);
  expect(errors).toEqual([]);
});

test('批量关闭失败保留失败标签并停止后续关闭', async ({ page }) => {
  await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.locator('.remote-tab [role=tab]');
  for (let i = 0; i < 2; i++) {
    await expect(tabs.nth(i)).toHaveAccessibleName(/已连接/);
    await tabs.nth(i).press('Shift+F10');
    await page.getByRole('menuitem', { name: '复制会话' }).click();
  }
  await expect(tabs.nth(2)).toHaveAccessibleName(/已连接/);
  await page.evaluate(() => {
    const api = (window as unknown as { __TAURI_INTERNALS__: { invoke: (name: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = api.invoke;
    api.invoke = async (name, args) => {
      const result = await invoke(name, args);
      if (name === 'ssh_close') throw new Error('模拟关闭失败');
      return result;
    };
  });
  await tabs.last().press('Shift+F10');
  await page.getByRole('menuitem', { name: '关闭其他标签' }).click();
  await page.getByRole('button', { name: '确认关闭' }).click();
  await expect(tabs.first()).toHaveAccessibleName(/关闭失败/);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await expect(tabs).toHaveCount(3);
  expect(await calls(page, 'ssh_close')).toHaveLength(1);
});

test('固定标签隔离排序和关闭操作，批量关闭只影响已确认的会话', async ({ page }) => {
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.locator('.remote-tab [role=tab]');
  async function menu(index: number, name: string) {
    await tabs.nth(index).press('Shift+F10');
    await page.getByRole('menuitem', { name, exact: true }).click();
  }
  for (let i = 0; i < 3; i++) {
    await expect(tabs.nth(i)).toHaveAccessibleName(/已连接/);
    await menu(i, '复制会话');
  }
  await expect(tabs.nth(3)).toHaveAccessibleName(/已连接/);
  const sessions = await calls(page, 'ssh_connect_saved');
  const pinned = await tabs.nth(2).getAttribute('id');
  await menu(2, '固定标签');
  await expect(tabs.first()).toHaveAttribute('id', pinned!);
  await tabs.first().press('Delete');
  await tabs.first().press('Control+Shift+ArrowRight');
  await tabs.nth(1).dragTo(tabs.first());
  await expect(tabs.first()).toHaveAttribute('id', pinned!);
  await menu(1, '关闭其他标签');
  const dialog = page.getByRole('dialog', { name: '关闭其他标签' });
  await expect(dialog.getByRole('listitem')).toHaveCount(2);
  await page.keyboard.press('Escape');
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  await menu(1, '关闭其他标签');
  await dialog.getByRole('button', { name: '确认关闭' }).click();
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  expect((await calls(page, 'ssh_close')).map(c => c.args.id)).toEqual([sessions[1].args.id, sessions[3].args.id]);
  await menu(0, '取消固定');
  await menu(0, '关闭标签');
  await expect(tabs).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('重命名、复制和移动标签保留会话身份及查找状态', async ({ page }) => {
  const errors = await start(page, 'switch');
  const actions = await selectHost(page);
  await actions.getByRole('button', { name: '连接终端' }).click();
  const original = page.getByRole('tab', { name: `${host.name}，已连接` });
  const first = page.getByRole('tab', { name: '日志，已连接' });
  const tabs = page.getByRole('tablist').getByRole('tab');
  const name = page.getByRole('textbox', { name: '标签名称' });
  await original.click({ button: 'right' });
  await expect(page.getByRole('menu')).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('menuitem', { name: '向左移动' })).toBeDisabled();
  await page.getByRole('menuitem', { name: /重命名标签/ }).click();
  await name.fill(' 日志 ');
  await name.press('Enter');
  await expect(first).toHaveAttribute('title', /operator@shell.example.test:2222/);
  await page.getByRole('button', { name: '查找终端输出' }).click();
  await page.getByRole('textbox', { name: '查找终端输出' }).fill('普通输出');
  await first.press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(original).toHaveAttribute('aria-selected', 'true');
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(2);
  expect(sessions[0].args.id).not.toEqual(sessions[1].args.id);
  expect(sessions[1].args.request).toMatchObject({ hostId: host.id, recordLog: false, confirmedFingerprint: null });
  await original.press('F2');
  await name.fill('监控');
  await name.press('Enter');
  const second = page.getByRole('tab', { name: '监控，已连接' });
  await second.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '向右移动' })).toBeDisabled();
  await page.getByRole('menuitem', { name: '向左移动' }).click();
  await expect(tabs.nth(2)).toHaveText('监控');
  await second.dragTo(first);
  await expect(tabs.nth(2)).toHaveText('日志');
  await expect(second).toHaveAttribute('aria-selected', 'true');
  await first.press('Control+Shift+ArrowRight');
  await expect(tabs.nth(3)).toHaveText('日志');
  await first.click();
  await expect(page.getByRole('textbox', { name: '查找终端输出' })).toHaveValue('普通输出');
  await first.press('F2');
  await name.fill('');
  await name.press('Enter');
  await expect(original).toHaveAttribute('aria-selected', 'true');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  await second.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭标签' }).click();
  await expect(second).toHaveCount(0);
  expect((await calls(page, 'ssh_close')).map(({ args }) => args.id)).toEqual([sessions[1].args.id]);
  await expect(original).toHaveAttribute('aria-selected', 'true');
  expect(errors).toEqual([]);
});

const upstream = { kind: 'socks5', host: 'proxy.example.test', port: 1080, username: 'demo' };

async function configureProxy(page: Page) {
  const { save } = await advancedSettings(page);
  const editor = page.locator('.host-editor');
  await editor.getByLabel('上游代理').selectOption('socks5');
  await expect(editor.getByLabel('保存 SSH 跳板')).toBeDisabled();
  await editor.getByLabel('代理地址').fill(upstream.host);
  await editor.getByLabel('代理用户名').fill(upstream.username);
  await expect(editor.getByText(/HTTP Basic 和 SOCKS5/)).toBeVisible();
  await editor.getByLabel('代理密码').fill('fixture-only');
  expect(await editor.locator('.drawer-body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await save.click();
  await expect(editor).toHaveCount(0);
  const request = (await calls(page, 'hosts_save'))[0].args.request;
  expect(request).toMatchObject({ proxy: upstream, proxyPassword: 'fixture-only', jumpHostId: null });
  expect(request).not.toHaveProperty('clearProxy');
}

test('代理禁止非标准数字 IP、同一目标端点和非法凭据', async ({ page }) => {
  const errors = await start(page, 'library');
  const { save } = await advancedSettings(page);
  const editor = page.locator('.host-editor');
  await editor.getByLabel('上游代理').selectOption('http');
  await editor.getByLabel('代理地址').fill('127.1');
  await save.click();
  await expect(editor.getByRole('alert')).toContainText('标准的四段 IPv4');
  await editor.getByLabel('代理地址').fill(`${host.host.toUpperCase()}.`);
  await editor.getByLabel('代理端口').fill(String(host.port));
  await save.click();
  await expect(editor.getByRole('alert')).toContainText('同一地址和端口');
  await editor.getByLabel('代理地址').fill('127.0.0.1');
  await editor.getByLabel('代理用户名').fill('demo:guest');
  await editor.getByLabel('代理密码').fill('fixture-only');
  await save.click();
  await expect(editor.getByRole('alert')).toContainText('冒号');
  await editor.getByLabel('代理用户名').fill('guest');
  await editor.getByLabel('代理密码').fill('密'.repeat(86));
  await save.click();
  await expect(editor.getByRole('alert')).toContainText('255 字节');
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('代理凭据仅保存一次；身份变更、清除密码及明确移除代理', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureProxy(page);
  const editor = page.locator('.host-editor');
  const edit = async () => {
    await page.getByRole('button', { name: '编辑主机', exact: true }).click();
    await editor.getByText('高级设置').click();
    await expect(editor.getByLabel('SFTP 默认目录')).toBeEnabled();
  };
  const save = editor.getByRole('button', { name: '保存', exact: true });
  const password = editor.getByLabel('代理密码');
  await edit();
  await expect(password).toHaveValue('');
  await expect(save).toBeDisabled();
  await password.fill('replacement-fixture');
  await expect(save).toBeEnabled();
  await editor.getByLabel('代理用户名').fill('another');
  await expect(password).toHaveValue('');
  await save.click();
  await expect(password).toBeFocused();
  await editor.getByLabel('关闭主机面板').click();
  await page.getByText('继续编辑').click();
  await editor.getByLabel('代理用户名').fill(upstream.username);
  await expect(save).toBeDisabled();
  await editor.getByLabel('SFTP 默认目录').fill('/internal');
  await save.click();
  await edit();
  expect((await calls(page, 'hosts_save'))[1].args.request).not.toHaveProperty('proxyPassword');
  await expect(editor.getByLabel('SFTP 默认目录')).toHaveValue('/internal');
  await password.fill('not-for-another-proxy');
  await editor.getByLabel('上游代理').selectOption('http');
  await expect(editor.getByLabel('SFTP 默认目录')).toHaveValue('');
  await expect(password).toHaveValue('');
  await save.click();
  await expect(password).toBeFocused();
  await editor.getByLabel('代理用户名').fill('');
  await expect(password).toHaveCount(0);
  await save.click();
  await edit();
  const changed = (await calls(page, 'hosts_save'))[2].args.request;
  expect(changed).toMatchObject({ proxy: { kind: 'http', host: upstream.host, port: upstream.port } });
  expect(changed).not.toHaveProperty('proxy.username');
  expect(changed).not.toHaveProperty('proxyPassword');
  await editor.getByLabel('上游代理').selectOption('');
  await editor.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  expect((await calls(page, 'hosts_save'))[3].args.request).toMatchObject({ proxy: null, clearProxy: true });
  expect((await calls(page, 'ssh_connect_saved'))[0].args.request).not.toHaveProperty('proxy');
  expect(errors).toEqual([]);
});

test('代理主机不批量直连、导出或复制认证凭据，单独复制需重新输入', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureProxy(page);
  await page.getByLabel('关闭主机详情').click();
  await page.getByText('导入与管理').click();
  await page.getByText('批量连接', { exact: true }).click();
  const box = page.getByRole('checkbox', { name: /杭州生产/ });
  await expect(box).toBeDisabled();
  await page.getByText('导出', { exact: true }).click();
  await expect(page.getByLabel('导出配置 JSON')).not.toHaveValue(/shell\.example|proxy\.example/);
  await page.getByText('批量编辑', { exact: true }).click();
  await box.check();
  await page.getByLabel('批量复制').check();
  await expect(page.getByText('确认复制 1 台')).toBeDisabled();
  await page.getByLabel('批量复制').uncheck();
  await page.getByLabel('追加标签').fill('代理');
  await page.getByText('保存更改 1 台').click();
  await expect(page.getByText('已更新 1 台主机。')).toBeVisible();
  const updated = (await calls(page, 'hosts_save'))[1].args.request;
  expect(updated).toMatchObject({ proxy: upstream });
  expect(updated).not.toHaveProperty('proxyPassword');
  await selectHost(page);
  await page.getByLabel('更多主机操作').click();
  await page.getByRole('menuitem', { name: '复制主机' }).click();
  const editor = page.locator('.host-editor');
  await expect(editor.getByLabel('代理密码')).toHaveValue('');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor.getByLabel('代理密码')).toBeFocused();
  expect(await calls(page, 'hosts_save')).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('代理路径绑定 SSH 与 SFTP 信任，不允许临时跳板、诊断及自动重连', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureProxy(page);
  await page.getByLabel('更多主机操作').click();
  await page.getByRole('menuitem', { name: '连接选项' }).click();
  const drawer = page.locator('.connection:visible');
  await expect(drawer.getByLabel('SSH 跳板')).toHaveCount(0);
  await drawer.getByRole('button', { name: '连接', exact: true }).click();
  const path = 'SOCKS5 · demo@proxy.example.test:1080 → operator@shell.example.test:2222';
  await expect(page.locator('.connection-fingerprint:visible')).toContainText(path);
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  await expect(page.getByRole('button', { name: '自动重连' })).toHaveCount(0);
  if (page.viewportSize()!.width >= 1000) await expect(page.getByRole('button', { name: '开始 Ping' })).toBeDisabled();
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  await page.getByText('连接 SFTP', { exact: true }).click();
  await expect(page.locator('.sftp-route')).toContainText(path);
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('grid')).toBeVisible();
  for (const cmd of ['ssh_connect_saved', 'sftp_connect']) {
    const requests = (await calls(page, cmd)).map(c => c.args.request);
    expect(requests).toMatchObject([{ proxy: upstream, confirmedFingerprint: null }, { proxy: upstream, confirmedFingerprint: fingerprint }]);
    expect(JSON.stringify(requests)).not.toMatch(/fixture-only|jumpSessionId|proxyPassword/);
  }
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('fixture-only');
  expect(errors).toEqual([]);
});

async function configureGateway(page: Page, target = '数据仓库', id = 'database', parent = host.id) {
  await page.getByRole('button', { name: `主机 ${target}` }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '编辑主机' }).click();
  const editor = page.locator('.host-editor');
  await editor.getByText('高级设置').click();
  const gateway = editor.getByRole('combobox', { name: '保存 SSH 跳板' });
  await expect(gateway.locator(`option[value="${id}"]`)).toHaveCount(0);
  await gateway.selectOption(parent);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await calls(page, 'hosts_save')).at(-1)?.args.request).toMatchObject({ id, jumpHostId: parent, credential: { type: 'keep' } });
}

async function connectByName(page: Page, name: string) {
  await page.keyboard.press('Control+Shift+p');
  const command = page.getByRole('combobox', { name: '搜索命令、标签和主机' });
  await command.fill(`连接 ${name}`);
  await command.press('Enter');
}

test('HTTP CONNECT 代理作为链首，受引用保护且进入下游信任和 SFTP 路径', async ({ page }) => {
  const errors = await start(page, 'library');
  const { save } = await advancedSettings(page);
  const editor = page.locator('.host-editor');
  await editor.getByLabel('上游代理').selectOption('http');
  await editor.getByLabel('代理地址').fill('proxy.test');
  await save.click();
  await page.getByLabel('关闭主机详情').click();
  await configureGateway(page);
  await configureGateway(page, '测试节点', 'test', 'database');
  await page.getByLabel('关闭主机详情').click();
  const settings = await advancedSettings(page);
  await expect(editor.getByLabel('上游代理')).toBeDisabled();
  await expect(editor.getByLabel('代理地址')).toBeDisabled();
  await settings.connect.click();
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[0].args.request).toMatchObject({ proxy: { kind: 'http', host: 'proxy.test', port: 8080 } });
  const path = /HTTP CONNECT · proxy.test:8080 → .*shell.example.test:2222 → 数据仓库 · operator@db.example.test:2222 → operator@test.example.test:2222/;
  await connectByName(page, '数据仓库');
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('tab', { name: '数据仓库，已连接' })).toBeVisible();
  await connectByName(page, '测试节点');
  await expect(page.locator('.connection-fingerprint:visible')).toContainText(path);
  await page.getByText('信任并重新连接').click();
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  await page.getByText('连接 SFTP', { exact: true }).click();
  await expect(page.locator('.sftp-route')).toContainText(path);
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('grid')).toBeVisible();
  const parent = (await calls(page, 'ssh_connect_saved'))[3].args.id;
  for (const { args } of await calls(page, 'sftp_connect')) {
    expect(args.request).toMatchObject({ hostId: 'test', jumpSessionId: parent });
    expect(args.request).not.toHaveProperty('proxy');
  }
  expect(errors).toEqual([]);
});

test('SFTP 代理用户名变化后禁止重试旧队列', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureProxy(page);
  const open = async () => {
    await page.getByRole('button', { name: '打开 SFTP' }).click();
    await page.getByText('连接 SFTP', { exact: true }).click();
    await page.getByText('信任并重新连接').click();
    await expect(page.getByRole('region', { name: `右侧 · ${host.name}` }).getByRole('grid')).toBeVisible();
  };
  await open();
  await chooseLocal(page, '左');
  const first = page.getByRole('row').filter({ hasText: files[0] });
  await first.press('Control+a');
  await first.press('Control+Shift+c');
  await expect(page.locator('#sftp-queue-summary')).toHaveText('2 项失败 · 1 项已完成');
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: '编辑主机', exact: true }).click();
  const editor = page.locator('.host-editor');
  await editor.getByText('高级设置').click();
  await editor.getByLabel('代理用户名').fill('another');
  await editor.getByLabel('代理密码').fill('second-fixture');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await open();
  await expect(page.getByRole('button', { name: `重试 ${files[2]}` })).toHaveCount(0);
  await expect(page.getByText('等待恢复原位置', { exact: true })).toBeVisible();
  expect(await calls(page, 'sftp_copy')).toHaveLength(3);
  expect(errors).toEqual([]);
});

test('多级跳板保留中间档案路由，使用直接父标签并保护固定标签的全部祖先', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await configureGateway(page, '测试节点', 'test', 'database');
  await page.getByRole('button', { name: '主机 数据仓库' }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '编辑主机' }).click();
  const editor = page.locator('.host-editor');
  await editor.locator('input[name=name]').fill('中间主机');
  await editor.getByText('高级设置').click();
  await expect(editor.getByRole('combobox', { name: '保存 SSH 跳板' })).toBeDisabled();
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await calls(page, 'hosts_save')).at(-1)?.args.request).toMatchObject({ id: 'database', jumpHostId: host.id });
  await (await selectHost(page)).getByText('连接终端').click();
  const root = page.getByRole('tab', { name: `${host.name}，已连接` });
  await expect(root).toBeVisible();
  await connectByName(page, '中间主机');
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('tab', { name: '中间主机，已连接' })).toBeVisible();
  await connectByName(page, '测试节点');
  await expect(page.locator('.connection-fingerprint:visible')).toContainText(/shell.example.test:2222 → 中间主机 · operator@db.example.test:2222 → operator@test.example.test:2222/);
  await page.getByText('信任并重新连接').click();
  const leaf = page.getByRole('tab', { name: '测试节点，已连接' });
  await expect(leaf).toBeVisible();
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions.slice(3).map(c => c.args.request)).toMatchObject([
    { hostId: 'test', jumpSessionId: sessions[2].args.id, confirmedFingerprint: null },
    { hostId: 'test', jumpSessionId: sessions[2].args.id, confirmedFingerprint: fingerprint },
  ]);
  await leaf.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: '关闭其他标签' })).toBeDisabled();
  await page.getByRole('menuitem', { name: '固定标签' }).click();
  await root.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: '关闭其他标签' })).toBeDisabled();
  expect(errors).toEqual([]);
});

test('手动跳板允许四级，拒绝重复端点和第五级', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  let parent = (await calls(page, 'ssh_connect_saved'))[0].args.id!;
  const drawer = page.locator('.connection:visible');
  const jump = drawer.getByRole('combobox', { name: 'SSH 跳板' });
  for (let i = 1; i <= 4; i++) {
    await page.getByRole('button', { name: '新建临时连接' }).click();
    await jump.selectOption(parent);
    const address = drawer.getByPlaceholder('主机名或 IP');
    const connect = drawer.getByRole('button', { name: '连接', exact: true });
    await drawer.getByPlaceholder('SSH 用户名').fill('demo');
    await drawer.getByPlaceholder('输入 SSH 密码').fill('test-only');
    if (i === 4) {
      await address.fill('HOP1.TEST.');
      await connect.click();
      await expect(drawer.getByRole('alert')).toContainText('目标自身的地址和端口');
      expect(await calls(page, 'ssh_connect')).toHaveLength(6);
    }
    await address.fill(`hop${i}.test`);
    await connect.click();
    await page.getByText('信任并重新连接').click();
    await expect(page.getByRole('tab', { name: `hop${i}.test:22，已连接` })).toBeVisible();
    parent = (await calls(page, 'ssh_connect')).at(-1)!.args.id!;
  }
  await page.getByRole('button', { name: '新建临时连接' }).click();
  await expect(jump.locator('option')).toHaveCount(5);
  await expect(jump.locator(`option[value="${parent}"]`)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('多级跳板拒绝额外前缀，手动接续时祖先失效禁止信任', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page, '测试节点', 'test', 'database');
  await (await selectHost(page)).getByText('连接终端').click();
  const root = page.getByRole('tab', { name: `${host.name}，已连接` });
  await expect(root).toBeVisible();
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: '主机 数据仓库' }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '连接选项' }).click();
  const drawer = page.locator('.connection:visible');
  const jump = drawer.getByRole('combobox', { name: 'SSH 跳板' });
  const connect = drawer.getByRole('button', { name: '连接', exact: true });
  await jump.selectOption((await calls(page, 'ssh_connect_saved'))[0].args.id!);
  await connect.click();
  const trust = page.getByRole('button', { name: '信任并重新连接' });
  await trust.click();
  await expect(page.getByRole('tab', { name: '数据仓库，已连接' })).toBeVisible();
  await connectByName(page, '测试节点');
  await expect(connect).toBeDisabled();
  await expect(jump.locator('option')).toHaveCount(1);
  await drawer.getByLabel('关闭连接面板').click();
  await page.getByRole('button', { name: '新建临时连接' }).click();
  await drawer.getByPlaceholder('主机名或 IP').fill('internal.test');
  await drawer.getByPlaceholder('SSH 用户名').fill('demo');
  await drawer.getByPlaceholder('输入 SSH 密码').fill('test-only');
  await jump.selectOption((await calls(page, 'ssh_connect_saved'))[2].args.id!);
  await connect.click();
  await expect(trust).toBeEnabled();
  await root.press('Shift+F10');
  await page.getByRole('menuitem', { name: '关闭标签' }).click();
  await expect(trust).toBeDisabled();
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(3);
  expect(errors).toEqual([]);
});

test('SFTP 多级跳板从终端打开，仅复用直接父标签，根断线后关闭独立连接', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await configureGateway(page, '测试节点', 'test', 'database');
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  for (const name of ['数据仓库', '测试节点']) {
    await connectByName(page, name);
    await page.getByText('信任并重新连接').click();
    await expect(page.getByRole('tab', { name: `${name}，已连接` })).toBeVisible();
  }
  const parent = (await calls(page, 'ssh_connect_saved'))[2].args.id!;
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  const right = page.getByRole('region', { name: '右侧 · 测试节点' });
  await expect(right.getByLabel('SSH 跳板')).toHaveValue(parent);
  expect(await right.locator('.sftp-pane-body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await calls(page, 'sftp_connect')).toHaveLength(0);
  await right.getByText('连接 SFTP').click();
  await expect(right.locator('.sftp-route')).toContainText(/shell.example.test:2222 → 数据仓库 · operator@db.example.test:2222 → operator@test.example.test:2222/);
  await right.getByText('信任并重新连接').click();
  await expect(right.getByRole('grid')).toBeVisible();
  const requests = await calls(page, 'sftp_connect');
  expect(requests.map(c => c.args.request)).toMatchObject([
    { hostId: 'test', jumpSessionId: parent, confirmedFingerprint: null },
    { hostId: 'test', jumpSessionId: parent, confirmedFingerprint: fingerprint },
  ]);
  await page.getByRole('tab', { name: '工作区' }).click();
  await interrupt(page);
  await expect.poll(async () => (await calls(page, 'sftp_disconnect')).map(c => c.args.id)).toEqual([requests[1].args.id]);
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await expect(right.getByText('重新连接 SFTP')).toBeDisabled();
  await expect(right.getByRole('grid')).toHaveCount(0);
  expect(await calls(page, 'sftp_connect')).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('SFTP 两栏显式选择不同跳板标签，原标签失效不能转移指纹确认', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tabs.first().press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  const ids = (await calls(page, 'ssh_connect_saved')).map(c => c.args.id!);
  await page.getByRole('tab', { name: 'SFTP' }).click();
  for (const [i, side] of ['左', '右'].entries()) {
    await page.getByLabel(`选择${side}侧位置`).click();
    await page.getByRole('button', { name: /数据仓库.*需跳板/ }).click();
    const pane = page.getByRole('region', { name: `${side}侧 · 数据仓库` });
    const button = pane.getByText('连接 SFTP', { exact: true });
    await expect(button).toBeDisabled();
    await pane.getByLabel('SSH 跳板').selectOption(ids[i]);
    await button.click();
    await expect(pane.getByText('信任并重新连接')).toBeEnabled();
  }
  await interrupt(page);
  const left = page.getByRole('region', { name: '左侧 · 数据仓库' });
  await expect(left.getByRole('alert')).toContainText('原 SSH 跳板已失效');
  await expect(left.getByText('信任并重新连接')).toHaveCount(0);
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('region', { name: '右侧 · 数据仓库' }).getByRole('grid')).toBeVisible();
  expect((await calls(page, 'sftp_connect')).map(c => c.args.request?.jumpSessionId)).toEqual([ids[0], ids[1], ids[1]]);
  expect(errors).toEqual([]);
});

test('SFTP 跳板断线保留队列，切换同主机为直连后禁止跨路径重试', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  const library = page.getByRole('tab', { name: '工作区' });
  await library.click();
  const target = page.getByRole('button', { name: '主机 数据仓库' });
  await target.press('Shift+F10');
  await page.getByRole('menuitem', { name: '打开 SFTP' }).click();
  await page.getByText('连接 SFTP', { exact: true }).click();
  await page.getByText('信任并重新连接').click();
  await chooseLocal(page, '左');
  const first = page.getByRole('row').filter({ hasText: files[0] });
  await first.press('Control+a');
  await first.press('Control+Shift+c');
  await expect(page.locator('#sftp-queue-summary')).toHaveText('2 项失败 · 1 项已完成');
  await page.getByText('重新连接 SFTP').click();
  await page.getByText('信任并重新连接').click();
  const retry = page.getByRole('button', { name: `重试 ${files[2]}` });
  await expect(retry).toBeEnabled();
  await interrupt(page);
  await expect(retry).toHaveCount(0);
  await library.click();
  await target.press('Shift+F10');
  await page.getByRole('menuitem', { name: '编辑主机' }).click();
  const editor = page.locator('.host-editor');
  await editor.getByText('高级设置').click();
  await editor.getByLabel('保存 SSH 跳板').selectOption('');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  await page.getByText('连接 SFTP', { exact: true }).click();
  await expect(page.getByRole('region', { name: '右侧 · 数据仓库' }).getByRole('grid')).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByText('等待恢复原位置', { exact: true })).toBeVisible();
  expect(await calls(page, 'sftp_copy')).toHaveLength(3);
  expect(errors).toEqual([]);
});

test('主机库首次读取失败后 SFTP 选择器刷新同步恢复主机列表', async ({ page }) => {
  const errors = await start(page, 'loadFailure');
  await expect(page.getByText('读取失败')).toBeVisible();
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await page.getByLabel('选择右侧位置').click();
  await page.getByRole('button', { name: new RegExp(host.name) }).click();
  await page.getByText('连接 SFTP', { exact: true }).click();
  await expect(page.getByRole('grid')).toBeVisible();
  await page.getByRole('tab', { name: '工作区' }).click();
  await expect(page.getByRole('button', { name: `主机 ${host.name}`, exact: true })).toBeVisible();
  expect(await calls(page, 'hosts_list')).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('SFTP 选择器禁止直连使用跳板的已存主机', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await page.getByLabel('选择右侧位置').click();
  await page.getByRole('button', { name: /数据仓库.*需跳板/ }).click();
  await expect(page.getByRole('button', { name: '连接 SFTP' })).toBeDisabled();
  await expect(page.locator('.sftp-route')).toContainText('shell.example.test:2222');
  expect(await calls(page, 'sftp_connect')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('保存跳板后未连接时阻止直连，唯一就绪跳板复用且核验目标指纹', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await page.getByRole('button', { name: '打开 SFTP' }).click();
  await expect(page.getByRole('button', { name: '连接 SFTP' })).toBeDisabled();
  expect(await calls(page, 'sftp_connect')).toHaveLength(0);
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: '连接终端' }).click();
  const drawer = page.locator('.connection:visible');
  await expect(drawer.getByText(/先连接指定跳板/)).toBeVisible();
  await expect(drawer.getByRole('button', { name: '连接', exact: true })).toBeDisabled();
  await expect(drawer.getByRole('option', { name: '直连', exact: true })).toHaveCount(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await drawer.getByLabel('关闭连接面板').click();
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  const parent = (await calls(page, 'ssh_connect_saved'))[0].args.id;
  await page.keyboard.press('Control+Shift+p');
  const command = page.getByRole('combobox', { name: '搜索命令、标签和主机' });
  await command.fill('连接 数据仓库');
  await command.press('Enter');
  await page.getByText('信任并重新连接').click();
  await expect(page.getByRole('tab', { name: '数据仓库，已连接' })).toBeVisible();
  const requests = (await calls(page, 'ssh_connect_saved')).slice(1).map(c => c.args.request);
  expect(requests).toMatchObject([{ hostId: 'database', jumpSessionId: parent, confirmedFingerprint: null }, { hostId: 'database', jumpSessionId: parent, confirmedFingerprint: fingerprint }]);
  await expect(page.getByRole('button', { name: '自动重连' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('跳板引用保护删除与批量复制，明确移除路由后恢复直连', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await page.getByLabel('关闭主机详情').click();
  await page.getByRole('button', { name: `主机 ${host.name}`, exact: true }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '删除主机' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('数据仓库');
  await expect(page.getByRole('dialog').getByText('删除主机', { exact: true }).last()).toBeDisabled();
  await page.getByRole('dialog').getByText('取消').click();
  expect(await calls(page, 'hosts_delete')).toHaveLength(0);
  await page.getByText('导入与管理').click();
  await page.getByText('批量编辑', { exact: true }).click();
  await page.getByRole('checkbox', { name: /数据仓库/ }).check();
  await page.getByLabel('批量复制').check();
  await page.getByText('确认复制 1 台').click();
  await expect(page.getByText('已复制 1 台主机。')).toBeVisible();
  expect((await calls(page, 'hosts_save'))[1].args.request).toMatchObject({ jumpHostId: host.id, credential: { type: 'clear' } });
  await page.getByRole('button', { name: '主机 数据仓库', exact: true }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '编辑主机' }).click();
  const editor = page.locator('.host-editor');
  await editor.getByText('高级设置').click();
  const gateway = editor.getByRole('combobox', { name: '保存 SSH 跳板' });
  await expect(gateway).toHaveValue(host.id);
  await gateway.selectOption('');
  await editor.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('tab', { name: '数据仓库，已连接' })).toBeVisible();
  expect((await calls(page, 'hosts_save'))[2].args.request).toMatchObject({ jumpHostId: null });
  expect((await calls(page, 'ssh_connect_saved'))[0].args.request).not.toHaveProperty('jumpSessionId');
  expect(errors).toEqual([]);
});

test('保存跳板限制批量直连与导出，多标签时须显式选择且不降级', async ({ page }) => {
  const errors = await start(page, 'library');
  await configureGateway(page);
  await page.getByLabel('关闭主机详情').click();
  await page.getByText('导入与管理').click();
  await page.getByText('批量连接', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /数据仓库/ })).toBeDisabled();
  await page.getByText('导出', { exact: true }).click();
  await expect(page.getByLabel('导出配置 JSON')).not.toHaveValue(/db\.example/);
  await page.getByLabel('关闭主机配置').click();
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tabs.first().press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: '主机 数据仓库' }).dblclick();
  const jump = page.locator('.connection:visible').getByRole('combobox', { name: 'SSH 跳板' });
  await expect(jump).toHaveValue('');
  const connect = page.locator('.connection:visible').getByRole('button', { name: '连接', exact: true });
  await expect(connect).toBeDisabled();
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(2);
  await jump.selectOption(sessions[1].args.id!);
  await connect.click();
  await expect(page.getByText('信任并重新连接')).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[2].args.request).toMatchObject({ jumpSessionId: sessions[1].args.id });
  expect(errors).toEqual([]);
});

test('已存主机经活动跳板核对目标指纹，复制与重连不降级直连', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('tab', { name: `${host.name}，已连接` })).toBeVisible();
  const parent = (await calls(page, 'ssh_connect_saved'))[0].args.id!;
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: '主机 数据仓库' }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '连接选项' }).click();
  const jump = page.getByRole('combobox', { name: 'SSH 跳板' });
  await expect(jump).toHaveValue('');
  await jump.selectOption(parent);
  await page.locator('.connection:visible').getByRole('button', { name: '连接', exact: true }).click();
  const transition = page.getByRole('region', { name: 'SSH 连接进度' });
  await expect(transition).toContainText('经 SSH 跳板');
  await transition.getByText('显示日志').click();
  await expect(transition).toContainText('打开 SSH 跳板通道');
  await transition.getByText('信任并重新连接').click();
  const target = page.getByRole('tab', { name: '数据仓库，已连接' });
  await expect(target).toBeVisible();
  await target.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: '关闭其他标签' })).toBeDisabled();
  await page.keyboard.press('Escape');
  if (page.viewportSize()!.width >= 1000) {
    await expect(page.getByRole('button', { name: '开始 Ping' })).toBeDisabled();
    await expect(page.locator('.system-summary')).toContainText('数据仓库');
    await expect(page.locator('.system-summary')).toContainText('Fixture Linux');
    expect((await calls(page, 'monitor_collect')).at(-1)?.args.id).not.toBe(parent);
  }
  await expect(page.getByRole('button', { name: '打开 SFTP' })).toHaveCount(0);
  const sessions = await calls(page, 'ssh_connect_saved');
  expect(sessions).toHaveLength(3);
  expect(sessions[1].args.request).toMatchObject({ hostId: 'database', jumpSessionId: parent, confirmedFingerprint: null });
  expect(sessions[2].args.request).toMatchObject({ hostId: 'database', jumpSessionId: parent, confirmedFingerprint: fingerprint });
  await target.press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(jump).toHaveValue(parent);
  await jump.press('Escape');
  await page.getByRole('button', { name: '会话详情' }).click();
  await page.getByText('断开连接').click();
  await page.getByText('用已存凭据重连').click();
  await expect(transition.getByText('确认主机指纹')).toBeVisible();
  expect((await calls(page, 'ssh_connect_saved'))[3].args.request).toMatchObject({ jumpSessionId: parent, recordLog: false });
  expect(errors).toEqual([]);
});

test('快速连接拒绝命令和密码，面板预填 IPv6，直连成功仅另存地址', async ({ page }) => {
  const errors = await start(page, 'switch');
  const search = page.getByLabel('查找主机或输入 SSH 地址');
  for (const invalid of ['ssh://ops:pass@bad.test', 'ops@bad.test;whoami', 'ssh://bad.test/path', 'bad.test:65536']) {
    await search.fill(invalid);
    await expect(page.locator('.library-search button')).toBeDisabled();
  }
  await search.fill('');
  await page.getByRole('button', { name: '命令面板', exact: true }).click();
  await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('ssh://Dev@[2001:db8::1]:2222');
  await page.getByRole('option', { name: /快速连接/ }).click();
  const drawer = page.getByRole('complementary', { name: '新建 SSH 连接' });
  await expect(drawer.getByPlaceholder('主机名或 IP')).toHaveValue('2001:db8::1');
  await expect(drawer.getByPlaceholder('SSH 用户名')).toHaveValue('Dev');
  await expect(drawer.getByLabel('端口', { exact: true })).toHaveValue('2222');
  expect(await calls(page, 'ssh_connect')).toHaveLength(0);
  await drawer.getByPlaceholder('输入 SSH 密码').fill('test-only');
  await drawer.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '另存为主机' }).click();
  const editor = page.locator('.host-editor');
  await expect(editor.getByPlaceholder('输入 SSH 密码')).toHaveValue('');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  expect((await calls(page, 'hosts_save'))[0].args.request).toMatchObject({ host: '2001:db8::1', username: 'Dev', port: 2222, credential: { type: 'clear' } });
  expect(errors).toEqual([]);
});

test('批量连接仅在确认后直连当前分组，显示偏好不写入档案', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.getByRole('button', { name: /生产环境.*2 台主机/ }).click();
  await page.getByRole('button', { name: '导入与管理' }).click();
  const drawer = page.locator('.host-transfer');
  await drawer.getByText('批量编辑').click();
  await drawer.getByLabel(/全选可编辑主机/).check();
  await drawer.getByRole('combobox', { name: '图标', exact: true }).selectOption('cloud');
  await drawer.getByRole('combobox', { name: '颜色', exact: true }).selectOption('2');
  await drawer.getByText('保存更改 3 台').click();
  await expect(drawer).toHaveCount(0);
  expect(await calls(page, 'hosts_save')).toHaveLength(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('openshell.hosts.preferences')!).badges.database)).toEqual({ icon: 'cloud', color: 2 });
  await page.getByRole('button', { name: '导入与管理' }).click();
  await drawer.getByText('批量连接').click();
  await drawer.getByLabel(/全选可连接主机/).check();
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await drawer.getByText('确认直连 2 台').click();
  await expect.poll(async () => (await calls(page, 'ssh_connect_saved')).map(call => call.args.request?.hostId).sort()).toEqual(['database', host.id]);
  await page.getByRole('tab', { name: `${host.name}，已连接` }).click();
  await page.getByRole('tab', { name: '数据仓库，已连接' }).click();
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('临时连接保留跳板选择，父会话失效后不能继续确认', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  const gateway = page.getByRole('tab', { name: `${host.name}，已连接` });
  await expect(gateway).toBeVisible();
  const parent = (await calls(page, 'ssh_connect_saved'))[0].args.id!;
  await page.getByRole('button', { name: '新建临时连接' }).click();
  const drawer = page.getByRole('complementary', { name: '新建 SSH 连接' });
  await drawer.getByPlaceholder('主机名或 IP').fill('internal.test');
  await drawer.getByPlaceholder('SSH 用户名').fill('demo');
  await drawer.getByPlaceholder('输入 SSH 密码').fill('test-only');
  await drawer.getByRole('combobox', { name: 'SSH 跳板' }).selectOption(parent);
  await drawer.getByRole('button', { name: '连接', exact: true }).click();
  const trust = page.getByRole('button', { name: '信任并重新连接' });
  await expect(trust).toBeEnabled();
  await gateway.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '关闭标签' }).click();
  await expect(trust).toBeDisabled();
  const sessions = await calls(page, 'ssh_connect');
  expect(sessions).toHaveLength(1);
  expect(sessions[0].args.request).toMatchObject({ jumpSessionId: parent, host: 'internal.test' });
  expect(errors).toEqual([]);
});

test('复制临时会话仅预填目标，不带入密码和日志许可', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.getByRole('button', { name: '新建临时连接' }).click();
  const drawer = page.getByRole('complementary', { name: '新建 SSH 连接' });
  const address = drawer.getByPlaceholder('主机名或 IP');
  const user = drawer.getByPlaceholder('SSH 用户名');
  const port = drawer.getByRole('spinbutton', { name: '端口' });
  const password = drawer.getByPlaceholder('输入 SSH 密码');
  const record = drawer.getByRole('checkbox', { name: /保存本次会话输出/ });
  await address.fill('temp.example.test');
  await port.fill('2022');
  await user.fill('demo');
  await password.fill('fixture-only');
  await record.check();
  await drawer.getByRole('button', { name: '连接', exact: true }).click();
  const tab = page.getByRole('tab', { name: 'temp.example.test:2022，已连接' });
  await tab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(address).toHaveValue('temp.example.test');
  await expect(port).toHaveValue('2022');
  await expect(user).toHaveValue('demo');
  await expect(password).toHaveValue('');
  await expect(record).not.toBeChecked();
  await address.press('Escape');
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(await calls(page, 'ssh_connect')).toHaveLength(1);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('命令面板搜索主机、切换工作区和会话，不向 SSH 发送快捷键', async ({ page }) => {
  const errors = await start(page, 'switch');
  const query = page.getByRole('combobox', { name: '搜索命令、标签和主机' });
  const terminal = page.getByRole('textbox', { name: 'SSH 终端输入' });
  await page.getByRole('button', { name: '命令面板' }).click();
  await expect(query).toBeFocused();
  await query.fill('not-a-host');
  await expect(page.getByText(/没有匹配项/)).toBeVisible();
  await query.fill('operator@shell.example.test');
  await expect(page.getByRole('option', { name: /连接 杭州/ })).toBeVisible();
  await query.press('Enter');
  await expect(terminal).toBeFocused();
  await page.keyboard.press('Control+Shift+p');
  await expect(query).toBeFocused();
  await expect(page.getByRole('dialog', { name: '命令面板' })).toBeInViewport({ ratio: 1 });
  await query.press('ArrowDown');
  await expect(page.getByRole('option', { selected: true })).toContainText('新建临时连接');
  await query.press('Escape');
  await expect(terminal).toBeFocused();
  await page.keyboard.press('Control+Shift+p');
  await query.fill('sftp');
  await query.press('Enter');
  await expect(page.getByRole('tab', { name: 'SFTP' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Control+Shift+p');
  await query.fill('标签 1');
  await query.press('Enter');
  await expect(terminal).toBeFocused();
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('命令面板选择本地 Shell 后才启动，关闭只结束当前本机进程', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('新建本地终端');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: '新建本地终端' })).toBeVisible();
  expect(await calls(page, 'local_start')).toHaveLength(0);
  await page.getByRole('button', { name: 'Bash', exact: true }).click();
  const local = page.getByRole('tab', { name: /本地 · Bash，本机运行中/ });
  await local.press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(local).toHaveCount(2);
  const starts = await calls(page, 'local_start');
  expect(starts[0].args.id).not.toEqual(starts[1].args.id);
  await local.first().press('Delete');
  await expect(local).toHaveCount(1);
  expect((await calls(page, 'local_close')).map(call => call.args.id)).toEqual([starts[0].args.id]);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(await calls(page, 'ssh_connect')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('本地终端独立输入、缩放与退出，混合分屏不串到 SSH', async ({ page }) => {
  const errors = await start(page, 'library');
  await page.getByRole('button', { name: '应用菜单' }).click();
  await page.getByRole('menuitem', { name: '新建本地终端' }).click();
  expect(await calls(page, 'local_start')).toHaveLength(0);
  await page.getByRole('button', { name: 'Bash', exact: true }).click();
  const local = page.getByRole('region', { name: '本地终端', exact: true });
  await expect(local.locator('.xterm-rows')).toContainText('本地测试输出');
  const id = (await calls(page, 'local_start'))[0].args.id;
  await expect.poll(async () => (await calls(page, 'local_ack')).length).toBe(1);
  await page.getByLabel('本地终端输入').press('x');
  await expect.poll(async () => (await calls(page, 'local_input')).map(c => c.args)).toEqual([{ id, bytes: [120] }]);
  await page.keyboard.press('Control+=');
  await expect(local.locator('.xterm-rows')).toHaveCSS('font-size', '15px');
  expect(await calls(page, 'monitor_collect')).toHaveLength(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await page.getByRole('tab', { name: '工作区' }).click();
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByLabel('SSH 终端输入')).toBeVisible();
  await page.getByRole('tab', { name: /本地 · Bash/ }).press('Shift+F10');
  await page.getByRole('menuitem', { name: '与当前终端左右分屏' }).click();
  await expect(page.getByLabel('本地终端输入')).toBeFocused();
  await expect.poll(async () => (await calls(page, 'local_resize')).length).toBeGreaterThan(0);
  await page.keyboard.press('Control+Shift+f');
  await local.getByRole('textbox', { name: '查找本地输出' }).fill('测试');
  await page.keyboard.press('Escape');
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  await page.evaluate(() => (window as unknown as { channels: ((message: unknown) => void)[] }).channels[0]({ type: 'closed', code: 7 }));
  await expect(page.getByRole('separator', { name: '调整分屏比例' })).toHaveCount(0);
  await page.getByRole('tab', { name: /本地 · Bash/ }).click();
  await expect(local).toContainText('退出码 7');
  await expect(local.locator('.xterm-rows')).toContainText('本地测试输出');
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('专注模式恢复原有工具和监控，不抢占查找、输入法或远端 Esc', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  const input = page.getByLabel('SSH 终端输入');
  const focus = page.getByRole('button', { name: '专注模式', exact: true });
  await expect(focus).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '主机监控', exact: true }).click();
  await expect(page.locator('.session-monitor')).toBeVisible();
  await input.press('Control+Shift+m');
  await expect(focus).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.system-sidebar, .terminal-tools, .session-monitor')).toHaveCount(0);
  await expect(input).toBeFocused();
  await input.press('Control+Shift+f');
  const search = page.getByRole('textbox', { name: '查找终端输出' });
  await search.press('Control+Shift+m');
  await search.press('Escape');
  await input.dispatchEvent('keydown', { key: 'M', ctrlKey: true, shiftKey: true, isComposing: true });
  await expect(focus).toHaveAttribute('aria-pressed', 'true');
  await focus.click();
  await expect(input).toBeFocused();
  await expect(page.locator('.session-monitor')).toBeVisible();
  await expect(page.locator('.terminal-tools')).toBeVisible();
  await expect(page.locator('.system-sidebar')).toHaveCount(page.viewportSize()!.width >= 1000 ? 1 : 0);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  await input.press('Escape');
  await expect.poll(async () => (await calls(page, 'ssh_input')).length).toBe(1);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('关闭终端视图快捷键在重载后生效，仍可用按钮切换专注模式', async ({ page }) => {
  await start(page, 'switch');
  await openSettings(page);
  await page.getByText('快捷键', { exact: true }).click();
  await page.getByRole('switch', { name: '终端视图快捷键' }).uncheck();
  await page.reload();
  await (await selectHost(page)).getByText('连接终端').click();
  const focus = page.getByRole('button', { name: '专注模式', exact: true });
  await expect(focus).not.toHaveAttribute('aria-keyshortcuts');
  await page.getByLabel('SSH 终端输入').press('Control+Shift+m');
  await expect(focus).toHaveAttribute('aria-pressed', 'false');
  await focus.click();
  await expect(focus).toHaveAttribute('aria-pressed', 'true');
});

test('终端快捷缩放只影响当前标签，遵守上下限并还原已保存字号', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('openshell.terminal.appearance', JSON.stringify({ font: 'Menlo', palette: '经典绿', size: 17, spacing: 1.15 })));
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const input = page.locator('.terminal-mount:visible textarea');
  const rows = page.locator('.terminal-mount:visible .xterm-rows');
  await expect(rows).toHaveCSS('font-size', '17px');
  const before = (await calls(page, 'ssh_resize')).length;
  await input.press('Control+=');
  await expect(rows).toHaveCSS('font-size', '18px');
  await expect.poll(async () => (await calls(page, 'ssh_resize')).length).toBeGreaterThan(before);
  const tabs = page.locator('.remote-tab [role=tab]');
  await tabs.first().press('Shift+F10');
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs.nth(1)).toHaveAccessibleName(/已连接/);
  await expect(rows).toHaveCSS('font-size', '17px');
  await tabs.first().click();
  await expect(rows).toHaveCSS('font-size', '18px');
  for (let n = 0; n < 8; n++) await page.keyboard.press('Control+=');
  await expect(rows).toHaveCSS('font-size', '24px');
  for (let n = 0; n < 16; n++) await page.keyboard.press('Control+-');
  await expect(rows).toHaveCSS('font-size', '10px');
  await input.press('Control+0');
  await expect(rows).toHaveCSS('font-size', '17px');
  await expect(rows).toContainText('普通输出');
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('终端外观可预览取消、原位应用、重载和恢复默认', async ({ page }) => {
  const errors = await start(page, 'switch');
  const actions = await selectHost(page);
  await actions.getByRole('button', { name: '连接终端' }).click();
  await expect.poll(async () => (await calls(page, 'ssh_ack')).length).toBe(1);
  const rows = page.locator('.xterm-rows');
  const settings = page.getByRole('button', { name: '终端外观' });
  const size = page.getByRole('slider', { name: /字号/ });
  const apply = page.getByRole('button', { name: '应用', exact: true });
  await expect(rows).toHaveCSS('font-size', '14px');
  await settings.click();
  await size.fill('19');
  await expect(page.locator('pre[aria-label="外观预览"]')).toHaveCSS('font-size', '19px');
  await expect(rows).toHaveCSS('font-size', '14px');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  const before = (await calls(page, 'ssh_resize')).length;
  await page.keyboard.press('Control+Shift+p');
  await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('字号');
  await page.keyboard.press('Enter');
  await expect(size).toHaveValue('14');
  await size.fill('18');
  await page.getByRole('combobox', { name: '字体', exact: true }).selectOption('Menlo');
  await page.getByLabel('配色').selectOption('暖琥珀');
  await page.getByLabel('行距').selectOption('1.5');
  await expect(page.getByRole('dialog', { name: '终端外观' })).toBeInViewport({ ratio: 1 });
  await expect(apply).toBeInViewport({ ratio: 1 });
  await apply.click();
  await expect(rows).toHaveCSS('font-size', '18px');
  await expect(rows).toHaveCSS('font-family', /Menlo/);
  await expect(page.locator('.terminal-body')).toHaveCSS('background-color', 'rgb(33, 28, 24)');
  await expect.poll(async () => (await calls(page, 'ssh_resize')).length).toBeGreaterThan(before);
  await expect(rows).toContainText('普通输出');
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(1);
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  await page.reload();
  await settings.click();
  await expect(size).toHaveValue('18');
  await expect(page.getByLabel('行距')).toHaveValue('1.5');
  await page.getByRole('button', { name: '恢复默认' }).click();
  await apply.click();
  await page.reload();
  await settings.click();
  await expect(size).toHaveValue('14');
  expect(errors).toEqual([]);
});

test('命令面板不会抢占连接草稿，存储异常不会应用未保存的偏好', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.getByRole('button', { name: '新建临时连接' }).click();
  const address = page.getByPlaceholder('主机名或 IP');
  await address.fill('draft.example.test');
  await address.press('Control+Shift+p');
  await expect(page.getByRole('dialog', { name: '命令面板' })).toHaveCount(0);
  await expect(address).toBeFocused();
  await expect(address).toHaveValue('draft.example.test');
  await address.press('Escape');
  await page.evaluate(() => localStorage.setItem('openshell.terminal.appearance', '{'));
  await page.reload();
  const settings = page.getByRole('button', { name: '终端外观' });
  await settings.click();
  const size = page.getByRole('slider', { name: /字号/ });
  await expect(size).toHaveValue('14');
  await size.fill('21');
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }; });
  await page.getByRole('button', { name: '应用', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('无法保存设置');
  await page.keyboard.press('Escape');
  await settings.click();
  await expect(size).toHaveValue('14');
  expect(errors).toEqual([]);
});

async function commandSession(page: Page) {
  await page.addInitScript(() => localStorage.setItem('openshell.snippets', JSON.stringify([
    { id: '1', name: '查看负载', command: 'echo 负载\r\n', group: '' },
    { id: '2', name: '多行', command: 'pwd\nls', group: '' },
    { id: '3', name: '磁盘检查', command: 'df -h /data', group: '检查' },
    { id: '4', name: '控制符', command: 'echo\u0003abc', group: '' },
  ])));
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  await expect(page.getByRole('button', { name: '命令输入', exact: true })).toBeVisible();
  return errors;
}

test('双击命令片段仅填入一次，控制符与多行只预览', async ({ page }) => {
  const errors = await commandSession(page);
  const item = page.getByRole('button', { name: '填入片段 查看负载' });
  await item.click();
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  await item.dblclick();
  const id = (await calls(page, 'ssh_connect_saved'))[0].args.id;
  await expect.poll(() => calls(page, 'ssh_input')).toMatchObject([{ args: { id, bytes: [...new TextEncoder().encode('echo 负载')] } }]);
  await expect(page.getByLabel('SSH 终端输入')).toBeFocused();
  await page.getByRole('button', { name: '填入片段 多行' }).press('Enter');
  const draft = page.getByRole('textbox', { name: '命令输入', exact: true });
  await expect(draft).toHaveValue('pwd\nls');
  await draft.press('Enter');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await draft.fill('');
  await page.getByRole('button', { name: '填入片段 控制符' }).dblclick();
  await expect(draft).toHaveValue('echo\u0003abc');
  await expect(page.getByRole('button', { name: '填入', exact: true })).toBeDisabled();
  expect(await calls(page, 'ssh_input')).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('命令输入支持本地片段和常用命令补全，确认前不发送', async ({ page }) => {
  const errors = await commandSession(page);
  await page.getByRole('button', { name: '命令输入', exact: true }).click();
  const draft = page.getByRole('textbox', { name: '命令输入', exact: true });
  await draft.fill('docker p');
  await draft.press('ArrowDown');
  await draft.press('Tab');
  await expect(draft).toHaveValue('docker ps -a');
  await draft.evaluate(async (field: HTMLTextAreaElement) => {
    field.select();
    await new Promise(requestAnimationFrame);
  });
  await page.keyboard.insertText('检查 磁盘');
  await expect(draft).toHaveValue('检查 磁盘');
  await page.getByRole('option', { name: /df -h/ }).click();
  await expect(draft).toHaveValue('df -h /data');
  await draft.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  await draft.press('Enter');
  await expect.poll(() => calls(page, 'ssh_input')).toMatchObject([{ args: { bytes: [...new TextEncoder().encode('df -h /data\r')] } }]);
  await draft.fill('docker');
  await draft.press('Escape');
  await expect(page.getByRole('listbox', { name: '命令建议' })).toHaveCount(0);
  await draft.press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(page.getByLabel('SSH 终端输入')).toBeFocused();
  expect(errors).toEqual([]);
});

test('命令输入历史默认关闭，同主机两个会话互不共享', async ({ page }) => {
  const errors = await commandSession(page);
  const open = page.getByRole('button', { name: '命令输入', exact: true });
  const remember = page.getByRole('checkbox', { name: '本会话记忆' });
  const draft = page.getByRole('textbox', { name: '命令输入', exact: true });
  await open.click();
  await expect(remember).not.toBeChecked();
  await remember.check();
  await draft.fill('echo local-only');
  await draft.press('Enter');
  await draft.fill('echo loc');
  await expect(page.getByRole('option', { name: /local-only/ })).toBeVisible();
  const tabs = page.getByRole('tab', { name: `${host.name}，已连接` });
  await tabs.first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制会话' }).click();
  await expect(tabs).toHaveCount(2);
  await open.click();
  await expect(remember).not.toBeChecked();
  await draft.fill('echo loc');
  await expect(page.getByRole('option', { name: /local-only/ })).toHaveCount(0);
  await tabs.first().click();
  await remember.uncheck();
  await draft.fill('echo lo');
  await expect(page.getByRole('option', { name: /local-only/ })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('local-only');
  expect(errors).toEqual([]);
});

test('只在当前终端查找中文输出，查找和导航不发送给 SSH', async ({ page }) => {
  const errors = await start(page, 'switch');
  const actions = await selectHost(page);
  await actions.getByRole('button', { name: '连接终端' }).click();
  await expect.poll(async () => (await calls(page, 'ssh_ack')).length).toBe(1);
  const input = page.getByRole('textbox', { name: 'SSH 终端输入' });
  await expect(input).toBeFocused();
  const size = await page.locator('.terminal-mount').boundingBox();
  await page.keyboard.press('Control+Shift+f');
  const search = page.getByRole('textbox', { name: '查找终端输出' });
  await expect(search).toBeFocused();
  await search.fill('不存在');
  await expect(page.getByText('无匹配')).toBeVisible();
  await search.fill('[日志]');
  await expect(page.getByText('无匹配')).toBeHidden();
  const selection = page.locator('.xterm-selection > div').first();
  await expect(selection).toBeVisible();
  const first = await selection.boundingBox();
  await search.press('Enter');
  await expect.poll(async () => (await selection.boundingBox())?.y).toBeGreaterThan(first!.y);
  await search.press('Shift+Enter');
  await expect.poll(async () => selection.boundingBox()).toEqual(first);
  await expect(page.getByRole('button', { name: '关闭查找' })).toBeInViewport({ ratio: 1 });
  expect(await page.locator('.terminal-mount').boundingBox()).toEqual(size);
  await search.press('Escape');
  await expect(input).toBeFocused();
  await expect(selection).toBeHidden();
  await page.getByRole('button', { name: '查找终端输出' }).click();
  await expect(search).toHaveValue('');
  await page.getByRole('button', { name: '关闭查找' }).click();
  await expect(input).toBeFocused();
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  await page.keyboard.press('Control+f');
  await expect.poll(async () => (await calls(page, 'ssh_input')).length).toBe(1);
  expect(errors).toEqual([]);
});

test('同一主机的两个终端分别保留查找内容和输入焦点', async ({ page }) => {
  const errors = await start(page, 'switch');
  const search = page.getByRole('textbox', { name: '查找终端输出' });
  const sessions = page.getByRole('tab', { name: `${host.name}，已连接` });
  for (const term of ['首行', '末行']) {
    await page.getByRole('tab', { name: '工作区' }).click();
    const actions = await selectHost(page);
    await actions.getByRole('button', { name: '连接终端' }).click();
    await page.getByRole('button', { name: '查找终端输出' }).click();
    await expect(search).toHaveValue('');
    await search.fill(term);
  }
  await sessions.first().click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('首行');
  await search.press('Escape');
  await sessions.last().click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('末行');
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('键盘选择主机，从终端打开独立的 SFTP 并核对指纹', async ({ page }) => {
  const errors = await start(page, 'trust');
  const actions = await selectHost(page);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await actions.getByRole('button', { name: '连接终端' }).press('Enter');
  const terminalTab = page.getByRole('tab', { name: `${host.name}，已连接` });
  await expect(terminalTab).toBeVisible();
  const terminalInput = page.getByRole('textbox', { name: 'SSH 终端输入' });
  await expect(terminalInput).toBeFocused();
  await page.keyboard.press('Tab');
  await expect.poll(async () => (await calls(page, 'ssh_input')).length).toBe(1);
  await page.keyboard.press('Control+Shift+F6');
  await expect(page.getByRole('button', { name: '打开 SFTP' })).toBeFocused();
  await page.keyboard.press('Enter');
  const right = page.getByRole('region', { name: `右侧 · ${host.name}` });
  await expect(right).toBeVisible();
  expect(await calls(page, 'sftp_connect')).toHaveLength(0);
  await right.getByRole('button', { name: '连接 SFTP' }).click();
  await expect(right.getByRole('heading', { name: '确认主机指纹' })).toBeFocused();
  await expect(right.getByText(fingerprint)).toBeVisible();
  await right.getByRole('button', { name: '信任并重新连接' }).click();
  await expect(right.getByRole('grid')).toBeVisible();
  const ssh = await calls(page, 'ssh_connect_saved');
  const sftp = await calls(page, 'sftp_connect');
  expect(ssh).toHaveLength(1);
  expect(sftp.map(({ args }) => args.request)).toMatchObject([
    { hostId: host.id, confirmedFingerprint: null }, { hostId: host.id, confirmedFingerprint: fingerprint },
  ]);
  expect(sftp.every(({ args }) => args.id !== ssh[0].args.id)).toBe(true);
  for (const { args } of sftp) expect(args.request).not.toHaveProperty('jumpSessionId');
  expect(await calls(page, 'ssh_close')).toHaveLength(0);
  await terminalTab.click();
  await expect(terminalTab).toHaveAttribute('aria-selected', 'true');
  await expect(terminalInput).toBeFocused();
  await page.keyboard.press('Control+Shift+F6');
  await page.keyboard.press('Enter');
  await expect(right.getByRole('grid')).toBeVisible();
  expect(await calls(page, 'sftp_connect')).toHaveLength(2);
  expect(await calls(page, 'sftp_disconnect')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('从主机卡片打开 SFTP 时不悄悄替换正在浏览的位置', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await chooseLocal(page, '右');
  await page.getByRole('tab', { name: '工作区' }).click();
  await page.getByRole('button', { name: `主机 ${host.name}`, exact: true }).click();
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(0);
  await page.getByRole('group', { name: `${host.name} 的连接操作` }).getByRole('button', { name: '打开 SFTP' }).click();
  await expect(page.getByRole('heading', { name: `切换到 ${host.name}` })).toBeFocused();
  await page.getByRole('button', { name: '保留当前位置' }).press('Enter');
  await expect(page.getByRole('button', { name: '选择右侧位置' })).toBeFocused();
  await expect(page.getByRole('grid').filter({ hasText: files[0] })).toBeVisible();
  expect(await calls(page, 'sftp_local_close')).toHaveLength(0);
  expect(await calls(page, 'sftp_connect')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('SFTP 目录筛选、定位、属性和多选路径复制只使用当前快照', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: (text: string) => Object.assign(window, { copied: text }) } });
  });
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await chooseLocal(page, '左');
  const pane = page.getByRole('region', { name: '左侧 · 本地' });
  const rows = pane.locator('tbody tr');
  await rows.first().press('Control+f');
  const search = pane.getByLabel('搜索当前目录');
  await expect(search).toBeFocused();
  await pane.getByLabel('筛选文件类型').selectOption('文件夹');
  await expect(rows).toHaveCount(0);
  await pane.getByLabel('筛选文件类型').selectOption('文件');
  await search.fill('RETRY');
  await search.press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toBeFocused();
  await rows.first().press('Alt+Enter');
  const dialog = page.getByRole('dialog', { name: '文件属性' });
  await expect(dialog).toContainText('/local/03-retry.txt');
  await expect(dialog).toContainText('32 字节');
  await dialog.getByText('关闭').click();
  await search.press('Escape');
  await rows.first().press('Control+a');
  await expect(pane.getByText('已知文件大小 96 B')).toBeVisible();
  await rows.first().press('Control+c');
  await expect(pane.getByText('已复制 3 条路径。')).toBeVisible();
  expect(await page.evaluate(() => (window as any).copied)).toEqual(files.map(name => '/local/' + name).join('\n'));
  expect(await calls(page, 'sftp_local_list')).toHaveLength(0);
  expect(await calls(page, 'sftp_copy')).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('SFTP 常用目录仅本次连接有效，重新选择授权后清空', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.getByRole('tab', { name: 'SFTP' }).click();
  await chooseLocal(page, '左');
  const pane = page.getByRole('region', { name: '左侧 · 本地' });
  await pane.getByLabel('收藏当前目录').click();
  await expect(pane.getByLabel('常用目录')).toContainText('/local');
  await expect(page.getByLabel('常用目录')).toHaveCount(1);
  await page.getByLabel('选择左侧位置').click();
  await page.getByRole('button', { name: '选择本地文件夹' }).click();
  await expect(pane.getByLabel('常用目录')).toHaveCount(0);
  expect(await calls(page, 'sftp_local_close')).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('SFTP 回传提示远端冲突，状态检测失败后禁止沿用旧状态', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (command: string, args: any) => {
      if (command === 'sftp_connect') return { type: 'ready', directory: { path: '/test', entries: [{ name: 'note.txt', kind: 'file', size: 0, modified: null, permissions: 420 }] } };
      if (command === 'sftp_edit_open') return { editId: 'editor' };
      if (command === 'sftp_edit_status') {
        if ((window as any).failedCheck) throw '无法检测副本';
        return { connected: true, changed: true };
      }
      if (command === 'sftp_edit_upload') throw '远程文件已更改，未覆盖。';
      return invoke(command, args);
    };
  });
  await (await selectHost(page)).getByText('打开 SFTP').click();
  await page.getByRole('button', { name: '连接 SFTP' }).click();
  const row = page.getByRole('row').filter({ hasText: 'note.txt' });
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '文件属性' }).click();
  await expect(page.getByRole('dialog')).toContainText('0644');
  await page.keyboard.press('Escape');
  await row.press('Enter');
  const upload = page.getByText('回传修改');
  await upload.click();
  await expect(page.getByText(/远程文件已更改，未覆盖/)).toBeVisible();
  await page.evaluate(() => { (window as any).failedCheck = true; });
  await page.getByText('重新检测').click();
  await expect(upload).toBeDisabled();
  await expect(page.getByText('检测失败', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('SFTP 批量重试确认仅覆盖安全任务，结果不明的记录保留', async ({ page }) => {
  const errors = await start(page, 'queue');
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const original = ipc.invoke;
    let count = 0;
    ipc.invoke = async (command: string, args: any) => {
      if (command !== 'sftp_copy') return original(command, args);
      (window as any).openshellCalls.push({ command, args });
      if (++count === 1) throw '结果不明';
      if (count === 2) return { type: 'disconnected', targetClosed: true, sourceClosed: false, retryable: true, message: '已清理临时文件' };
      return { type: 'saved', name: args.name };
    };
  });
  await (await selectHost(page)).getByText('打开 SFTP').click();
  await page.getByRole('button', { name: '连接 SFTP' }).click();
  await chooseLocal(page, '左');
  const first = page.getByRole('row').filter({ hasText: files[0] });
  await first.press('Control+a');
  await first.press('Control+Shift+c');
  await expect(page.locator('#sftp-queue-summary')).toHaveText('3 项失败');
  await page.getByRole('button', { name: '重新连接 SFTP' }).click();
  const batch = page.getByRole('button', { name: '重试 2 项', exact: true });
  await batch.click();
  const dialog = page.getByRole('dialog', { name: '确认批量重试' });
  await expect(dialog).not.toContainText(files[0]);
  await dialog.getByText('取消').click();
  expect(await calls(page, 'sftp_copy')).toHaveLength(2);
  await batch.click();
  await dialog.getByText('确认重试').click();
  await expect(page.locator('#sftp-queue-summary')).toHaveText('1 项失败 · 2 项已完成');
  expect((await calls(page, 'sftp_copy')).slice(2).map(c => [c.args.name, c.args.conflict])).toEqual([[files[1], 'ask'], [files[2], 'ask']]);
  await page.getByLabel('筛选传输状态').selectOption('已完成');
  await page.getByText('清除筛选内已结束').click();
  await expect(page.locator('#sftp-queue-summary')).toHaveText('1 项失败');
  await expect(page.getByText('结果不明', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('队列摘要和异常排序区分可重试与须核对目标，重试重新检查冲突', async ({ page }) => {
  const errors = await start(page, 'queue');
  await (await selectHost(page)).getByRole('button', { name: '打开 SFTP' }).click();
  await page.getByRole('button', { name: '连接 SFTP' }).click();
  await chooseLocal(page, '左');
  const list = page.getByRole('grid').filter({ hasText: files[0] });
  await list.getByRole('row').filter({ hasText: files[0] }).click();
  const last = list.getByRole('row').filter({ hasText: files[2] });
  await last.click({ modifiers: ['Shift'] });
  await expect(list.getByRole('row', { selected: true })).toHaveCount(files.length);
  await page.getByRole('region', { name: '左侧 · 本地' }).getByRole('button', { name: '更多文件操作' }).click();
  await page.getByRole('menuitem', { name: '复制到另一栏' }).click();
  const summary = page.locator('#sftp-queue-summary');
  const details = page.getByRole('region', { name: '传输详情' });
  const rows = details.getByRole('listitem');
  await expect(summary).toHaveText('2 项失败 · 1 项已完成');
  await expect(rows.nth(0)).toContainText('不可从队列重试');
  await expect(rows.nth(0)).toContainText('如果无法确认写入结果');
  await expect(rows.nth(0)).toContainText('/remote/workspace');
  await expect(rows.nth(0).getByRole('button', { name: /重试/ })).toHaveCount(0);
  await expect(rows.nth(1)).toContainText('等待恢复原位置');
  await expect(rows.nth(1)).toContainText('远程文件未发布，临时文件已清理。');
  await expect(rows.nth(2)).toContainText(files[0]);
  await details.getByLabel('筛选传输状态').selectOption('失败');
  await expect(rows).toHaveCount(2);
  await details.getByLabel('搜索传输任务').fill('发布应答');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('不可从队列重试');
  await details.getByLabel('筛选传输状态').selectOption('可重试');
  await expect(rows).toHaveCount(0);
  await details.getByText('显示全部').click();
  await expect(rows).toHaveCount(3);
  const queueToggle = page.getByRole('button', { name: '传输队列' });
  await queueToggle.click();
  await expect(details).toBeHidden();
  await expect(summary).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '重新连接 SFTP' }).click();
  await queueToggle.click();
  const retry = details.getByRole('button', { name: `重试 ${files[2]}` });
  await expect(retry).toBeVisible();
  expect((await calls(page, 'sftp_copy')).map(({ args }) => args.name)).toEqual(files);
  await retry.press('Enter');
  await expect(details.getByRole('heading', { name: '传输详情' })).toBeFocused();
  await expect(summary).toHaveText('1 项冲突 · 1 项失败 · 1 项已完成');
  await expect(rows.first()).toContainText('名称冲突');
  await details.getByLabel('筛选传输状态').selectOption('已完成');
  await expect(rows).toHaveCount(1);
  await page.getByText('查看 1 项冲突').click();
  await expect(rows.first()).toContainText('名称冲突');
  await expect(rows.first().getByRole('button', { name: '保留两者' })).toBeVisible();
  await rows.first().getByRole('button', { name: '替换…' }).click();
  await expect(rows.first().getByRole('button', { name: '取消' })).toBeFocused();
  await rows.first().getByRole('button', { name: '取消' }).press('Enter');
  await expect(rows.first().getByRole('button', { name: '确认替换' })).toHaveCount(0);
  const replace = rows.first().getByRole('button', { name: '替换…' });
  await expect(replace).toBeFocused();
  await expect(replace).toBeInViewport({ ratio: 1 });
  await expect.poll(() => replace.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })).toBe(true);
  const transfers = await calls(page, 'sftp_copy');
  expect(transfers).toHaveLength(4);
  expect(transfers.at(-1)?.args).toMatchObject({ name: files[2], conflict: 'ask' });
  expect(errors).toEqual([]);
});

test('四屏模板按别名保留独立会话，恢复行列比例且缺少标签时不自动连接', async ({ page }) => {
  const errors = await start(page, 'switch');
  await (await selectHost(page)).getByText('连接终端').click();
  const tabs = page.getByRole('tab', { name: /，已连接$/ });
  async function menu(index: number, name: string) {
    await tabs.nth(index).press('Shift+F10');
    await page.getByRole('menuitem', { name }).click();
  }
  async function rename(index: number, alias: string) {
    await menu(index, '重命名标签');
    const field = page.getByRole('textbox', { name: '标签名称' });
    await field.fill(alias);
    await field.press('Enter');
  }
  async function templates() {
    await page.keyboard.press('Control+Shift+P');
    await page.getByRole('combobox', { name: '搜索命令、标签和主机' }).fill('工作区模板');
    await page.keyboard.press('Enter');
  }
  for (let i = 0; i < 3; i++) {
    await menu(i, '复制会话');
    await expect(tabs).toHaveCount(i + 2);
  }
  await menu(0, '与当前终端左右分屏');
  await menu(1, '加入当前分屏');
  await menu(2, '加入当前分屏');
  await rename(0, '日志');
  await rename(3, '监控');
  const cols = page.getByRole('separator', { name: '调整分屏列宽' });
  const rows = page.getByRole('separator', { name: '调整分屏行高' });
  await cols.press('ArrowLeft');
  await rows.press('ArrowDown');
  await templates();
  await page.getByLabel('模板名称').fill('四台终端');
  await page.getByText('保存当前分屏').click();
  const slot = { hostId: host.id };
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('openshell.splitTemplates')!))).toEqual([
    { name: '四台终端', slots: [{ ...slot, alias: '监控' }, { ...slot, alias: '日志' }, slot, slot], axis: 'row', width: 45, height: 55 },
  ]);
  await page.keyboard.press('Escape');
  await cols.press('Enter');
  await rows.press('Enter');
  await page.getByText('退出分屏').first().click();
  await rename(3, '临时');
  await templates();
  const apply = page.getByText('应用布局和别名');
  await apply.click();
  await expect(cols).toHaveAttribute('aria-valuenow', '45');
  await expect(rows).toHaveAttribute('aria-valuenow', '55');
  await expect(page.locator('.session-pane[data-position]')).toHaveCount(4);
  await expect(tabs.first()).toHaveAccessibleName('日志，已连接');
  await expect(tabs.last()).toHaveAccessibleName('监控，已连接');
  await menu(1, '关闭标签');
  await templates();
  await expect(apply).toBeDisabled();
  await expect(page.getByText('打开连接选项')).toHaveCount(1);
  expect(await calls(page, 'ssh_connect_saved')).toHaveLength(4);
  expect(await calls(page, 'ssh_input')).toHaveLength(0);
  expect(errors).toEqual([]);
});
