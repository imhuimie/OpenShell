import { expect, test, type Page } from '@playwright/test';

const host = { id: 'saved-host', name: '杭州生产服务区 · 长名称主机', host: 'shell.example.test', port: 2222, username: 'operator', authMethod: 'password', hasStoredCredential: true };
const fingerprint = 'SHA256:fixture-fingerprint';
const files = ['01-completed.txt', '02-check-target.txt', '03-retry.txt'];

type Call = { command: string; args: { id?: string; request?: { hostId: string; confirmedFingerprint: string | null }; name?: string; conflict?: string } };

async function start(page: Page, scenario: 'trust' | 'switch' | 'queue') {
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await page.addInitScript(({ host, fingerprint, files, scenario }) => {
    type Channel = { id: number };
    type Args = { id: string; name: string; conflict: string; path: string; request: { confirmedFingerprint: string | null }; onEvent: Channel };
    const calls: Call[] = [];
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
          case 'hosts_list': return [host];
          case 'ssh_connect':
          case 'ssh_connect_saved': {
            const emit = callbacks.get(args.onEvent.id)!;
            emit({ index: 0, message: { type: 'ready' } });
            const bytes = Array.from(new TextEncoder().encode('首行 [日志]\r\n普通输出\r\n末行 [日志]\r\n'));
            emit({ index: 1, message: { type: 'output', sequence: 1, bytes } });
            return;
          }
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
            if (retries++ === 0) return { type: 'disconnected', sourceClosed: false, targetClosed: true, retryable: true, message: '写入前连接已断开。' };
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
