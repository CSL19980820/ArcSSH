import { expect, test } from '@playwright/test';
import { attachErrorWatchers, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test('主机页空闲时不启动助手，首次打开后保留草稿', async ({ page }) => {
  const errors = attachErrorWatchers(page);
  const calls: string[] = [];
  const saved = (await (await page.request.post('/api/ListHosts', { data: { args: [] } })).json()).data.hosts[0];
  const snapshot = { version: 1, activeTabIndex: 0, tabs: [
    { title: '恢复的标签', layout: { type: 'leaf', hostId: saved.id, hostName: saved.name } }
  ] };
  let connections = 0;
  await page.route('**/api/ConnectHost*', route => {
    connections++;
    return route.fulfill({ json: { error: '演示不连接' } });
  });
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: JSON.stringify(snapshot) } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  const driver = { id: 'local-test', name: '本机演示', command: 'demo', enabled: true };
  const responses: Record<string, unknown> = {
    GetPiConfig: { drivers: [driver], activeDriverId: driver.id },
    CheckPiStatus: { available: true },
    ListPendingAiQuestions: [],
    ListAiSessions: [],
    ListPiSkills: [],
    DetectAgentEnvironment: { tools: [] },
    ListAgentModels: { driverId: driver.id, models: [] },
    WarmupAgentDriver: null,
  };
  await page.route('**/api/*', async (route) => {
    const method = new URL(route.request().url()).pathname.split('/').pop()!;
    if (!/Pi[A-Z]|Ai[A-Z]|Agent[A-Z]/.test(method)) return route.fallback();
    calls.push(method);
    await route.fulfill({ json: { data: responses[method] } });
  });
  await waitAppReady(page);
  const tab = page.getByRole('tab').filter({ hasText: '恢复的标签' });
  await expect(tab).toBeVisible();
  // 覆盖原来的 450、500、700、1800 毫秒后台定时任务。
  await page.waitForTimeout(2300);
  const idleCalls = calls.filter(m => m !== 'ListPendingAiQuestions');
  const scripts = await page.evaluate(() =>
    (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
      .filter(r => r.name.endsWith('.js'))
      .map(r => [new URL(r.name).pathname.split('/').pop()!.split('-')[0], r.decodedBodySize] as const)
  );
  console.log('主机页脚本', scripts.length, scripts.reduce((n, [, size]) => n + size, 0),
    '字节，助手请求', idleCalls.length, idleCalls.join(','));
  await page.getByRole('tab', { name: /Grid|网格视图/ }).click();
  const toggle = page.getByRole('button', { name: /^AI (助手|Assistant)$/ });
  const drawer = page.locator('aside').filter({ has: page.getByRole('separator', { name: /AI 助手抽屉宽度|Resize AI drawer width/ }) });
  await toggle.evaluate(button => {
    button.addEventListener('click', () => {
      performance.mark('assistant-click');
      const check = () => {
        if (document.querySelector('aside[aria-hidden="false"] textarea')) {
          performance.mark('assistant-ready');
        } else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }, { once: true });
  });
  await toggle.click();
  await expect(drawer).toBeVisible();
  await page.waitForFunction(() => performance.getEntriesByName('assistant-ready').length > 0);
  const firstOpen = await page.evaluate(() => performance.measure('first-open', 'assistant-click', 'assistant-ready').duration);
  console.log('助手首次显示输入框', firstOpen.toFixed(1), '毫秒');
  await expect.poll(() => calls.includes('WarmupAgentDriver')).toBe(true);
  const editor = drawer.locator('textarea').last();
  await editor.fill('保留这条草稿');
  await toggle.click();
  await expect(drawer).toBeHidden();
  await toggle.click();
  await expect(editor).toHaveValue('保留这条草稿');
  await saveMilestoneScreenshot(page, '15-assistant');
  await page.setViewportSize({ width: 800, height: 550 });
  const search = page.getByPlaceholder(/^(搜索主机|Search hosts)$/);
  await expect(search).toBeVisible();
  const sidebar = page.locator('aside[data-section="vault-sidebar"]');
  await expect(sidebar).toBeHidden();
  const host = page.locator('[data-host-id]').first();
  await search.click({ trial: true });
  await page.getByRole('button', { name: /新建主机|New Host/ }).first().click({ trial: true });
  await host.getByRole('button', { name: /^(连接|Connect|连接主机|Connect host)$/ }).first().click({ trial: true });
  await expect(editor).toHaveValue('保留这条草稿');
  await saveMilestoneScreenshot(page, '15-assistant-narrow');
  await toggle.click();
  await expect(sidebar).toBeVisible();
  expect(idleCalls).toEqual([]);
  expect(scripts.map(([name]) => name)).not.toContain('PiAgentDrawer');
  expect(scripts.map(([name]) => name)).not.toContain('SessionWorkspace');
  expect(calls).toContain('ListPendingAiQuestions');
  expect(calls).not.toContain('DetectAgentEnvironment');
  expect(calls.filter(m => m === 'WarmupAgentDriver')).toHaveLength(1);
  expect(calls.filter(method => method === 'GetPiConfig')).toHaveLength(1);
  await tab.click();
  await expect(page.getByText(/已恢复标签，尚未连接|Tab restored. Not connected/)).toBeVisible();
  expect(connections).toBe(0);
  await saveMilestoneScreenshot(page, '15-restore-ready');
  await page.getByRole('button', { name: /立即重连|Reconnect now/ }).click();
  await expect.poll(() => connections).toBe(1);
  errors.assertZeroErrors();
  errors.detach();
});

test('主机列表失败时可以原地重试，空白工作区输入地址沿用快速连接校验', async ({ page }) => {
  let fail = true;
  let requests = 0;
  await page.route('**/api/NotifyUIReady', route => route.fulfill({ json: { data: null } }));
  await page.route('**/api/ListHosts', async route => {
    if (fail) return route.fulfill({ json: { error: '演示主机库读取失败' } });
    const response = await route.fetch();
    const json = await response.json();
    json.data.hosts = [];
    json.data.groups = [];
    json.data.prefs.language = 'zh-CN';
    json.data.prefs.privacyMask = false;
    await route.fulfill({ response, json });
  });
  await page.route('**/api/QuickConnect', route => {
    requests++;
    return route.fulfill({ json: { error: '演示不连接' } });
  });
  await page.goto('/');
  const list = page.locator('[data-section="host-list"]');
  const retry = list.getByRole('button', { name: /重试|Retry/ });
  await expect(retry).toBeVisible();
  await expect(list).not.toContainText(/No hosts yet|暂无主机/);
  fail = false;
  await retry.click();
  const address = list.getByRole('textbox', { name: '主机地址' });
  await expect(address).toBeVisible();
  await saveMilestoneScreenshot(page, '15-empty-start');
  await page.keyboard.press('Control+f');
  await expect(address).toBeFocused();
  await address.fill('ops@demo.invalid:70000');
  await address.press('Enter');
  await expect(page.locator('#quick-connect-line')).toHaveValue('ops@demo.invalid:70000');
  await expect(page.locator('button[form="quick-connect-form"]')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(address).toHaveValue('ops@demo.invalid:70000');
  const sidebar = page.locator('aside[data-section="vault-sidebar"]');
  await sidebar.getByRole('button', { name: /收藏主机/ }).click();
  await sidebar.getByRole('button', { name: /全部主机/ }).click();
  await expect(address).toHaveValue('ops@demo.invalid:70000');
  await address.fill('ops@demo.invalid:2222');
  await list.getByRole('button', { name: '快速连接' }).click();
  await expect(page.locator('#quick-connect-line')).toHaveValue('ops@demo.invalid:2222');
  await expect(page.locator('button[form="quick-connect-form"]')).toBeEnabled();
  await page.keyboard.press('Escape');
  await list.getByRole('button', { name: '新建主机' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await list.getByRole('button', { name: /导入/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(requests).toBe(0);
});

test('容器标签等待手动重连，容器停用时释放临时会话并可在原标签重试', async ({ page }) => {
  const saved = (await (await page.request.post('/api/ListHosts', { data: { args: [] } })).json()).data.hosts[0];
  const container = { runtimeName: 'podman', containerId: '123456789abc', preferredShell: '/bin/sh' };
  const snapshot = { version: 1, activeTabIndex: 0, tabs: [
    { title: '待恢复的容器', layout: { type: 'leaf', hostId: saved.id, hostName: saved.name, container } }
  ] };
  const opened: unknown[][] = [];
  const closed: string[] = [];
  let connections = 0;
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: JSON.stringify(snapshot) } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await page.route('**/api/ConnectHost*', route => {
    const sessionId = 'temporary-' + ++connections;
    return route.fulfill({ json: { data: {
      sessionId, hostId: saved.id, hostName: saved.name, status: 'connected', initialCwd: '',
      shells: [{ shellId: sessionId + '-main', sessionId, title: '', wsUrl: '', createdAt: 1 }]
    } } });
  });
  await page.route('**/api/OpenContainerShell', route => {
    opened.push(route.request().postDataJSON().args.slice(0, 4));
    return route.fulfill({ json: { error: '演示容器已停止' } });
  });
  await page.route('**/api/CloseSession', route => {
    closed.push(route.request().postDataJSON().args[0]);
    return route.fulfill({ json: { data: null } });
  });
  await waitAppReady(page);
  await page.getByRole('tab').filter({ hasText: '待恢复的容器' }).click();
  await expect(page.getByText(/已恢复标签，尚未连接|Tab restored. Not connected/)).toBeVisible();
  expect(connections).toBe(0);
  const retry = page.getByRole('button', { name: /立即重连|Reconnect now/ });
  for (const n of [1, 2]) {
    await retry.click();
    await expect.poll(() => closed.length).toBe(n);
    await expect(retry).toBeEnabled();
    expect(connections).toBe(n);
    const id = 'temporary-' + n;
    expect(opened[n - 1]).toEqual([id, container.runtimeName, container.containerId, container.preferredShell]);
    expect(closed[n - 1]).toBe(id);
  }
  expect(opened).toHaveLength(2);
  await expect(page.getByText(/演示容器已停止/).first()).toBeVisible();
});
