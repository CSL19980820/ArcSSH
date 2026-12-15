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
    await expect(largeViewer).not.toHaveText('', { timeout: 10_000 });
    await page.waitForTimeout(300);

    // Extract a real token from the loaded log preview so full-file search matches reliably.
    const queryToken = await largeViewer.evaluate((el) => {
      const text = (el.textContent || '').trim();
      const preferred = ['INFO', 'WARN', 'ERROR', 'demo', 'started', 'request', 'service', 'health'];
      for (const word of preferred) {
        if (text.includes(word)) return word;
      }
      const match = text.match(/[A-Za-z0-9_-]{4,}/);
      return match ? match[0] : 'demo';
    });

    // Open find bar via Ctrl+F or toolbar button.
    const findBtn = largeViewer.locator('button[title*="查找"], button:has-text("查找")').first();
    if (await findBtn.isVisible().catch(() => false)) {
      await findBtn.click();
    } else {
      await largeViewer.click();
      await page.keyboard.press('Control+f');
    }

    const findInput = largeViewer.locator('input[placeholder*="搜当前窗口"], input[aria-label="查找内容"]').first();
    await expect(findInput).toBeVisible({ timeout: 5_000 });
    await findInput.fill(queryToken);

    // Trigger remote full-file search via button or Enter.
    const fullSearchBtn = largeViewer.locator('button[title="全文件检索 (Enter)"]').first();
    await expect(fullSearchBtn).toBeEnabled({ timeout: 5_000 });
    await fullSearchBtn.click();

    // Wait for remote full-file search summary ("全文件 N 项").
    await expect(largeViewer.getByText(/全文件 \d+\+? 项/)).toBeVisible({ timeout: 12_000 });

    await assertNoHorizontalOverflowAndTruncation(page, 'large-log-sftp-search');
    await saveMilestoneScreenshot(page, '03-large-log-full-search');
    errors.assertZeroErrors();
  } finally {
    errors.detach();
  }
});
