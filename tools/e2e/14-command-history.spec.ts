import { expect, test, type Page } from '@playwright/test';
import { ensureDemoHostConnected, focusTerminal, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test.use({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } });

declare global {
  interface Window {
    historyFixture: { ready: number; writes: string[][] };
  }
}

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(done => { release = done; });
  return { waiting, release };
}

async function openDemo(page: Page) {
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await page.route('**/api/RecordCommandHistory', route => route.fulfill({ json: { data: null } }));
  // 每个测试使用独立浏览器上下文。演示终端只接收尺寸同步，输入帧留在页面里计数。
  await page.addInitScript(() => {
    const fixture: Window['historyFixture'] = { ready: 0, writes: [] };
    window.historyFixture = fixture;
    const sockets = new Set<string>();
    const shells: string[] = [];
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      private index = -1;
      constructor(url: string | URL, protocols?: string | string[]) {
        const endpoint = new URL(url, location.href);
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
          throw new Error('历史用例仅使用本机演示通道');
        }
        super(url, protocols);
        if (endpoint.pathname !== '/ws/pty') return;
        const id = endpoint.searchParams.get('shellId')!;
        if (!shells.includes(id)) {
          shells.push(id);
          fixture.writes.push([]);
        }
        this.index = shells.indexOf(id);
        this.addEventListener('open', () => {
          sockets.add(id);
          fixture.ready = sockets.size;
        });
      }
      send(data: Parameters<WebSocket['send']>[0]) {
        if (this.index >= 0 && data instanceof ArrayBuffer && new Uint8Array(data)[0] === 0) {
          const text = new TextDecoder().decode(new Uint8Array(data, 1));
          if (text.startsWith('# ')) fixture.writes[this.index].push(text);
          return;
        }
        super.send(data);
      }
    };
  });
  await waitAppReady(page);
  const id = await page.locator('[data-host-id]', { hasText: '本地演示环境' }).first().getAttribute('data-host-id');
  expect(id).toBeTruthy();
  await page.evaluate(hostId => {
    const usage = (count: number) => ({ count, lastUsedAt: Date.now() });
    const records = Array.from({ length: 1999 }, (_, index) => ({
      command: '# 示例 日志 ' + index, ...usage(2048), hosts: { other: usage(2048) },
    }));
    localStorage.setItem('arcssh.commandHistory.v1', JSON.stringify([
      ...records, { command: '# 西区 日志', ...usage(2), hosts: { [hostId]: usage(1), other: usage(1) } },
    ]));
  }, id!);
  await ensureDemoHostConnected(page);
  await focusTerminal(page);
  await expect.poll(() => page.evaluate(() => window.historyFixture.ready)).toBe(1);
  return () => page.evaluate(() => window.historyFixture.writes);
}

test('当前主机先筛选，窄窗输入法不会误发，历史只填入焦点窗格', async ({ page }) => {
  const writes = await openDemo(page);
  await page.keyboard.press('Alt+Shift+d');
  await expect.poll(() => page.evaluate(() => window.historyFixture.ready)).toBe(2);
  await page.setViewportSize({ width: 520, height: 720 });
  await expect(page.locator('.xterm-screen:visible')).toHaveCount(2);
  await page.keyboard.press('Control+Shift+r');
  const dialog = page.getByRole('dialog', { name: '命令历史' });
  const input = dialog.getByRole('textbox', { name: '搜索历史命令' });
  await expect(dialog.getByText('# 西区 日志', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/窗格 2/)).toBeVisible();
  const top = (await input.boundingBox())!.y;
  expect((await dialog.boundingBox())!.height).toBeLessThan(200);
  await input.fill('日志 西区');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', repeat: true, bubbles: true });
  await expect(input).toHaveValue('日志 西区');
  expect(await writes()).toEqual([[], []]);
  await expect(dialog.getByRole('button', { name: '填入', exact: true })).toBeInViewport({ ratio: 1 });
  await saveMilestoneScreenshot(page, '14-history-narrow');
  await input.press('Enter');
  await expect(dialog).toHaveCount(0);
  expect(await writes()).toEqual([[], ['# 西区 日志']]);

  await page.keyboard.press('Control+Shift+r');
  await dialog.getByRole('button', { name: '从当前主机移除', exact: true }).click();
  await expect(dialog.getByText('# 西区 日志', { exact: true })).toHaveCount(0);
  await dialog.getByRole('tab', { name: '全部主机' }).click();
  await expect(dialog.getByRole('listitem')).toHaveCount(80);
  expect((await input.boundingBox())!.y).toBeCloseTo(top, 0);
  await input.fill('西区');
  await expect(dialog.getByText('# 西区 日志', { exact: true })).toBeVisible();
  expect((await input.boundingBox())!.y).toBeCloseTo(top, 0);
  expect((await dialog.boundingBox())!.height).toBeLessThan(200);
  expect(await writes()).toEqual([[], ['# 西区 日志']]);
});

test('刷新期间回车不能发送已隐藏的远端记录，多行填入可取消', async ({ page }) => {
  const reply = gate();
  let reads = 0;
  await page.route('**/api/GetRemoteShellHistory', async route => {
    const first = ++reads === 1;
    if (!first) await reply.waiting;
    await route.fulfill({ json: { data: first ? ['# 旧记录'] : ['# 第一行\n# 第二行'] } });
  });
  const writes = await openDemo(page);
  await page.keyboard.press('Control+Shift+r');
  const dialog = page.getByRole('dialog', { name: '命令历史' });
  await dialog.getByRole('tab', { name: '服务端历史' }).click();
  await expect(dialog.getByText('# 旧记录', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '刷新服务端历史' }).click();
  const input = dialog.getByRole('textbox', { name: '搜索历史命令' });
  try {
    await expect(dialog.getByText(/正在读取服务端/)).toBeVisible();
    await input.press('Enter');
    await expect(input).toBeVisible();
    expect(await writes()).toEqual([[]]);
  } finally {
    reply.release();
  }
  await expect(dialog.getByText(/第一行/)).toBeVisible();
  await input.press('Enter');
  const paste = page.getByRole('dialog', { name: /确认粘贴多行内容/ });
  await expect(paste).toBeVisible();
  await paste.getByRole('button', { name: '取消' }).click();
  expect(await writes()).toEqual([[]]);
});

test('大量快捷命令只挂载可视区域，目录和标签可组合查找，保存期间续写不丢草稿', async ({ page }) => {
  const rows = Array.from({ length: 2000 }, (_, index) => ({
    id: String(index + 1), name: '状态查看 ' + (index + 1), body: '# Status ' + (index + 1), shell: 'linux',
    folder: index === 1999 ? '机房/西区' : '机房/东区', tags: index === 1999 ? ['巡检'] : [], pinned: index === 1999,
    createdAt: 1, updatedAt: 1,
  }));
  await page.route('**/api/ListSnippets', route => route.fulfill({ json: { data: rows } }));
  const saved: Array<{ id: string; body: string }> = [];
  const reply = gate();
  await page.route('**/api/SaveSnippet', async route => {
    const submitted = route.request().postDataJSON().args[0];
    saved.push(submitted);
    if (saved.length === 1) await reply.waiting;
    await route.fulfill({ json: { data: { ...submitted, updatedAt: 2 } } });
  });
  const writes = await openDemo(page);
  await page.getByRole('button', { name: '快捷命令', exact: true }).click();
  const input = page.getByRole('textbox', { name: '搜索快捷命令' });
  const mounted = page.locator('[data-snippet-row]');
  await expect(mounted.first()).toBeVisible();
  expect(await mounted.count()).toBeLessThan(30);
  await page.getByRole('button', { name: '仅置顶' }).click();
  await expect(mounted).toHaveCount(1);
  await input.fill('西区 巡检 STATUS');
  await expect(mounted).toContainText('状态查看 2000');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true });
  await expect(input).toBeVisible();
  await saveMilestoneScreenshot(page, '14-snippets-filtered');
  await input.fill('');
  await page.getByRole('button', { name: '巡检', exact: true }).click();
  await mounted.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编辑快捷命令' });
  const body = editor.getByRole('textbox', { name: '片段内容' });
  await editor.getByRole('textbox', { name: '片段标签' }).fill('');
  await body.fill('# 第一次保存');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  try {
    await expect.poll(() => saved.length).toBe(1);
    await body.fill('# 等待回执时的修改');
  } finally {
    reply.release();
  }
  await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
  await expect(body).toHaveValue('# 等待回执时的修改');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  if (!await input.isVisible()) await page.getByRole('button', { name: '快捷命令', exact: true }).click();
  await expect(mounted).toHaveCount(1);
  await expect(mounted).toContainText('# 等待回执时的修改');
  await expect(page.getByRole('button', { name: '巡检', exact: true })).toHaveCount(0);
  expect(saved.map(s => [s.id, s.body])).toEqual([['2000', '# 第一次保存'], ['2000', '# 等待回执时的修改']]);
  expect(await writes()).toEqual([[]]);
});
