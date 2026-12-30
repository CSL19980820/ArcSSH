import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflowAndTruncation,
  attachErrorWatchers,
  ensureDemoHostConnected,
  ensureSftpPaneVisible,
  focusTerminal,
  saveMilestoneScreenshot,
  waitAppReady,
} from './helpers/assertions';

test('03 - 打开 SFTP 大日志阅读器并执行全文件检索', async ({ page }) => {
  const errors = attachErrorWatchers(page);
  try {
    await waitAppReady(page);
    await ensureDemoHostConnected(page);
    await ensureSftpPaneVisible(page);

    // Navigate to /home/ops/workspace/logs via double-click on logs row or terminal cd.
    const logsEntry = page.locator('[data-sftp-drop-dir] :text-is("logs")').first();
    if (await logsEntry.isVisible().catch(() => false)) {
      await logsEntry.dblclick();
    } else {
      await focusTerminal(page);
      await page.keyboard.type('cd /home/ops/workspace/logs');
      await page.keyboard.press('Enter');
    }

    await expect(page.locator('[data-sftp-drop-dir="/home/ops/workspace/logs"]').first()).toBeVisible({
      timeout: 10_000,
    });

    const appLogRow = page.locator('[data-sftp-drop-dir="/home/ops/workspace/logs"]', { hasText: 'app.log' })
      .locator('text=app.log')
      .first();
    await expect(appLogRow).toBeVisible({ timeout: 10_000 });

    // Open app.log via context menu -> 打开方式 -> 大文件极速阅读器.
    await appLogRow.click({ button: 'right' });
    const openWithMenu = page.getByText('打开方式').first();
    await expect(openWithMenu).toBeVisible({ timeout: 5_000 });
    await openWithMenu.hover();

    const largeViewerItem = page.getByText('大文件极速阅读器').first();
    await expect(largeViewerItem).toBeVisible({ timeout: 5_000 });
    await largeViewerItem.click();

    const largeViewer = page.locator('[data-large-file-viewer="true"]').first();
    await expect(largeViewer).toBeVisible({ timeout: 12_000 });
    // 工具栏先于文件内容挂载，等待演示日志的真实数据行，避免把编码名当成关键字。
    const queryToken = 'INFO';
    await expect(largeViewer.locator('[data-index]').filter({ hasText: '[INFO] API gateway started' }).first())
      .toBeVisible({ timeout: 10_000 });

    const pane = page.locator('[data-inline-editor-session]:visible');
    const actions = pane.getByRole('group', { name: '文件操作' });
    await expect(actions.getByRole('button')).toHaveCount(3);
    const find = pane.getByRole('button', { name: '查找', exact: true });
    const jump = pane.getByRole('button', { name: '跳行', exact: true });
    const refresh = pane.getByRole('button', { name: /重新加载/ });
    const edit = pane.getByRole('button', { name: '切换编辑', exact: true });
    for (const button of [find, jump, refresh, edit]) {
      await expect(button).toHaveCount(1);
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await saveMilestoneScreenshot(page, '03-log-toolbar');
    await actions.getByRole('button', { name: '更多操作' }).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: '下载文件' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /替换|跳行|重新加载|切换编辑|撤销|复原/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await jump.click();
    const line = largeViewer.getByRole('textbox', { name: '输入目标行号' });
    await expect(line).toBeFocused();
    await line.press('Escape');
    const refreshed = page.waitForResponse('**/api/SftpReadFileChunk*');
    await refresh.click();
    expect((await refreshed).ok()).toBeTruthy();
    await find.click();

    const findInput = largeViewer.locator('input[placeholder*="搜当前窗口"], input[aria-label="查找内容"]').first();
    await expect(findInput).toBeVisible({ timeout: 5_000 });
    await findInput.fill(queryToken);

    // Trigger remote full-file search via button or Enter.
    const fullSearchBtn = largeViewer.locator('button[title="全文件检索 (Enter)"]').first();
    await expect(fullSearchBtn).toBeEnabled({ timeout: 5_000 });
    await fullSearchBtn.click();

    // Wait for remote full-file search summary ("全文件 N 项").
    await expect(largeViewer.getByText(/全文件 [1-9]\d*\+? 项/)).toBeVisible({ timeout: 12_000 });

    await assertNoHorizontalOverflowAndTruncation(page, 'large-log-sftp-search');
    await saveMilestoneScreenshot(page, '03-large-log-full-search');
    // 演示日志只有一行，在编辑上限内，可以直接切回普通模式。
    await edit.click();
    await expect(pane.locator('.cm-content:visible')).toContainText('[INFO] API gateway started');
    await expect(actions.getByRole('button')).toHaveCount(5);
    errors.assertZeroErrors();
  } finally {
    errors.detach();
  }
});
