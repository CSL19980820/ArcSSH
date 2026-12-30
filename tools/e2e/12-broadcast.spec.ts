import { expect, test, type Locator, type Page } from '@playwright/test';
import { ensureDemoHostConnected, focusTerminal, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test.use({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } });

type ChannelState = 'ready' | 'unavailable' | 'unknown';
declare global {
  interface Window {
    broadcastFixture: { ready: number; second: ChannelState; writes: string[][] };
  }
}

async function openBroadcast(page: Page) {
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  // 保留本机演示终端的连接、提示符和尺寸同步。用户输入帧只记录在本页内，绝不发给终端。
  await page.addInitScript(() => {
    const fixture: Window['broadcastFixture'] = { ready: 0, second: 'ready', writes: [[], []] };
    window.broadcastFixture = fixture;
    const NativeSocket = window.WebSocket;
    const nativeState = Object.getOwnPropertyDescriptor(NativeSocket.prototype, 'readyState')!.get!;
    const channels = new Map<string, WebSocket>();
    const identities: string[] = [];
    window.WebSocket = class extends NativeSocket {
      private index = -1;
      constructor(url: string | URL, protocols?: string | string[]) {
        const endpoint = new URL(url, location.href);
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
          throw new Error('广播用例仅允许本机演示通道');
        }
        super(url, protocols);
        if (endpoint.pathname !== '/ws/pty') return;
        const id = endpoint.searchParams.get('shellId')!;
        if (!identities.includes(id)) identities.push(id);
        this.index = identities.indexOf(id);
        Object.defineProperty(this, 'readyState', {
          get: () => this.index === 1 && fixture.second === 'unavailable'
            ? NativeSocket.CONNECTING : nativeState.call(this),
        });
        this.addEventListener('open', () => {
          channels.set(id, this);
          fixture.ready = channels.size;
        });
        this.addEventListener('close', () => {
          if (channels.get(id) === this) channels.delete(id);
          fixture.ready = channels.size;
        });
      }
      send(data: Parameters<WebSocket['send']>[0]) {
        if (this.index >= 0 && data instanceof ArrayBuffer && new Uint8Array(data)[0] === 0) {
          const text = new TextDecoder().decode(new Uint8Array(data, 1));
          if (text.startsWith('# ')) fixture.writes[this.index].push(text);
          if (this.index === 1 && fixture.second === 'unknown') throw new Error('模拟通道回执未知');
          return;
        }
        super.send(data);
      }
    };
  });
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  await focusTerminal(page);
  await page.keyboard.press('Alt+Shift+d');
  await expect(page.locator('.xterm-screen:visible')).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => window.broadcastFixture.ready)).toBe(2);
  await page.keyboard.press('Control+Shift+b');
  await page.getByRole('tab', { name: '整行群发' }).click();
  const input = page.getByRole('textbox', { name: '广播命令' });
  await expect(input).toBeVisible();
  return {
    input,
    writes: () => page.evaluate(() => window.broadcastFixture.writes),
    second: (value: ChannelState) => page.evaluate(mode => { window.broadcastFixture.second = mode; }, value),
    scope: page.getByRole('button', { name: /^(当前标签|自定义) \(\d+\)/ }),
  };
}

async function expectRetryUsable(page: Page, input: Locator, retry: Locator, summary: string) {
  const status = page.getByRole('status', { name: '广播发送状态' });
  await expect(status).toHaveText(summary);
  await expect(status).toBeInViewport({ ratio: 1 });
  await expect(retry).toBeEnabled();
  // 立即检查命中位置。等待可点击会等到悬浮提示自己消失，掩盖遮挡。
  expect(await page.getByText(/^本次已发送/).count()).toBe(0);
  for (const control of [input, retry]) {
    await expect(control).toBeInViewport({ ratio: 1 });
    expect(await control.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      return element.contains(hit);
    })).toBe(true);
  }
}

test('同名分屏可区分，整行群发部分失败只重试未发送的终端', async ({ page }) => {
  const { input, scope, writes, second } = await openBroadcast(page);
  await expect(scope).toContainText('(2)');
  await scope.click();
  await page.getByRole('tab', { name: '自定义窗格' }).click();
  const first = page.getByRole('checkbox', { name: /标签 1 窗格 1$/ });
  const other = page.getByRole('checkbox', { name: /标签 1 窗格 2$/ });
  await expect(first).toBeChecked();
  await expect(other).toBeChecked();
  await other.click();
  await expect(other).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(scope).toContainText('(1)');
  await input.fill('# 仅第一个窗格');
  // 关闭动画结束前已经开始输入，弹层退出时不能把焦点移回目标选择按钮。
  await expect(page.getByRole('tab', { name: '自定义窗格', includeHidden: true })).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(input).toBeFocused({ timeout: 1500 });
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', repeat: true, bubbles: true });
  await expect(input).toHaveValue('# 仅第一个窗格');
  expect(await writes()).toEqual([[], []]);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(await writes()).toEqual([['# 仅第一个窗格\r'], []]);

  await input.fill('# 仍是之前的草稿');
  await scope.click();
  await other.click();
  await page.keyboard.press('Escape');
  await expect(scope).toContainText('(2)');
  await expect(page.getByRole('button', { name: '核对新目标' })).toBeEnabled();
  await input.press('Enter');
  const changedTargets = page.getByRole('dialog', { name: /目标终端已更换/ });
  await expect(changedTargets).toContainText('2 个终端');
  await changedTargets.getByRole('button', { name: '取消' }).click();
  await expect(input).toHaveValue('# 仍是之前的草稿');
  expect(await writes()).toEqual([['# 仅第一个窗格\r'], []]);
  await second('unavailable');
  await input.fill('# 两个窗格');
  await input.press('Enter');
  await expect(input).toHaveValue('# 两个窗格');
  const retry = page.getByRole('button', { name: '重试未发 1' });
  await expectRetryUsable(page, input, retry, '已发 1 · 未发 1');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('# 仅第一个窗格');
  await expect(page.getByRole('status', { name: '广播发送状态' })).toHaveCount(0);
  await input.press('ArrowDown');
  await expect(input).toHaveValue('# 两个窗格');
  await expect(retry).toBeEnabled();
  await scope.click();
  await expect(page.getByText('已发送', { exact: true })).toBeVisible();
  await expect(page.getByText('未发送', { exact: true })).toBeVisible();
  await saveMilestoneScreenshot(page, '12-broadcast-retry');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 520, height: 720 });
  await expectRetryUsable(page, input, retry, '已发 1 · 未发 1');
  await saveMilestoneScreenshot(page, '12-broadcast-retry-narrow');
  await second('ready');
  await retry.click();
  await expect(input).toHaveValue('');
  await expect(page.getByRole('status', { name: '广播发送状态' })).toHaveCount(0);
  expect(await writes()).toEqual([['# 仅第一个窗格\r', '# 两个窗格\r'], ['# 两个窗格\r']]);

  await input.fill('# 未发送的草稿');
  await input.press('Control+Shift+b');
  await expect(input).toHaveCount(0);
  await page.keyboard.press('Control+Shift+b');
  await expect(input).toHaveValue('');
  expect(await writes()).toEqual([['# 仅第一个窗格\r', '# 两个窗格\r'], ['# 两个窗格\r']]);
});

test('广播回执未知时保留草稿，取消确认不补发，确认后只重试结果未知者', async ({ page }) => {
  const { input, writes, second } = await openBroadcast(page);
  const text = '# 结果核对';
  await second('unknown');
  await input.fill(text);
  await input.press('Enter');
  await expect(input).toHaveValue(text);
  const retry = page.getByRole('button', { name: '核实后重试 1' });
  await expectRetryUsable(page, input, retry, '已发 1 · 结果未知 1');
  await retry.click();
  const dialog = page.getByRole('dialog', { name: /结果未知/ });
  await expect(dialog).toContainText('1 个终端');
  await saveMilestoneScreenshot(page, '12-broadcast-unknown');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(input).toHaveValue(text);
  expect(await writes()).toEqual([[text + '\r'], [text + '\r']]);
  await second('ready');
  await retry.click();
  await dialog.getByRole('button', { name: '确认执行' }).click();
  await expect(input).toHaveValue('');
  expect(await writes()).toEqual([[text + '\r'], [text + '\r', text + '\r']]);
});
