import { expect, test, type Route } from '@playwright/test';
import { ensureDemoHostConnected, ensureSftpPaneVisible, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test.use({ locale: 'zh-CN' });

test('恢复关闭的标签时忽略重复快捷键，连接失败后可从快速连接菜单重试', async ({ page }) => {
  // 演示服务由整套测试共享，不读取或覆盖其他用例的工作区。
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await waitAppReady(page);
  const demo = '本地演示环境';
  const hostId = await page.locator('[data-host-id]', { hasText: demo }).first().getAttribute('data-host-id');
  expect(hostId).toBeTruthy();
  const tab = page.getByRole('tab').filter({ hasText: demo });
  const closeTab = async () => {
    await tab.hover();
    const closed = page.waitForResponse('**/api/CloseSession');
    await tab.getByRole('button', { name: '关闭标签', exact: true }).click();
    const response = await closed;
    expect(response.ok()).toBe(true);
    expect((await response.json()).error).toBeFalsy();
    await expect(tab).toHaveCount(0);
  };

  await ensureDemoHostConnected(page);
  const original = await ensureSftpPaneVisible(page);
  const sessionId = await original.getAttribute('data-sftp-drop-session');
  expect(sessionId).toBeTruthy();
  await closeTab();
  await expect(page.locator('.xterm-screen:visible')).toHaveCount(0);

  const attempts: Route[] = [];
  // 先挂起恢复请求，让后续按键确实落在首次请求尚未返回的时段。
  await page.route('**/api/ConnectHost', route => { attempts.push(route); });
  const quickConnect = page.getByRole('button', { name: '快速连接', exact: true }).first();
  await quickConnect.focus();
  await page.keyboard.press('Control+Shift+t');
  await expect.poll(() => attempts.length).toBe(1);
  await page.keyboard.press('Control+Shift+t');
  await page.keyboard.press('Control+Shift+t');
  expect(attempts[0].request().postDataJSON().args).toEqual([hostId]);
  await attempts[0].fulfill({ json: { error: '演示主机暂时无法连接' } });
  await expect(page.getByText(/演示主机暂时无法连接/).first()).toBeVisible();
  expect(attempts).toHaveLength(1);
  await expect(tab).toHaveCount(0);

  await quickConnect.click();
  const reopen = page.getByRole('menuitem', { name: /恢复关闭的标签/ });
  await expect(reopen).toBeVisible();
  await expect(reopen).toContainText('Ctrl+Shift+T');
  await saveMilestoneScreenshot(page, '10-reopen-retry');
  await reopen.click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1].request().postDataJSON().args).toEqual([hostId]);
  await attempts[1].continue();
  try {
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.xterm-screen:visible')).toHaveCount(1);
    const restored = await ensureSftpPaneVisible(page);
    const newSessionId = await restored.getAttribute('data-sftp-drop-session');
    expect(newSessionId).toBeTruthy();
    expect(newSessionId).not.toBe(sessionId);
    await expect(restored).toHaveAttribute('data-sftp-drop-dir', '/home/ops/workspace');
    await expect(restored.getByText('README.md', { exact: true })).toBeVisible();
    expect(attempts).toHaveLength(2);
  } finally {
    if (await tab.isVisible()) await closeTab();
  }
});
