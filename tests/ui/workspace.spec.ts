import { expect, test, type Page } from '@playwright/test';

const host = { id: 'saved-host', name: '杭州生产服务区 · 长名称主机', host: 'shell.example.test', port: 2222, username: 'operator', authMethod: 'password', hasStoredCredential: true };
const fingerprint = 'SHA256:fixture-fingerprint';
const files = ['01-completed.txt', '02-check-target.txt', '03-retry.txt'];

type Call = { command: string; args: { id?: string; request?: { hostId: string; confirmedFingerprint: string | null }; name?: string; conflict?: string } };

async function start(page: Page, scenario: 'trust' | 'switch' | 'queue' | 'library') {
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript(({ host, fingerprint, files, scenario }) => {
    type Channel = { id: number };
    type Args = { id: string; localPort: number; remotePort: number; name: string; conflict: string; path: string; request: { hostId?: string; confirmedFingerprint: string | null }; onEvent: Channel };
    const calls: Call[] = [];
    const rules = new Map<string, { localPort: number; remotePort: number; failures: number }[]>();
    const callbacks = new Map<number, (data: unknown) => void>();
    let nextCallback = 0;
    let retries = 0;
    const directory = (path: string, names: string[] = []) => ({
      path, parent: null, truncated: false,
      entries: names.map((name) => ({ name, kind: 'file', size: 32, modified: null })),
    });
    Object.assign(window, { openshellCalls: calls, isTauri: true, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback(callback: (data: unknown) => void) { callbacks.set(++nextCallback, callback); return nextCallback; },
      unregisterCallback(id: number) { callbacks.delete(id); },
      async invoke(command: string, args: Args) {
        calls.push({ command, args });
        switch (command) {
          case 'hosts_list': return scenario === 'library' ? [
            { ...host, group: '生产环境', tags: ['服务'] },
            { ...host, name: '数据仓库', host: 'db.example.test', id: 'database', group: '生产环境', tags: ['数据'] },
            { ...host, name: '测试节点', host: 'test.example.test', id: 'test', group: '开发环境', tags: ['服务'] },
          ] : [host];
          case 'session_logs_list': return [{ id: 'log1', username: 'ops', host: 'log.test', port: 22, startedAt: 1234, sizeBytes: 100, active: false }];
          case 'session_logs_read': return '测试日志内容';
          case 'session_logs_delete': return;
          case 'keys_list': case 'known_hosts_list': return [];
          case 'monitor_collect':
            if (scenario !== 'library') throw '测试环境未提供采样数据';
            return { type: 'overview', sampled_at_unix_seconds: 100, uptime_millis: 12000, cpu_cores: [], cpu_total: {},
              memory: { total_bytes: 1024, available_bytes: 256, swap_total_bytes: 1024, swap_free_bytes: 512 },
              root_filesystem: { total_bytes: 1073741824, available_bytes: 0 }, load: { one: 1, five: 2, fifteen: 3 } };
          case 'monitor_cancel': return;
          case 'hosts_delete': return { cleanupPending: false };
          case 'hosts_save': return { profile: { ...args.request, id: 'created', hasStoredCredential: false }, cleanupPending: false };
          case 'ssh_connect':
          case 'ssh_connect_saved': {
            const emit = callbacks.get(args.onEvent.id)!;
            if (scenario === 'library' && args.request.hostId === 'test') {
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
            if (scenario === 'trust' && args.request.confirmedFingerprint !== fingerprint) return { type: 'unknownHost', fingerprint };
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

test('自定义命令面板快捷键，清屏和已存凭据重连不重放输入', async ({ page }) => {
  const errors = await start(page, 'switch');
  await page.getByLabel('应用设置', { exact: true }).click();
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
  await page.getByRole('button', { name: '应用设置', exact: true }).click();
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
  const settings = page.getByRole('button', { name: '应用设置', exact: true });
  await expect(root).toHaveAttribute('data-mode', 'mixed');
  await expect(root).toHaveCSS('color-scheme', 'light');
  await settings.click();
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
  await settings.click();
  await page.getByRole('button', { name: '跟随系统' }).click();
  await page.reload();
  await expect(root).toHaveAttribute('data-mode', 'system');
  await settings.click();
  await page.getByRole('button', { name: /混合/ }).click();
  await page.reload();
  await expect(root).toHaveAttribute('data-mode', 'mixed');
  expect(errors).toEqual([]);
});

test('应用设置跟随系统、固定主题与紧凑布局在刷新后生效', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const errors = await start(page, 'library');
  const root = page.locator('html');
  const settings = page.getByRole('button', { name: '应用设置', exact: true });
  const dialog = page.getByRole('dialog', { name: '应用设置' });
  await expect(root).toHaveCSS('color-scheme', 'light');
  await settings.click();
  await dialog.getByRole('button', { name: '跟随系统' }).click();
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveCSS('color-scheme', 'dark');
  const card = page.getByRole('button', { name: '主机 数据仓库' });
  await expect(card).toBeVisible();
  const height = (await card.boundingBox())!.height;
  await settings.click();
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: '深色' }).click();
  await dialog.getByRole('switch', { name: '紧凑布局' }).check();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await expect(dialog.getByRole('button', { name: /终端外观/ })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: '快捷键' }).click();
  await expect(dialog.getByText('Ctrl + Shift + P')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toBeFocused();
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
  const settings = page.getByRole('button', { name: '应用设置', exact: true });
  const dialog = page.getByRole('dialog', { name: '应用设置' });
  const privacy = dialog.getByRole('button', { name: '隐私' });
  const remember = dialog.getByRole('switch', { name: '记录最近连接' });
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('openshell.hosts.preferences')!).recent);
  const connect = async (name: string) => {
    await page.getByRole('button', { name: `主机 ${name}`, exact: true }).dblclick();
    await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(`${name}，已连接`);
  };
  await connect(host.name);
  await settings.click();
  await privacy.click();
  await remember.uncheck();
  await expect(dialog.getByText(/最近连接 · 1 台/)).toBeVisible();
  await page.reload();
  await connect('数据仓库');
  await settings.click();
  await privacy.click();
  await expect(remember).not.toBeChecked();
  expect(await saved()).toEqual([host.id]);
  await dialog.getByRole('button', { name: '清空最近记录' }).click();
  await expect.poll(saved).toEqual([]);
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: '工作区' }).click();
  await connect(host.name);
  await settings.click();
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

test('概览展示根文件系统可用容量和 Swap 趋势，不将零容量当成缺失', async ({ page }) => {
  const errors = await start(page, 'library');
  await (await selectHost(page)).getByText('连接终端').click();
  await page.getByRole('button', { name: '主机监控' }).click();
  await expect(page.getByText('0 B / 1 GiB', { exact: true })).toBeVisible();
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
    await page.getByRole('button', { name: '应用设置', exact: true }).click();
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
