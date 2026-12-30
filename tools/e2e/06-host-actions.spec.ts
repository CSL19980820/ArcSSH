import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflowAndTruncation, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test('快速连接拒绝旧目标，允许就地修正端口后提交', async ({ page }) => {
  await waitAppReady(page);
  await page.getByRole('button', { name: /快速连接|Quick Connect/i }).first().click();
  await page.getByRole('menuitem', { name: /快速连接|Quick Connect/i }).first().click();
  const line = page.locator('#quick-connect-line');
  const port = page.getByRole('textbox', { name: /^(端口|Port)$/ });
  const host = page.getByRole('textbox', { name: /^(主机地址|Host)$/ });
  const submit = page.locator('button[form="quick-connect-form"]');
  await line.fill('ops@oldbox:2222');
  await expect(host).toHaveValue('oldbox');
  await line.fill('ops@newbox:70000');
  await expect(host).toHaveValue('newbox');
  await expect(port).toHaveValue('70000');
  await expect(submit).toBeDisabled();
  await expect(page.locator('#quick-connect-port-error')).toBeVisible();
  await saveMilestoneScreenshot(page, '06-port-error');
  await port.fill('0');
  await expect(submit).toBeDisabled();
  await port.fill('2200');
  await expect(line).toHaveValue('');
  await expect(submit).toBeEnabled();
  const requested = page.waitForRequest('**/api/QuickConnect');
  await page.route('**/api/QuickConnect', route => route.fulfill({ json: { error: '已记录连接目标' } }));
  await submit.click();
  expect((await requested).postDataJSON().args[0]).toMatchObject({ host: 'newbox', port: 2200, username: 'ops' });
  await expect(port).toHaveValue('2200');
  await expect(submit).toBeEnabled();
});

test('在命令面板和双栏选择中只显示处理后的主机地址', async ({ page }) => {
  await waitAppReady(page);
  const mask = page.getByRole('button', { name: /隐私打码|Privacy Mask/i });
  const list = page.locator('[data-section="host-list"]');
  if ((await mask.getAttribute('aria-pressed')) === 'true') await mask.click();
  // 演示环境的离线主机会在探测错误中返回原始地址，等待这一分支实际渲染。
  await expect(list.locator('[title*="127.0.0.1:1"][title*="connect"]').first()).toBeAttached();
  await mask.click();
  await expect(mask).toHaveAttribute('aria-pressed', 'true');
  await expect(list).not.toContainText('127.0.0.1:');
  await expect(list.locator('[title*="127.0.0.1:"]')).toHaveCount(0);
  await page.keyboard.press('Control+Shift+p');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('option').first()).toBeVisible();
  await expect(dialog).not.toContainText('127.0.0.1:');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const search = page.locator('input[placeholder*="Search name"], input[placeholder*="搜索名称"]').first();
  await search.fill('本地演示环境');
  await search.press('Shift+Enter');
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('127.0.0.1:');
  const filter = dialog.getByRole('textbox');
  await filter.fill('no-such-host-name');
  const open = dialog.getByRole('button', { name: /打开双栏$|Open split$/i });
  await expect(open).toBeDisabled();
  await filter.fill('hxwg');
  await expect(dialog.getByRole('button', { name: /核心网关-01/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(open).toBeEnabled();
  await assertNoHorizontalOverflowAndTruncation(page, 'split-picker');
  await saveMilestoneScreenshot(page, '06-split-picker');
  await page.keyboard.press('Escape');
  await mask.click();
});

test.describe('中文主机工作区', () => {
  test.use({ locale: 'zh-CN' });

  test('组内未命中可保留关键词搜索全部，清除后返回原组', async ({ page }) => {
    await waitAppReady(page);
    const sidebar = page.locator('aside[data-section="vault-sidebar"]');
    await page.getByRole('tab', { name: '网格视图' }).click();
    await expect(page.getByText('离线', { exact: true }).first()).toBeVisible();
    await saveMilestoneScreenshot(page, '06-grid-dark');
    await sidebar.getByText('浅色', { exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper-light');
    await assertNoHorizontalOverflowAndTruncation(page, 'hosts-light');
    await saveMilestoneScreenshot(page, '06-grid-light');
    await sidebar.getByText('生产集群', { exact: true }).first().click();
    const input = page.locator('input[placeholder*="搜索名称"]').first();
    await input.fill('本地演示环境');
    const list = page.locator('[data-section="host-list"]');
    await expect(list.getByText('没有匹配的主机')).toBeVisible();
    await saveMilestoneScreenshot(page, '06-no-result');
    await list.getByRole('button', { name: '搜索全部主机' }).click();
    await expect(input).toHaveValue('本地演示环境');
    await expect(input).toBeFocused();
    await expect(list.locator('[data-host-id]')).toHaveCount(1);
    await expect(list).toContainText('本地演示环境');
    await input.press('Escape');
    await expect(input).toHaveValue('');
    await expect(list.locator('[data-host-id]')).toHaveCount(2);
    await expect(list).not.toContainText('本地演示环境');
    await sidebar.getByText('深色', { exact: true }).click();
  });
});

test('批量连接立即失败后保留选择，可仅重试勾选项', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', err => errors.push(err));
  const attempts: string[] = [];
  await page.route('**/api/ConnectHost*', route => {
    attempts.push(route.request().postDataJSON().args[0]);
    return route.fulfill({ json: { error: '演示连接失败' } });
  });
  await waitAppReady(page);
  const list = page.locator('[data-section="host-list"]');
  const first = list.getByRole('checkbox', { name: /核心网关-01/ });
  const second = list.getByRole('checkbox', { name: /配置节点-01/ });
  await first.click();
  await second.click();
  const connect = page.getByRole('button', { name: /连接选中|Connect Selected/ });
  await connect.click();
  await expect.poll(() => attempts.length).toBe(2);
  await expect(connect).toBeEnabled({ timeout: 3000 });
  await expect(first).toBeChecked();
  await expect(second).toBeChecked();
  await first.click();
  await connect.click();
  await expect.poll(() => attempts.length).toBe(3);
  expect(attempts[2]).toBe(attempts[1]);
  expect(errors).toEqual([]);
});

test.describe('批量操作', () => {
  test.use({ locale: 'zh-CN' });

  test('批量改组和删除各只提交一次，筛选时可核对隐藏选择，失败保留重试', async ({ page }) => {
    test.skip(!!process.env.ARCSSH_E2E_BASE_URL, '仅使用本轮创建的本机演示库');
    const call = async (method: string, ...args: unknown[]) => {
      const response = await page.request.post('/api/' + method, { data: { args } });
      expect(response.ok()).toBe(true);
      const reply = await response.json();
      expect(reply.error).toBeFalsy();
      return reply.data;
    };
    const ids: string[] = [];
    const group = await call('SaveGroup', { name: '批次待核对组', sortOrder: 100 });
    try {
      for (const name of ['测试机房东区', '测试机房西区']) {
        const created = await call('SaveHost', { name, host: '127.0.0.1', port: 1, auth: { username: 'demo' } });
        ids.push(created.id);
      }
      await waitAppReady(page);
      const actions: string[] = [];
      page.on('request', r => {
        const method = new URL(r.url()).pathname.split('/').pop()!;
        if (['ListHosts', 'GetHostForEdit', 'SaveHost', 'MoveHostsToGroup', 'DeleteHosts', 'DeleteHost'].includes(method)) actions.push(method);
      });
      const list = page.locator('[data-section="host-list"]');
      const search = page.locator('input[placeholder*="Search name"], input[placeholder*="搜索名称"]').first();
      const east = list.getByRole('checkbox', { name: /测试机房东区/ });
      const west = list.getByRole('checkbox', { name: /测试机房西区/ });
      await search.fill('测试机房');
      await east.click();
      await west.click();
      await search.fill('东区');
      const hidden = page.getByRole('button', { name: /取消选中隐藏的 1 台|Deselect 1 hidden/ });
      await expect(hidden).toBeVisible();
      await saveMilestoneScreenshot(page, '06-hidden-selection');
      await hidden.click();
      await search.fill('测试机房');
      await expect(east).toBeChecked();
      await expect(west).not.toBeChecked();
      await west.click();
      await page.getByRole('button', { name: /移动分组|Move Group/ }).click();
      await page.getByRole('menuitem', { name: /批次待核对组/ }).click();
      await expect(east).not.toBeChecked();
      expect(actions).toEqual(['MoveHostsToGroup']);
      const hosts: {id:string; groupId:string}[] = (await call('ListHosts')).hosts;
      expect(hosts.filter(h => h.groupId === group.id).map(h => h.id).sort()).toEqual([...ids].sort());
      await east.click();
      await west.click();
      await search.fill('东区');
      const mask = page.getByRole('button', { name: /隐私打码|Privacy Mask/i });
      const wasMasked = (await mask.getAttribute('aria-pressed')) === 'true';
      if (!wasMasked) await mask.click();
      const remove = page.getByRole('button', { name: /删除选中|Delete Selected/ });
      await remove.click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog.getByRole('listitem')).toHaveCount(2);
      await expect(dialog.getByRole('listitem').first()).toContainText('测试机房西区');
      await expect(dialog.getByRole('listitem').first()).toContainText('已隐藏');
      await expect(dialog).not.toContainText('127.0.0.1');
      await saveMilestoneScreenshot(page, '06-confirm-batch');
      const confirm = dialog.getByRole('button', { name: /^(删除|Delete)$/ });
      await dialog.getByRole('button', { name: /^(取消|Cancel)$/ }).click();
      expect(actions).toEqual(['MoveHostsToGroup']);
      await remove.click();
      await page.route('**/api/DeleteHosts', route => route.fulfill({ json: { error: '模拟写入失败' } }), { times: 1 });
      await confirm.click();
      await expect(page.getByText('模拟写入失败').first()).toBeVisible();
      await expect(east).toBeChecked();
      await expect(hidden).toBeVisible();
      await remove.click();
      await confirm.click();
      await expect(east).toHaveCount(0);
      expect(actions).toEqual(['MoveHostsToGroup', 'DeleteHosts', 'DeleteHosts']);
      const after: {id:string}[] = (await call('ListHosts')).hosts;
      expect(after.filter(h => ids.includes(h.id))).toEqual([]);
      ids.length = 0;
      if (!wasMasked) await mask.click();
    } finally {
      if (ids.length) {
        const remaining: {id:string}[] = (await call('ListHosts')).hosts;
        for (const h of remaining) if (ids.includes(h.id)) await call('DeleteHost', h.id);
      }
      await call('DeleteGroup', group.id);
    }
  });
});
