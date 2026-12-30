import { expect, test, type Page } from '@playwright/test';
import { assertNoHorizontalOverflowAndTruncation, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

const searchField = (page: Page) => page.locator('input[placeholder*="Search name"], input[placeholder*="搜索名称"]').first();

test('输入主机名称后立即回车，连接当前搜索目标', async ({ page }) => {
  await waitAppReady(page);
  const target = page.locator('[data-host-id]', { hasText: '本地演示环境' }).first();
  const expected = await target.getAttribute('data-host-id');
  const requested = page.waitForRequest('**/api/ConnectHost*', { timeout: 5000 });
  await page.route('**/api/ConnectHost*', route => route.fulfill({ json: { error: '已记录连接目标' } }));
  const input = searchField(page);
  // 在同一轮事件中触发输入和回车，避免机器速度影响复现。
  await input.evaluate((element: HTMLInputElement) => {
    element.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, '本地演示环境');
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect((await requested).postDataJSON().args[0]).toBe(expected);
});

test('组内按钮回车只展开或折叠，键盘跳过折叠组', async ({ page }) => {
  await waitAppReady(page);
  await page.getByRole('tab', { name: /Tree|树形分组/ }).click();
  const list = page.locator('[data-section="host-list"]');
  const group = list.locator('button[aria-expanded]').filter({ hasText: '生产集群' });
  await list.focus();
  await page.keyboard.press('ArrowDown');
  const requests: string[] = [];
  await page.route('**/api/ConnectHost*', route => {
    requests.push(route.request().postDataJSON().args[0]);
    return route.fulfill({ json: { error: '已记录连接目标' } });
  });
  await group.press('Enter');
  await expect(group).toHaveAttribute('aria-expanded', 'false', { timeout: 3000 });
  await expect(list.locator('[data-host-id]')).toHaveCount(2);
  const expected = await list.locator('[data-host-id]').first().getAttribute('data-host-id');
  await list.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => requests).toEqual([expected]);
});

test('大主机库切换视图和隐藏时只挂载可见区域', async ({ page }) => {
  await page.route('**/api/ListHosts', async route => {
    const response = await route.fetch();
    const json = await response.json();
    const seed = json.data.hosts[0];
    json.data.prefs.hostViewMode = 'grid';
    json.data.hosts = Array.from({ length: 500 }, (_, i) => ({
      ...seed, id: 'local-' + i, name: '北京生产网关-' + i
    }));
    await route.fulfill({ response, json });
  });
  await page.route('**/api/StartHostProbing', route => route.fulfill({ json: { data: null } }));
  await waitAppReady(page);
  const list = page.locator('[data-section="host-list"]');
  const cards = list.locator('[data-host-id]');
  for (const [mode, name] of [
    ['grid', /Grid|网格视图/], ['monitor', /Monitor|监控看板/],
    ['tree', /Tree|树形分组/], ['list', /List|列表视图/]
  ] as const) {
    await page.getByRole('tab', { name }).click();
    await expect(list).toHaveAttribute('data-host-view', mode);
    await expect(cards.first()).toBeVisible();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(list.locator('[data-host-id="local-499"]')).toBeInViewport();
    const count = await cards.count();
    console.log(String(name), count);
    expect.soft(count).toBeLessThan(100);
    await list.evaluate(el => { el.scrollTop = 0; });
    if (mode === 'grid') {
      await list.evaluate(el => { el.closest('section')!.style.display = 'none'; });
      await page.waitForTimeout(300);
      console.log('hidden', await cards.count());
      expect.soft(await cards.count()).toBeLessThan(100);
      await list.evaluate(el => { el.closest('section')!.style.display = ''; });
      await expect(cards.first()).toBeVisible();
    }
  }
  await page.getByRole('tab', { name: /Grid|网格视图/ }).click();
  await searchField(page).fill('bjsc 499');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toHaveAttribute('data-host-id', 'local-499');
  await assertNoHorizontalOverflowAndTruncation(page, 'host-filter');
  await saveMilestoneScreenshot(page, '05-filter');
});
