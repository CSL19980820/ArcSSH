import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type ConsoleMessage, type Locator, type Page } from '@playwright/test';

export function getScreenshotDir(): string {
  const dir = process.env.ARCSSH_E2E_SCREENSHOT_DIR || path.join(os.tmpdir(), 'arcssh-e2e-screenshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function saveMilestoneScreenshot(page: Page, name: string): Promise<string> {
  const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const filePath = path.join(getScreenshotDir(), `${safeName}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  return filePath;
}

export interface ErrorWatcher {
  consoleErrors: string[];
  pageErrors: string[];
  assertZeroErrors: () => void;
  detach: () => void;
}

export function attachErrorWatchers(page: Page): ErrorWatcher {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];

  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  };
  const onPageError = (err: Error) => {
    pageErrors.push(err?.stack || err?.message || String(err));
  };
  const onResponse = async (resp: import('@playwright/test').Response) => {
    if (resp.status() >= 400) {
      let body = '';
      try {
        body = (await resp.text()).slice(0, 300);
      } catch {
        // ignore body read failures
      }
      httpErrors.push(`${resp.status()} ${resp.url()} :: ${body}`);
    }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);

  return {
    consoleErrors,
    pageErrors,
    assertZeroErrors() {
      expect(
        consoleErrors,
        `console.error detected:\n${consoleErrors.join('\n')}\nHTTP>=400:\n${httpErrors.join('\n')}`
      ).toEqual([]);
      expect(pageErrors, `uncaught pageerror detected:\n${pageErrors.join('\n')}`).toEqual([]);
    },
    detach() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('response', onResponse);
    },
  };
}

export async function assertNoHorizontalOverflowAndTruncation(page: Page, contextLabel: string): Promise<void> {
  const issues = await page.evaluate(() => {
    const problems: string[] = [];
    const docEl = document.documentElement;
    if (docEl.scrollWidth > docEl.clientWidth + 1) {
      problems.push(
        `document horizontal overflow: scrollWidth=${docEl.scrollWidth} > clientWidth=${docEl.clientWidth}`
      );
    }

    const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
    for (const dlg of dialogs) {
      const rect = dlg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > window.innerWidth + 2 || rect.left < -2) {
        problems.push(`dialog outside viewport horizontally: left=${rect.left}, right=${rect.right}`);
      }
      if (dlg.scrollWidth > dlg.clientWidth + 2) {
        problems.push(`dialog horizontal overflow: ${dlg.scrollWidth} > ${dlg.clientWidth}`);
      }
    }

    const selectors = 'button, [role="tab"], [role="menuitem"], h1, h2, h3';
    const els = document.querySelectorAll<HTMLElement>(selectors);
    for (const el of els) {
      if (el.closest('.xterm')) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right < 0 || rect.left > window.innerWidth) continue;

      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;

      // Intentional ellipsis widgets with full tooltip `title` (e.g. long breadcrumbs / host titles)
      const isIntentionalEllipsis =
        el.classList.contains('truncate') ||
        (style.textOverflow === 'ellipsis' && Boolean(el.getAttribute('title')));
      if (isIntentionalEllipsis) continue;

      if (style.overflowX === 'hidden' && el.scrollWidth > el.clientWidth + 3) {
        problems.push(`truncated text in <${el.tagName.toLowerCase()}> "${text.slice(0, 32)}": scrollW=${el.scrollWidth} > clientW=${el.clientWidth}`);
      }
      if (rect.right > window.innerWidth + 2 && !el.closest('[data-radix-scroll-area-viewport]')) {
        problems.push(`element clips viewport right <${el.tagName.toLowerCase()}> "${text.slice(0, 32)}": right=${rect.right.toFixed(1)}`);
      }
    }
    return problems;
  });

  expect(issues, `Layout overflow/truncation issues (${contextLabel}):\n${issues.join('\n')}`).toEqual([]);
}

export async function waitAppReady(page: Page): Promise<void> {
  // cmd/devserver intentionally exposes App methods and omits Wails desktop-only NotifyUIReady.
  await page.route('**/api/NotifyUIReady', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: null }),
    });
  });

  await page.goto('/');
  await expect(page.locator('aside[data-section="vault-sidebar"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-host-id]').first()).toBeVisible({ timeout: 15_000 });
  const allHostsBtn = page
    .locator('aside[data-section="vault-sidebar"] button')
    .filter({ hasText: /All Hosts|全部主机/ })
    .first();
  if (await allHostsBtn.isVisible().catch(() => false)) {
    await allHostsBtn.click();
  }
}

export async function ensureDemoHostConnected(page: Page): Promise<void> {
  const hostItem = page.locator('[data-host-id]', { hasText: '本地演示环境' }).first();
  if (!(await hostItem.isVisible().catch(() => false))) {
    const navHosts = page
      .locator('aside[data-section="vault-sidebar"] nav button')
      .filter({ hasText: /Hosts|主机管理/ })
      .first();
    if (await navHosts.isVisible().catch(() => false)) {
      await navHosts.click();
    }
    const allHostsBtn = page
      .locator('aside[data-section="vault-sidebar"] button')
      .filter({ hasText: /All Hosts|全部主机/ })
      .first();
    if (await allHostsBtn.isVisible().catch(() => false)) {
      await allHostsBtn.click();
    }
    await expect(hostItem).toBeVisible({ timeout: 10_000 });
  }

  await hostItem.hover();
  const connectBtn = hostItem
    .locator('button[aria-label="Connect host"], button[aria-label="连接主机"]')
    .first();
  if (await connectBtn.isVisible().catch(() => false)) {
    await connectBtn.click();
  } else {
    await hostItem.dblclick();
  }

  // First-ever connection to the ephemeral demo SSH host prompts host-key verification.
  const hostKeyDialog = page
    .locator('[role="alertdialog"], [role="dialog"]')
    .filter({ hasText: /确认主机指纹|Verify Host Key/ })
    .first();
  const trustBtn = hostKeyDialog.getByRole('button', { name: /信任并保存|Trust & Save/ });
  // 已信任的演示主机直接进入终端，不必每次空等 5 秒。首次连接仍需处理指纹弹窗。
  const terminalView = page.locator('.xterm-screen:visible').first();
  await expect(trustBtn.or(terminalView).first()).toBeVisible({ timeout: 15_000 });
  if (await trustBtn.isVisible()) await trustBtn.click();

  await expect(terminalView).toBeVisible({ timeout: 15_000 });
  // Wait for demo shell prompt / initial SFTP workspace to settle.
  await page.waitForTimeout(900);
}

export async function focusTerminal(page: Page): Promise<void> {
  const screen = page.locator('.xterm-screen, .xterm').first();
  await expect(screen).toBeVisible({ timeout: 10_000 });
  await screen.click();
  await page.waitForTimeout(100);
}

export async function ensureSftpPaneVisible(page: Page): Promise<Locator> {
  const dropDir = page.locator('[data-sftp-drop-dir]').first();
  if (!(await dropDir.isVisible().catch(() => false))) {
    const toggleBtn = page.locator('button:has-text("展开当前栏文件树"), button[title*="展开当前栏文件树"]').first();
    if (await toggleBtn.isVisible().catch(() => false)) {
      await toggleBtn.click();
    }
    await expect(dropDir).toBeVisible({ timeout: 10_000 });
  }
  return dropDir;
}

export async function resizeFileSidebar(page: Page, pane: Locator, width: number): Promise<void> {
  // 恢复的后台标签也有分隔条，只拖动当前可见的文件栏。
  const resize = page.locator('[role="separator"][aria-controls="sftp-left"]:visible');
  await expect(resize).toBeVisible();
  const box = (await resize.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  await page.mouse.down();
  await page.mouse.move(width, box.y + 80, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await pane.boundingBox())!.width - width)).toBeLessThan(8);
}
