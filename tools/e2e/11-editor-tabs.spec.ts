import { expect, test, type Page, type Route } from '@playwright/test';
import {
  ensureDemoHostConnected,
  ensureSftpPaneVisible,
  resizeFileSidebar,
  saveMilestoneScreenshot,
  waitAppReady,
} from './helpers/assertions';

test.use({ locale: 'zh-CN', viewport: { width: 1024, height: 720 } });
const root = '/home/ops/workspace/tabs';
const names = Array.from({ length: 10 }, (_, i) => 'workspace-notes-' + String(i + 1).padStart(2, '0') + '.txt');

async function openDocuments(page: Page, body?: string, readOnly = false) {
  const base = { modTime: 1800000000000, mode: readOnly ? '-r--r--r--' : '-rw-r--r--', permOctal: readOnly ? '0444' : '0644' };
  const text = '123456789abcdef'.repeat(4) + 'abc\n';
  const lines = body ?? text.repeat(8192);
  const reads: string[] = [];
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await page.route('**/api/SftpList', route => {
    if (route.request().postDataJSON().args[1] !== root) return route.continue();
    return route.fulfill({ json: { data: names.map(name => ({
      ...base, name, path: root + '/' + name, size: lines.length + name.length + 1,
      isDir: false, isSymlink: false, linkTarget: '',
    })) } });
  });
  await page.route('**/api/SftpOpenFileSmart', route => {
    const path = route.request().postDataJSON().args[1];
    const name = path.split('/').pop();
    const content = name + '\n' + lines;
    const meta = { ...base, path, encoding: 'utf-8', size: content.length, isBinary: false,
      editableLimitBytes: 4 * 1024 * 1024, isLikelyLog: false, recommendLargeMode: false };
    reads.push(path);
    return route.fulfill({ json: { data: { mode: 'edit', meta, editable: { ...meta, maxSizeMB: 4, content } } } });
  });
  await page.route('**/api/Sftp*EditableFile', route => route.abort());
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  const files = await ensureSftpPaneVisible(page);
  await expect(files.getByText('README.md', { exact: true })).toBeVisible();
  await files.getByRole('button', { name: '编辑路径' }).click();
  await files.getByRole('textbox').fill(root);
  await files.getByRole('textbox').press('Enter');
  await expect(files).toHaveAttribute('data-sftp-drop-dir', root);
  const pane = page.locator('[data-inline-editor-session]:visible');
  const editor = pane.locator('.cm-content:visible');
  const open = async (name: string) => {
    const row = files.getByText(name, { exact: true });
    await expect(row.getByText(name.slice(-7), { exact: true })).toBeInViewport({ ratio: 1 });
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '在线编辑' }).click();
    await expect(editor).toContainText(name);
  };
  return { reads, open, pane, editor };
}

test('精简文件操作栏，键盘打开替换，鼠标进入跳行，窄窗保留草稿和对比', async ({ page }) => {
  const { open, pane, editor } = await openDocuments(page, 'first line\nsecond line\n');
  await open(names[0]);
  const actions = pane.getByRole('group', { name: '文件操作' });
  const more = actions.getByRole('button', { name: '更多操作' });
  const menu = page.getByRole('menu');
  await expect(actions.getByRole('button')).toHaveCount(5);
  await expect(more).toHaveText('更多');
  await saveMilestoneScreenshot(page, '11-editor-toolbar-wide');

  await more.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('menuitem', { name: /^替换/ })).toBeFocused();
  await expect(menu.getByRole('menuitem', { name: '极速阅读模式' })).toBeVisible();
  await page.keyboard.press('Enter');
  const query = pane.getByRole('textbox', { name: '查找内容' });
  await expect(query).toBeFocused();
  await expect(pane.getByRole('textbox', { name: '替换内容' })).toBeVisible();
  await query.press('Escape');

  await more.click();
  await menu.getByRole('menuitem', { name: /^跳行/ }).click();
  const line = pane.getByRole('textbox', { name: '输入目标行号' });
  await expect(line).toBeFocused();
  await line.fill('3');
  await line.press('Enter');
  await expect(pane.getByText('3:1', { exact: true })).toBeVisible();

  await page.keyboard.insertText('draft-');
  await expect(editor).toContainText('draft-second line');
  await expect(actions.getByRole('button')).toHaveCount(6);
  await expect(actions.getByRole('button', { name: '对比改动' })).toBeVisible();
  await page.setViewportSize({ width: 880, height: 680 });
  // 先调整窗口，再固定文件栏宽度，避免窗口缩放按比例改变编辑器的可用空间。
  await resizeFileSidebar(page, await ensureSftpPaneVisible(page), 260);
  await expect(actions.getByRole('button')).toHaveCount(5);
  await expect(more).toHaveText('');
  await expect(pane.getByRole('tab', { selected: true })).toBeInViewport({ ratio: 1 });
  await expect(editor).toContainText('draft-second line');
  await saveMilestoneScreenshot(page, '11-editor-toolbar-narrow');
  await more.click();
  await expect(menu.getByRole('menuitem', { name: '极速阅读模式' })).toHaveCount(0);
  await menu.getByRole('menuitem', { name: '对比未保存改动' }).click();
  await expect(page.getByRole('dialog', { name: /改动对比/ })).toContainText('draft-second line');
});

test('只读文件保留查找和跳行，未解锁时不显示写入操作', async ({ page }) => {
  const { open, pane } = await openDocuments(page, 'read-only\n', true);
  await open(names[0]);
  const actions = pane.getByRole('group', { name: '文件操作' });
  await expect(pane.getByRole('button', { name: '解锁编辑' })).toBeVisible();
  await expect(actions.getByRole('button')).toHaveCount(4);
  await expect(actions.getByRole('button', { name: '保存' })).toHaveCount(0);
  await expect(actions.getByRole('button', { name: '查找' })).toBeEnabled();
  await actions.getByRole('button', { name: '更多操作' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: /^跳行/ })).toBeEnabled();
  await expect(menu.getByRole('menuitem', { name: /替换|撤销|重做|复原/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await pane.getByRole('button', { name: '解锁编辑' }).click();
  await expect(actions.getByRole('button', { name: '保存' })).toBeDisabled();
  await expect(actions.getByRole('button')).toHaveCount(5);
});

test('弹窗草稿参与退出检查，关闭弹窗后原编辑区仍可保存全部', async ({ page }) => {
  await page.addInitScript(() => {
    const NativeSource = window.EventSource;
    window.EventSource = class extends NativeSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(this.url).pathname === '/events') {
          (window as Window & { editorEvents?: EventSource }).editorEvents = this;
        }
      }
    };
  });
  const { open, pane, editor } = await openDocuments(page, 'original\n');
  const requests: Route[] = [];
  await page.route('**/api/SftpSaveEditableFile', route => {
    const [, path, text] = route.request().postDataJSON().args;
    if (path.endsWith('.bak')) {
      return route.fulfill({ json: { data: { saved: true, size: Buffer.byteLength(text) } } });
    }
    requests.push(route);
  });
  await open(names[0]);
  await pane.getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name: '在弹窗中打开' }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.locator('.cm-content') });
  const modalEditor = dialog.locator('.cm-content');
  await expect(modalEditor).toContainText(names[0]);
  await modalEditor.press('Control+Home');
  await page.keyboard.insertText('modal-');
  await expect(dialog.getByText('未保存', { exact: true })).toBeVisible();
  const requestQuit = () => page.evaluate(() => {
    const source = (window as Window & { editorEvents?: EventSource }).editorEvents;
    if (!source) throw new Error('找不到演示事件流');
    source.dispatchEvent(new MessageEvent('app:request-quit', { data: '{}' }));
  });
  const quit = page.getByRole('dialog', { name: '退出前保存 1 个未保存文件' });
  await requestQuit();
  await expect(quit).toContainText(root + '/' + names[0]);
  await saveMilestoneScreenshot(page, '11-modal-unsaved');
  await quit.getByRole('button', { name: '保存全部并退出' }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].request().postDataJSON().args.slice(1, 3)).toEqual([
    root + '/' + names[0], 'modal-' + names[0] + '\noriginal\n',
  ]);
  // 写入失败停留在原编辑器，避免触发演示应用真正退出。
  await requests[0].fulfill({ json: { error: '模拟写入失败' } });
  await expect(quit).toHaveCount(0);
  await expect(modalEditor).toContainText('modal-');
  await modalEditor.press('Control+z');
  await expect(dialog.getByText('未保存', { exact: true })).toHaveCount(0);
  await modalEditor.press('Escape');
  await expect(dialog).toHaveCount(0);
  await editor.press('Control+Home');
  await page.keyboard.insertText('inline-');
  await expect(pane.getByText('未保存', { exact: true })).toBeVisible();
  await requestQuit();
  await quit.getByRole('button', { name: '保存全部并退出' }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1].request().postDataJSON().args.slice(1, 3)).toEqual([
    root + '/' + names[0], 'inline-' + names[0] + '\noriginal\n',
  ]);
  await requests[1].fulfill({ json: { error: '模拟写入失败' } });
  await expect(quit).toHaveCount(0);
  await expect(editor).toContainText('inline-');
});

test('多个大文档切换与关闭时保留草稿并回收已关闭编辑器', async ({ page }) => {
  const { reads, open, pane, editor } = await openDocuments(page);
  const client = await page.context().newCDPSession(page);
  const memory = async (phase: string) => {
    await client.send('HeapProfiler.collectGarbage');
    const heap = await client.send('Runtime.getHeapUsage');
    const dom = await client.send('Memory.getDOMCounters');
    console.log(phase, (heap.usedSize / 1048576).toFixed(2), 'MiB', dom.nodes, 'nodes', dom.jsEventListeners, 'listeners');
  };
  await open(names[0]);
  await editor.press('Control+Home');
  await page.keyboard.insertText('DRAFT-');
  await expect(pane.getByText('未保存', { exact: true })).toBeVisible();
  await memory('一份');
  for (const name of names.slice(1)) await open(name);
  await expect(pane.getByRole('tab')).toHaveCount(names.length);
  await memory('十份');
  // 逐帧移动光标，借浏览器脚本覆盖率核对未选中的文档是否也被重新渲染。
  await editor.press('Control+Home');
  await page.coverage.startJSCoverage();
  for (let i = 0; i < 24; i++) {
    await editor.press('ArrowRight');
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
  const coverage = await page.coverage.stopJSCoverage();
  for (const file of coverage) {
    const marker = file.source?.indexOf('onViewerModeChange:') ?? -1;
    if (marker < 0) continue;
    const renders = file.functions.flatMap(fn => fn.ranges.slice(0, 1))
      .filter(range => range.startOffset <= marker && marker < range.endOffset)
      .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset));
    if (renders.length) console.log('24 次光标移动，编辑器文档组件执行', renders[0].count, '次');
  }
  const current = pane.getByRole('tab', { selected: true });
  await expect(current).toBeInViewport({ ratio: 1 });
  await current.press('Home');
  await expect(editor).toContainText('DRAFT-');
  await expect(current).toBeFocused();
  await current.press('ArrowLeft');
  await expect(current).toContainText(names[9]);
  await expect(current).toBeInViewport({ ratio: 1 });
  const picker = pane.getByRole('button', { name: '已打开的文件' });
  await expect(picker).toHaveText('10');
  await picker.click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem').filter({ hasText: names[0] })).toContainText('未保存');
  await menu.getByRole('menuitem').filter({ hasText: names[3] }).click();
  await expect(editor).toContainText(names[3]);
  await expect(current).toBeInViewport({ ratio: 1 });
  await picker.click();
  await expect(menu.getByRole('menuitem', { name: '关闭已保存的文件' })).toBeEnabled();
  await saveMilestoneScreenshot(page, '11-editor-overflow');
  await page.keyboard.press('Escape');
  await pane.getByRole('button', { name: '收起编辑器' }).click();
  await expect(pane).toHaveCount(0);
  await memory('收起');
  await open(names[0]);
  await expect(editor).toContainText('DRAFT-');
  expect(reads).toHaveLength(names.length);
  await picker.click();
  await menu.getByRole('menuitem', { name: '关闭已保存的文件' }).click();
  await expect(picker).toHaveCount(0);
  await expect(pane.getByRole('tab')).toHaveCount(1);
  await expect(editor).toContainText('DRAFT-');
  await memory('余一份');
  await pane.getByRole('button', { name: '关闭 ' + names[0] }).click();
  await page.getByRole('button', { name: '放弃修改' }).click();
  await expect(pane).toHaveCount(0);
  await memory('关闭全部');
  await client.detach();
});

test('对比大文档末尾的修改，显示真实计数和省略范围', async ({ page }) => {
  const { open, pane, editor } = await openDocuments(page);
  await open(names[0]);
  await editor.press('Control+End');
  await page.keyboard.insertText('Last line changed');
  await pane.getByRole('button', { name: '对比改动' }).click();
  const dialog = page.getByRole('dialog', { name: /改动对比/ });
  await expect(dialog.getByText('+1', { exact: true })).toBeVisible();
  await expect(dialog.getByText('-1', { exact: true })).toBeVisible();
  await expect(dialog).toContainText('Last line changed');
  await expect(dialog).toContainText('仅显示部分行');
  await expect(dialog.getByRole('button', { name: '显示全文' })).toHaveCount(0);
  await expect(dialog.getByText('修改前', { exact: true })).toBeVisible();
  await expect(dialog.getByText('修改后', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Last line changed')).toBeInViewport({ ratio: 1 });
  await saveMilestoneScreenshot(page, '11-last-line');
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
  await expect(pane.getByText('未保存', { exact: true })).toBeVisible();
});

test('批量关闭时保留保存中的文档，失败后仍可重试', async ({ page }) => {
  const { open, pane, editor } = await openDocuments(page);
  const writes: Route[] = [];
  await page.route('**/api/SftpSaveEditableFile', route => { writes.push(route); });
  await open(names[0]);
  await editor.press('Control+Home');
  await page.keyboard.insertText('IN-FLIGHT-');
  await editor.press('Control+s');
  await expect.poll(() => writes.length).toBe(1);
  await open(names[1]);
  await pane.getByRole('button', { name: '已打开的文件' }).click();
  await page.getByRole('menuitem', { name: '关闭已保存的文件' }).click();
  await expect(pane.getByRole('tab')).toHaveCount(1);
  await expect(editor).toContainText('IN-FLIGHT-');
  const save = pane.getByRole('button', { name: '保存', exact: true });
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await writes[0].fulfill({ json: { error: '模拟写入失败' } });
  await expect(save).toBeEnabled();
  await expect(editor).toContainText('IN-FLIGHT-');
  await save.click();
  await expect.poll(() => writes.length).toBe(2);
  const args = writes[1].request().postDataJSON().args;
  expect(args.slice(1, 3)).toEqual(writes[0].request().postDataJSON().args.slice(1, 3));
  await writes[1].fulfill({ json: { data: {
    modTime: 1800000001000, mode: '-rw-r--r--', permOctal: '0644',
    saved: true, conflict: false, size: Buffer.byteLength(args[2]),
  } } });
  await expect(save).toBeDisabled();
  await expect(pane.getByText('未保存', { exact: true })).toHaveCount(0);
});

test('短屏对比大量改动可滚到末尾，仍能直接关闭并保留原文', async ({ page }) => {
  const { open, pane, editor } = await openDocuments(page);
  await open(names[0]);
  await editor.press('Control+Home');
  await page.keyboard.insertText('change\n'.repeat(100));
  await page.setViewportSize({ width: 940, height: 540 });
  // 短屏仍有足够宽度，改动对比直接显示在工具栏。窄栏的菜单入口由精简操作栏用例覆盖。
  await pane.getByRole('button', { name: '对比改动' }).click();
  const dialog = page.getByRole('dialog', { name: /改动对比/ });
  await expect(dialog.getByText('+100', { exact: true })).toBeVisible();
  await expect(dialog.getByText('-0', { exact: true })).toBeVisible();
  await expect(dialog.getByText('change', { exact: true })).toHaveCount(100);
  const last = dialog.getByText(/省略 .+ 行/).last();
  await expect(last).not.toBeInViewport();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByText('修改前', { exact: true })).toBeInViewport({ ratio: 1 });
  const close = dialog.getByRole('button', { name: '关闭', exact: true }).last();
  await expect(close).toBeInViewport({ ratio: 1 });
  await saveMilestoneScreenshot(page, '11-many-changes');
  await close.click();
  await expect(pane.getByText('未保存', { exact: true })).toBeVisible();
  await expect(editor).toContainText('change');
});

test('批量替换两万处可整批撤销和重做，保存时正文与预期逐字相同', async ({ page }) => {
  const source = ('alpha,'.repeat(20) + '\n').repeat(1000);
  const { open, pane, editor } = await openDocuments(page, source);
  const writes: Route[] = [];
  await page.route('**/api/SftpSaveEditableFile', route => { writes.push(route); });
  await open(names[0]);
  await editor.press('Control+h');
  await pane.getByRole('textbox', { name: '查找内容' }).fill('alpha');
  await pane.getByRole('textbox', { name: '替换内容' }).fill('beta');
  await expect(pane).toContainText('1 / 20000');
  await saveMilestoneScreenshot(page, '11-dense-replace');
  const replace = pane.getByRole('button', { name: '全部替换', exact: true });
  await replace.evaluate(button => {
    button.addEventListener('click', () => {
      performance.mark('replaceClick');
      requestAnimationFrame(() => requestAnimationFrame(() => {
        performance.measure('replacePaint', 'replaceClick');
      }));
    }, { once: true });
  });
  await replace.click();
  await expect(editor).toContainText('beta,beta');
  await expect(page.getByText('已替换 20000 处')).toBeVisible();
  await page.waitForFunction(() => performance.getEntriesByName('replacePaint').length > 0);
  const ms = await page.evaluate(() => performance.getEntriesByName('replacePaint')[0].duration);
  console.log('替换两万处，从点击到后续第二帧', ms.toFixed(1), '毫秒');
  await page.keyboard.press('Escape');
  await editor.press('Control+z');
  await expect(editor).toContainText('alpha,alpha');
  await expect(pane.getByText('未保存', { exact: true })).toHaveCount(0);
  await editor.press('Control+y');
  await expect(editor).toContainText('beta,beta');
  await editor.press('Control+s');
  await expect.poll(() => writes.length).toBe(1);
  const args = writes[0].request().postDataJSON().args;
  expect(args[2]).toBe(names[0] + '\n' + source.replaceAll('alpha', 'beta'));
  await writes[0].fulfill({ json: { data: {
    modTime: 1800000001000, mode: '-rw-r--r--', permOctal: '0644',
    saved: true, conflict: false, size: Buffer.byteLength(args[2]),
  } } });
  await expect(pane.getByText('未保存', { exact: true })).toHaveCount(0);
});

test('光标停在开头时，全部替换后第 5000 行仍在原来的屏幕位置', async ({ page }) => {
  // openDocuments 会把文件名放在第 1 行。
  const source = Array.from({ length: 9999 }, (_, i) => 'alpha ' + String(i + 2).padStart(5, '0')).join('\n');
  const { open, pane, editor } = await openDocuments(page, source);
  await open(names[0]);
  await editor.press('Control+Home');
  await editor.press('Control+h');
  await pane.getByRole('textbox', { name: '查找内容' }).fill('alpha');
  await pane.getByRole('textbox', { name: '替换内容' }).fill('beta');
  await expect(pane).toContainText('1 / 9999');

  const cursor = pane.getByText('1:1', { exact: true });
  const scroller = pane.locator('.cm-scroller:visible');
  const scrollToMiddle = () => scroller.evaluate(el => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  });
  const lineTop = async (word: string) => {
    const line = editor.locator('.cm-line').filter({ hasText: word + ' 05000' });
    await expect(line).toBeInViewport({ ratio: 1 });
    // 等待编辑器按测量后的行高调整滚动位置，避免只读到首次绘制。
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(line).toBeInViewport({ ratio: 1 });
    return line.evaluate(el => el.getBoundingClientRect().top);
  };

  await scrollToMiddle();
  const before = await lineTop('alpha');
  await expect(cursor).toBeVisible();
  await pane.getByRole('button', { name: '全部替换', exact: true }).click();
  await expect(page.getByText('已替换 9999 处')).toBeVisible();
  const after = await lineTop('beta');
  expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
  await expect(cursor).toBeVisible();

  // 撤销会主动显示光标。先检查开头，再滚回中间核对整批恢复。
  await page.keyboard.press('Escape');
  await editor.press('Control+z');
  await expect(editor.locator('.cm-line').filter({ hasText: 'alpha 00002' })).toBeInViewport();
  await expect(pane.getByText('未保存', { exact: true })).toHaveCount(0);
  await scrollToMiddle();
  await lineTop('alpha');
});

test('长行快速修改查找词，计数等待时不沿用旧目标，立即替换和撤销仍准确', async ({ page }) => {
  await page.clock.install();
  const count = 180000;
  const { open, pane, editor } = await openDocuments(page, 'EV,'.repeat(count));
  await open(names[0]);
  await editor.press('Control+Home');
  await editor.press('Control+h');
  const bar = pane.getByRole('region', { name: '查找与替换' });
  const input = bar.getByRole('textbox', { name: '查找内容' });
  await bar.getByRole('textbox', { name: '替换内容' }).fill('yes');
  await input.fill('missing');
  await expect(bar).toContainText('无结果');
  await expect(bar.getByRole('button', { name: '替换', exact: true })).toBeDisabled();
  await input.press('Alt+a');

  // 暂停浏览器计时，确保按键确实发生在防抖到时之前，避免依赖机器快慢。
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 1000));
  try {
    await input.fill('ev');
    await expect(input).toHaveAttribute('aria-busy', 'true');
    await expect(bar).toContainText('查找中');
    await expect(bar).not.toContainText('无结果');
    await input.press('Alt+p');
  } finally {
    await page.clock.resume();
  }
  await expect(editor).toContainText('YES,EV,EV,');
  await expect(bar).toContainText('1 / 179999');
  await input.press('Escape');
  await editor.press('Control+z');
  await expect(pane.getByText('未保存', { exact: true })).toHaveCount(0);
  await editor.press('Control+Home');
  await editor.press('Control+h');
  await expect(bar).toContainText('1 / 180000');
  await input.press('Shift+F3');
  await expect(bar).toContainText('180000 / 180000');
  await expect(editor.locator('.cm-arc-search-match-active')).toHaveText('EV');
  await input.fill('missing');
  await expect(bar).toContainText('无结果');
  await expect(editor.locator('.cm-arc-search-match-active')).toHaveCount(0);
});

test('超过五千处后能从文末反查、跳转和替换最后一项', async ({ page }) => {
  const source = Array.from({ length: 20000 }, (_, i) => 'target ' + (i + 1)).join('\n');
  const { open, pane, editor } = await openDocuments(page, source);
  const writes: Route[] = [];
  await page.route('**/api/SftpSaveEditableFile', route => { writes.push(route); });
  await open(names[0]);
  await editor.press('Control+End');
  await editor.press('Control+h');
  const input = pane.getByRole('textbox', { name: '查找内容' });
  await input.fill('target');
  await pane.getByRole('textbox', { name: '替换内容' }).fill('changed');
  await input.press('Shift+F3');
  const selected = editor.locator('.cm-line').filter({ has: page.locator('.cm-arc-search-match-active') });
  await expect(selected).toBeVisible();
  console.log('从末尾反查', await selected.innerText());
  await saveMilestoneScreenshot(page, '11-last-match');
  await expect(selected).toHaveText('target 20000');
  await expect(pane).toContainText('20000 / 20000');
  await pane.getByTitle('按序号跳转').click();
  const ordinal = pane.getByRole('textbox', { name: '匹配序号' });
  await ordinal.fill('20001');
  await ordinal.press('Enter');
  await expect(ordinal).toHaveAttribute('aria-invalid', 'true');
  await ordinal.fill('5000');
  await ordinal.press('Enter');
  await expect(selected).toHaveText('target 5000');
  await input.press('F3');
  await expect(selected).toHaveText('target 5001');
  await pane.getByTitle('按序号跳转').click();
  await ordinal.fill('20000');
  await ordinal.press('Enter');
  await expect(selected).toHaveText('target 20000');
  await input.press('F3');
  await expect(selected).toHaveText('target 1');
  await input.press('Shift+F3');
  await expect(selected).toHaveText('target 20000');
  await pane.getByRole('region', { name: '查找与替换' }).getByRole('button', { name: '替换', exact: true }).click();
  await page.keyboard.press('Escape');
  await editor.press('Control+s');
  await expect.poll(() => writes.length).toBe(1);
  const result = names[0] + '\n' + source.replace('target 20000', 'changed 20000');
  expect(writes[0].request().postDataJSON().args[2]).toBe(result);
  await writes[0].fulfill({ json: { data: {
    modTime: 1800000001000, mode: '-rw-r--r--', permOctal: '0644',
    saved: true, conflict: false, size: Buffer.byteLength(result)
  } } });
});
