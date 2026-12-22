import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const saved: unknown[] = [];
    let failed = false;
    Object.assign(window, { saved, isTauri: true, __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback() { return 1; }, unregisterCallback() {},
      async invoke(command: string, args: any) {
        if (command === 'hosts_list') return [{ id: 'a', name: 'old', host: 'old.test', username: 'ops', port: 22, tags: ['old'], authMethod: 'privateKey', hasStoredCredential: true }];
        if (command === 'hosts_save') {
          if (!failed && args.request.name === 'second') { failed = true; throw '写入失败'; }
          saved.push(args.request);
          return { profile: { ...args.request, id: args.request.id ?? args.request.name } };
        }
        if (command.startsWith('ssh_')) saved.push(command);
        return [];
      },
    } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '导入与管理' }).click();
});

test('OpenSSH 预览、取消、部分失败后重试不重复保存或连接', async ({ page }) => {
  const config = 'Host old\n User test\nHost first\n HostName first.test\n User ops\n Port=2222\nHost blocked\n User ops\n ProxyCommand never-execute\nHost second\n User ops\nHost *\n User ignored';
  const source = page.getByLabel(/粘贴 OpenSSH/);
  await source.fill('-----BEGIN OPENSSH PRIVATE KEY-----');
  await expect(page.getByRole('alert')).toContainText('不含私钥');
  await expect(source).toHaveValue('');
  await source.fill('Host invalid\n Port 99999\n User test\nHost no-user\n HostName example.test');
  await expect(page.getByText('确认导入 0 台')).toBeDisabled();
  await source.fill(config);
  await expect(page.getByText(/不支持 ProxyCommand/)).toBeVisible();
  await source.press('Escape');
  expect(await page.evaluate(() => (window as any).saved)).toEqual([]);
  await page.getByRole('button', { name: '导入与管理' }).click();
  await page.getByLabel('或选择配置文件').setInputFiles({ name: 'config', mimeType: 'text/plain', buffer: Buffer.from(config) });
  await page.getByText('确认导入 2 台').click();
  await expect(page.getByRole('alert')).toContainText('已保存 1 台');
  await page.getByText('确认导入 1 台').click();
  await expect(page.getByText('已导入 1 台主机。')).toBeVisible();
  expect(await page.evaluate(() => (window as any).saved)).toEqual([
    { name: 'first', host: 'first.test', port: 2222, username: 'ops', group: null, tags: [], id: null, authMethod: 'password', credential: { type: 'clear' } },
    expect.objectContaining({ name: 'second', port: 22 }),
  ]);
});

test('CSV 预览按选择导入、覆盖目标分组，编辑身份不继承凭据', async ({ page }) => {
  await page.getByLabel(/粘贴 OpenSSH/).fill('name,host,username,tags\nnew,new.test,ops,blue;red\nskip,skip.test,ops,\nold,old.test,ops,');
  await expect(page.getByText(/重复主机/)).toBeVisible();
  await page.getByLabel('目标分组').fill('开发/华东');
  await page.getByRole('checkbox', { name: /skip\.test/ }).uncheck();
  await page.getByText('确认导入 1 台').click();
  await page.getByRole('button', { name: '导入与管理' }).click();
  await page.getByText('批量编辑').click();
  const drawer = page.locator('.host-transfer');
  await drawer.getByLabel(/全选可编辑主机/).check();
  await drawer.getByLabel('端口', { exact: true }).fill('2222');
  await expect(drawer.getByRole('alert')).toContainText('已有保存的凭据');
  await expect(drawer.getByText('保存更改 2 台')).toBeDisabled();
  await drawer.getByLabel(/old.test/).uncheck();
  await drawer.getByLabel('用户名', { exact: true }).fill('dev');
  await drawer.getByLabel('删除标签').fill('red');
  await drawer.getByText('保存更改 1 台').click();
  expect(await page.evaluate(() => (window as any).saved)).toEqual([
    expect.objectContaining({ id: null, host: 'new.test', group: '开发/华东', tags: ['blue','red'], credential: { type: 'clear' } }),
    expect.objectContaining({ id: 'new', host: 'new.test', username: 'dev', port: 2222, tags: ['blue'], credential: { type: 'keep' } }),
  ]);
});

test('批量复制保留原档案且副本不带凭据', async ({ page }) => {
  await page.getByText('批量编辑').click();
  await page.getByLabel(/全选可编辑主机/).check();
  await page.getByLabel('批量复制').check();
  await page.getByText('确认复制 1 台').click();
  expect(await page.evaluate(() => (window as any).saved)).toEqual([
    expect.objectContaining({ id: null, name: 'old 副本', credential: { type: 'clear' } }),
  ]);
});

test('批量筛选跨搜索保留选择，部分失败只重试剩余主机', async ({ page }) => {
  await page.getByLabel(/粘贴 OpenSSH/).fill('Host first\n User ops');
  await page.getByText('确认导入 1 台').click();
  await page.getByRole('button', { name: '导入与管理' }).click();
  await page.getByText('批量编辑').click();
  const filter = page.getByLabel('筛选批量编辑主机');
  await filter.fill('old.test');
  await page.getByLabel(/全选可编辑主机/).check();
  await filter.fill('first');
  await expect(page.getByText('已选 1 台，其中 1 台不在当前筛选中')).toBeVisible();
  await page.getByLabel(/全选可编辑主机/).check();
  await filter.fill('');
  await page.getByLabel('追加标签').fill('test');
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = (command: string, args: any) => {
      if (command === 'hosts_save' && args.request.id === 'first') {
        ipc.invoke = invoke;
        return Promise.reject('写入失败');
      }
      return invoke(command, args);
    };
  });
  await page.getByText('保存更改 2 台').click();
  await expect(page.getByRole('alert')).toContainText('已保存 1 台');
  await page.getByText('保存更改 1 台').click();
  await expect(page.getByText('已更新 1 台主机。')).toBeVisible();
  expect(await page.evaluate(() => (window as any).saved.map((request: any) => request.id))).toEqual([null, 'a', 'first']);
});

test('导出白名单、JSON 回读与批量编辑保留凭据', async ({ page }) => {
  await page.getByRole('button', { name: '导出', exact: true }).click();
  const exported = JSON.parse(await page.getByLabel('导出配置 JSON').inputValue());
  expect(exported).toEqual([{ name: 'old', host: 'old.test', username: 'ops', port: 22, tags: ['old'] }]);
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await page.getByLabel(/粘贴 OpenSSH/).fill(JSON.stringify([{ ...exported[0], name: 'new', host: 'new.test', id: 'a', credential: {type: 'keep'} }]));
  await page.getByText('确认导入 1 台').click();
  await page.getByRole('button', { name: '导入与管理' }).click();
  await page.getByText('批量编辑').click();
  await page.getByLabel('移至分组').fill('开发');
  await page.getByLabel('追加标签').fill('灰度');
  await page.getByLabel(/全选可编辑主机/).check();
  await page.getByText('保存更改 2 台').click();
  await expect(page.getByText('已更新 2 台主机。')).toBeVisible();
  expect(await page.evaluate(() => (window as any).saved)).toEqual([
    expect.objectContaining({ id: null, credential: { type: 'clear' } }),
    expect.objectContaining({ id: 'a', group: '开发', tags: ['old', '灰度'], authMethod: 'privateKey', credential: { type: 'keep' } }),
    expect.objectContaining({ id: 'new', group: '开发' }),
  ]);
});
