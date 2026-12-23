import { expect, test } from '@playwright/test';
import { exportProfiles, previewConfig, staticHost } from '../../web/host-transfer';

const saved = { id: '1', name: 'Old', host: 'old.test', username: 'ops', port: 22, authMethod: 'password' as const, hasStoredCredential: true };

test('CSV 允许调整列序、引号转义、标签分隔和省略可选列', () => {
  const result = previewConfig('\uFEFFUsername,host,name,port,group,tags\r\nops,APP.test,"A, ""B""",2222,生产,"one,two; three"\r\n', []);
  expect(result).toEqual({ entries: [{ username: 'ops', host: 'app.test', name: 'A, "B"', port: 2222, group: '生产', tags: ['one', 'two', 'three'] }], issues: [] });
  for (const source of ['host,username\napp,ops', '"host","username",name,port\napp,ops,,']) {
    expect(previewConfig(source, []).entries).toEqual([{ name: 'app', host: 'app', username: 'ops', port: 22 }]);
  }
});

test('CSV 缺列、重复列、额外列或敏感列拒绝整份且不回显', () => {
  for (const header of ['name,host', 'name,username', 'host,username,HOST', 'host,username,password', 'host,username,other']) {
    const result = previewConfig(`${header}\napp,ops,redacted`, []);
    expect(result.entries).toEqual([]);
    expect(result.issues.join()).toContain('表头');
    expect(result.issues.join()).not.toContain('redacted');
  }
});

test('CSV 引号破损或跨行时不导入部分行', () => {
  for (const row of ['app,"ops', 'app,op"s', 'app,"op"s', 'app,"op\nother,user\ns"']) {
    const result = previewConfig(`host,username\nok,ops\n${row}`, []);
    expect(result.entries).toEqual([]);
    expect(result.issues.join()).toMatch(/第 3 行.*引号/);
  }
});

test('CSV 跳过无效字段和列数，保留行号及有效行', () => {
  const rows = ['app,ops', 'app,ops,22,,,extra', 'app,,22,,', ',ops,22,,', '*.test,ops,22,,', 'app,ops,1e2,,', 'app,ops,65536,,', `app,ops,22,${'a'.repeat(81)},`, `app,ops,22,,${'x;'.repeat(13)}`];
  const result = previewConfig(['host,username,port,group,tags', ...rows, 'ok,ops,65535,,'].join('\n'), []);
  expect(result.entries).toMatchObject([{ name: 'ok', port: 65535 }]);
  expect(result.issues.map(issue => issue.split('：')[0])).toEqual(rows.map((_, i) => `第 ${i + 2} 行`));
});

test('同时比对现有主机和本批次，分清重复、名称冲突与目标冲突', () => {
  const result = previewConfig('name,host,username\nold,OLD.test.,ops\nOld,new.test,ops\nother,old.test,ops\nnew,[::1],ops\nNEW,::1,ops\nother,::1,ops', [saved]);
  expect(result.entries).toMatchObject([{ name: 'new', host: '::1' }]);
  expect(result.issues).toEqual([/重复/, /名称冲突/, /目标冲突/, /重复/, /目标冲突/].map(pattern => expect.stringMatching(pattern)));
});

test('JSON 保留安全字段与静态地址校验，不继承凭据和 ID', () => {
  const result = previewConfig(JSON.stringify([saved, { ...saved, port: '22' }, { ...saved, host: '%h' }]), []);
  expect(result.entries).toEqual(JSON.parse(exportProfiles([saved])));
  expect(result.issues).toHaveLength(2);
  expect(staticHost('[2001:db8::1]')).toBe('2001:db8::1');
  expect(staticHost('user@app.test')).toBeUndefined();
});

test('保存的跳板引用不能在导出或导入时变成直连', () => {
  const routed = { ...saved, jumpHostId: 'gateway' };
  expect(JSON.parse(exportProfiles([routed]))).toEqual([]);
  expect(previewConfig(JSON.stringify([routed]), []).entries).toEqual([]);
});

test('代理主机不能通过导入导出降级直连', () => {
  const routed = { ...saved, proxy: { kind: 'http' as const, host: 'proxy.test', port: 8080, username: 'demo' } };
  expect(JSON.parse(exportProfiles([routed]))).toEqual([]);
  expect(previewConfig(JSON.stringify([routed]), []).entries).toEqual([]);
});

test('OpenSSH 路由保护覆盖同名段，不影响独立直连主机', () => {
  const result = previewConfig('Host app\n User ops\nHost APP\n ProxyJump=gateway\nHost internal\n User ops\n ProxyCommand ignored\nHost ok\n User ops\n Port=2222\nHost *\n User ignored', []);
  expect(result.entries).toEqual([{ name: 'ok', host: 'ok', username: 'ops', port: 2222 }]);
  expect(result.issues.join()).toContain('不支持 ProxyCommand');
  expect(result.issues.join()).not.toContain('gateway');
});

test('全局、通配符、Match 路由及 Include 不可降级直连', () => {
  const plain = 'Host app\n User ops';
  for (const source of [`ProxyJump gateway\n${plain}`, `${plain}\nHost *\n proxycommand=ignored`, `${plain}\nMatch all\n ProxyJump gateway`, `${plain}\n Include other`, `Host *.test\n Port 2200\n${plain}`]) {
    const result = previewConfig(source, []);
    expect(result.entries).toEqual([]);
    expect(result.issues.join()).toContain('已停止导入');
  }
});
