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

test('02 - 终端命令输入、目录跟随与安全 cd 提示检查', async ({ page }) => {
  const errors = attachErrorWatchers(page);
  try {
    await waitAppReady(page);
    await ensureDemoHostConnected(page);

    const sftpPane = await ensureSftpPaneVisible(page);
    await expect(sftpPane).toHaveAttribute('data-sftp-drop-dir', /\/home\/ops\/workspace/);

    // Ensure "跟随终端目录" toggle is enabled.
    const followToggleOff = page.locator('button[aria-label="跟随终端目录：已关闭"]');
    if (await followToggleOff.isVisible().catch(() => false)) {
      await followToggleOff.click();
    }
    await expect(page.locator('button[aria-label="跟随终端目录：已开启"]').first()).toBeVisible();

    // Type cd in terminal and verify OSC7 + followCwd updates SFTP panel directory.
    await focusTerminal(page);
    await page.keyboard.type('cd /home/ops/workspace/logs');
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-sftp-drop-dir="/home/ops/workspace/logs"]').first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('[data-sftp-drop-dir="/home/ops/workspace/logs"]')).toContainText('app.log');
    await saveMilestoneScreenshot(page, '02-terminal-cwd-followed');

    // Safe cd guard: leave uncommitted command text on the terminal prompt (no Enter),
    // then invoke "在终端打开此目录" from SFTP context menu; verify warning toast & safe abort.
    await focusTerminal(page);
    await page.keyboard.type('echo KEEP_UNCOMMITTED');

    const logRow = page.locator('[data-sftp-drop-dir="/home/ops/workspace/logs"]', { hasText: 'app.log' })
      .locator('text=app.log')
      .first();
    await logRow.click({ button: 'right' });

    const terminalSubmenu = page.getByRole('menuitem', { name: /终端/ }).first();
    if (await terminalSubmenu.isVisible().catch(() => false)) {
      await terminalSubmenu.hover();
    }
    const cdTerminalItem = page.getByText('在终端打开所在目录').first();
    await expect(cdTerminalItem).toBeVisible({ timeout: 5_000 });
    await cdTerminalItem.click();

    // Assert safety warning toast is displayed ("当前命令行尚有未提交输入，已跳过以免打断" or EN equivalent).
    await expect(
      page.getByText(/未提交输入.*已跳过|Uncommitted input|idle shell prompt|非空闲/i).first()
    ).toBeVisible({ timeout: 5_000 });

    // Clear the uncommitted line via Ctrl+C and run `cd` back to confirm terminal remains responsive.
    await focusTerminal(page);
    await page.keyboard.press('Control+c');
    await page.waitForTimeout(150);
    await page.keyboard.type('cd /home/ops/workspace');
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('button', { name: /当前目录 \/home\/ops\/workspace$/ }).first()
    ).toBeVisible({ timeout: 8_000 });

    await assertNoHorizontalOverflowAndTruncation(page, 'terminal-cwd-complete');
    await saveMilestoneScreenshot(page, '02-safe-cd-guard');
    errors.assertZeroErrors();
  } finally {
    errors.detach();
  }
});
