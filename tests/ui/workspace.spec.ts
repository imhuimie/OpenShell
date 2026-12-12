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
          case 'ssh_connect_saved': callbacks.get(args.onEvent.id)?.({ index: 0, message: { type: 'ready' } }); return;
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
