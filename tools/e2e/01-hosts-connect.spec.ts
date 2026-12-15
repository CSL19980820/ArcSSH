import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflowAndTruncation,
  attachErrorWatchers,
  ensureDemoHostConnected,
  focusTerminal,
  saveMilestoneScreenshot,
  waitAppReady,
} from './helpers/assertions';

test('01 - 主机管理视图切换与连接演示主机', async ({ page }) => {
  const errors = attachErrorWatchers(page);
  try {
    await waitAppReady(page);
    await assertNoHorizontalOverflowAndTruncation(page, 'hosts-initial-grid');

    // Verify seeded demo host groups / records appear.
    await expect(page.locator('[data-host-id]', { hasText: '本地演示环境' }).first()).toBeVisible();
    await expect(page.locator('[data-host-id]', { hasText: '核心网关-01' }).first()).toBeVisible();

    // Switch through all 4 host views (List / Tree / Monitor / Grid).
    const viewSwitchBar = page
      .locator('[role="tablist"][aria-label="Switch host view"], [role="tablist"][aria-label="切换主机视图"]')
      .first();
    await expect(viewSwitchBar).toBeVisible();

    const viewModes = [
      { key: 'list', labels: ['List', '列表视图'] },
      { key: 'tree', labels: ['Tree', '树形分组'] },
      { key: 'monitor', labels: ['Monitor', '监控看板'] },
      { key: 'grid', labels: ['Grid', '网格视图'] },
    ];
    for (const mode of viewModes) {
      const tab = viewSwitchBar
        .locator(mode.labels.map((l) => `button[role="tab"][aria-label="${l}"]`).join(', '))
        .first();
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator('[data-host-id]', { hasText: '本地演示环境' }).first()).toBeVisible();
      await assertNoHorizontalOverflowAndTruncation(page, `hosts-view-${mode.key}`);
    }

    await saveMilestoneScreenshot(page, '01-hosts-views-ready');

    // Filter using the search input and connect to the embedded demo SSH host.
    const searchInput = page
      .locator('input[placeholder*="Search name"], input[placeholder*="搜索名称"]')
      .first();
    await searchInput.fill('本地演示环境');
    await expect(page.locator('[data-host-id]')).toHaveCount(1);

    await ensureDemoHostConnected(page);

    // Confirm active terminal tab & prompt command roundtrip work cleanly.
    await expect(page.locator('.xterm').first()).toBeVisible();
    await focusTerminal(page);
    await page.keyboard.type('cd /home/ops/workspace/logs');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: /当前目录 \/home\/ops\/workspace\/logs/ }).first()).toBeVisible({
      timeout: 10_000,
    });

    await assertNoHorizontalOverflowAndTruncation(page, 'hosts-connected-terminal');
    await saveMilestoneScreenshot(page, '01-hosts-connected');
    errors.assertZeroErrors();
  } finally {
    errors.detach();
  }
});
