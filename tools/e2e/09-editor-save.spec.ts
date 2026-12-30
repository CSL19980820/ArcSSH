import { expect, test, type Page, type Route } from '@playwright/test';
import {
  assertNoHorizontalOverflowAndTruncation,
  ensureDemoHostConnected,
  ensureSftpPaneVisible,
  resizeFileSidebar,
  saveMilestoneScreenshot,
  waitAppReady,
} from './helpers/assertions';

test.use({ locale: 'zh-CN' });

const revision = { modTime: 1800000000000, mode: '-rw-r--r--', permOctal: '0644' };

async function editReadme(page: Page) {
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  const pane = await ensureSftpPaneVisible(page);
  const requests: Route[] = [];
  const legacyWrites: Route[] = [];
  await page.route('**/api/SftpWriteEditableFile', route => {
    legacyWrites.push(route);
    return route.abort();
  });
  await page.route('**/api/SftpSaveEditableFile', route => {
    const [, path, text] = route.request().postDataJSON().args;
    if (path.endsWith('.bak')) {
      return route.fulfill({ json: { data: { ...revision, saved: true, conflict: false, size: Buffer.byteLength(text) } } });
    }
    requests.push(route);
  });
  await pane.getByText('README.md', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在线编辑' }).click();
  const editor = page.locator('.cm-content:visible');
  await expect(editor).toBeEditable();
  await editor.press('Control+End');
  await page.keyboard.insertText('edit-A');
  await editor.press('Control+s');
  await expect.poll(() => requests.length).toBe(1);
  const first = requests[0].request().postDataJSON().args;
  expect(first[1]).toBe('/home/ops/workspace/README.md');
  expect(first[2]).toMatch(/edit-A$/);
  return { editor, requests, first, legacyWrites, save: page.getByRole('button', { name: '保存', exact: true }) };
}

test('保存期间继续输入，关窗前须保存新版本并沿用刚返回的文件版本', async ({ page }) => {
  const { editor, requests, first, save } = await editReadme(page);
  const status = page.locator('[data-inline-editor-session]').getByRole('status').filter({ hasText: /保存/ });
  await expect(status).toHaveText('保存中');
  await expect(save).toHaveAttribute('aria-busy', 'true');
  await page.getByRole('button', { name: '放大铺满' }).click();
  await expect(editor).toContainText('edit-A');
  await editor.press('Control+End');
  await page.keyboard.insertText('-B');
  await page.getByRole('button', { name: '还原分栏' }).click();
  await editor.press('Control+s');
  await expect(editor).toContainText('edit-A-B');
  const receipt = { ...revision, saved: true, conflict: false, size: Buffer.byteLength(first[2]) };
  await requests[0].fulfill({ json: { data: receipt } });
  await expect(save).toBeEnabled({ timeout: 4000 });
  await expect(status).toHaveText('未保存');
  await expect(page.getByText('已保存上一版，新增修改尚未保存')).toBeVisible();
  await expect(save).toHaveText('保存');
  const actions = page.locator('[data-inline-editor-session]:visible').getByRole('group', { name: '文件操作' });
  await expect(actions.getByRole('button')).toHaveCount(6);
  await expect(actions.getByRole('button', { name: '对比改动' })).toBeEnabled();
  await assertNoHorizontalOverflowAndTruncation(page, 'editor-unsaved');
  await saveMilestoneScreenshot(page, '09-unsaved');
  expect(requests).toHaveLength(1);
  await page.getByRole('button', { name: '关闭 README.md' }).click();
  await page.getByRole('button', { name: '保存并关闭' }).click();
  await expect.poll(() => requests.length).toBe(2);
  const second = requests[1].request().postDataJSON().args;
  expect(second).toEqual([first[0], first[1], first[2] + '-B', first[3], receipt.modTime, receipt.size]);
  await requests[1].fulfill({ json: { data: { ...receipt, size: receipt.size + 2 } } });
  await expect(editor).toHaveCount(0);
});

test('冲突后重新载入失败，保留草稿和重试入口', async ({ page }) => {
  const { editor, requests, first, save } = await editReadme(page);
  await page.route('**/api/SftpReadEditableFile*', route => route.fulfill({ json: { error: '文件暂时不可用' } }));
  await requests[0].fulfill({ json: { data: { ...revision, saved: false, conflict: true, size: 103 } } });
  await page.getByRole('button', { name: '重新载入' }).click();
  await expect(page.getByText(/文件暂时不可用/).first()).toBeVisible();
  await expect(editor).toContainText('edit-A');
  await expect(save).toBeEnabled();
  await page.setViewportSize({ width: 880, height: 680 });
  // 先调整窗口，再固定文件栏宽度，避免窗口缩放按比例改变编辑器的可用空间。
  await resizeFileSidebar(page, await ensureSftpPaneVisible(page), 260);
  await expect(save).toHaveText('');
  const actions = page.locator('[data-inline-editor-session]:visible').getByRole('group', { name: '文件操作' });
  await expect(actions.getByRole('button')).toHaveCount(5);
  await expect(actions.getByRole('button', { name: '更多操作' })).toBeInViewport({ ratio: 1 });
  await expect(actions.getByRole('button', { name: '对比改动' })).toHaveCount(0);
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-inline-editor-session]').getByRole('button', { name: '查找' })).toBeVisible();
  await assertNoHorizontalOverflowAndTruncation(page, 'editor-compact');
  await saveMilestoneScreenshot(page, '09-draft-retry');
  await save.click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1].request().postDataJSON().args).toEqual(first);
  await requests[1].fulfill({ json: { data: { ...revision, saved: true, conflict: false, size: Buffer.byteLength(first[2]) } } });
  await expect(save).toBeDisabled();
});

test('文件不存在或写入结果不明时，不回退到无版本校验的写入', async ({ page }) => {
  const { editor, requests, first, save, legacyWrites } = await editReadme(page);
  await requests[0].fulfill({ json: { error: 'file not found' } });
  await expect(page.getByText('file not found', { exact: true })).toBeVisible();
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => requests.length).toBe(2);
  await requests[1].fulfill({ json: { data: { saved: false, conflict: false } } });
  await expect(page.getByText('未确认保存结果，请重试')).toBeVisible();
  await expect(editor).toContainText('edit-A');
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => requests.length).toBe(3);
  expect(legacyWrites).toHaveLength(0);
  for (const request of requests) expect(request.request().postDataJSON().args).toEqual(first);
  await requests[2].fulfill({ json: { data: { ...revision, saved: true, conflict: false, size: Buffer.byteLength(first[2]) } } });
  await expect(save).toBeDisabled();
});

test('只变更编码时仍能查看格式差异，并按所选编码保存', async ({ page }) => {
  const { editor, requests, save, first } = await editReadme(page);
  await requests[0].fulfill({ json: { error: '临时写入失败' } });
  await expect(save).toBeEnabled();
  const pane = page.locator('[data-inline-editor-session]');
  await pane.getByRole('combobox').click();
  await page.getByRole('option', { name: 'GBK' }).click();
  await editor.press('Control+z');
  await expect(editor).not.toContainText('edit-A');
  await pane.getByRole('button', { name: '对比改动' }).click();
  await expect(page.getByText('UTF-8 → GBK')).toBeVisible();
  await expect(page.getByText('仅文件格式有变化，正文未改动')).toBeVisible();
  await page.getByRole('button', { name: '保存修改' }).click();
  await expect.poll(() => requests.length).toBe(2);
  const args = requests[1].request().postDataJSON().args;
  expect(args.slice(2)).toEqual([first[2].slice(0, -6), 'gbk', first[4], first[5]]);
  await requests[1].fulfill({ json: { data: { ...revision, saved: true, conflict: false, size: Buffer.byteLength(args[2]) } } });
  await expect(save).toBeDisabled();
});

test('放大、还原和收起后重新打开，草稿和撤销历史始终保留', async ({ page }) => {
  const { editor, requests, save, first } = await editReadme(page);
  await requests[0].fulfill({ json: { error: '临时写入失败' } });
  await expect(save).toBeEnabled();
  const pane = page.locator('[data-inline-editor-session]:visible');
  await pane.getByRole('button', { name: '放大铺满' }).click();
  await expect(pane.getByRole('button', { name: '还原分栏' })).toBeVisible();
  await expect(editor).toContainText('edit-A', { timeout: 3000 });
  await pane.getByRole('button', { name: '还原分栏' }).click();
  await expect(pane.getByRole('button', { name: '放大铺满' })).toBeVisible();
  await expect(editor).toContainText('edit-A');
  await pane.getByRole('button', { name: '收起编辑器' }).click();
  await expect(editor).toHaveCount(0);
  await page.keyboard.press('Control+Shift+w');
  const close = page.getByRole('dialog', { name: /关闭前保存 1 个未保存文件/ });
  await expect(close).toContainText('README.md');
  await close.getByRole('button', { name: '取消' }).click();
  const files = await ensureSftpPaneVisible(page);
  await files.getByText('README.md', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在线编辑' }).click();
  await expect(editor).toContainText('edit-A');
  await editor.press('Control+z');
  await expect(editor).not.toContainText('edit-A');
  await expect(save).toBeDisabled();
  await editor.press('Control+y');
  await expect(editor).toContainText('edit-A');
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1].request().postDataJSON().args).toEqual(first);
  await requests[1].fulfill({ json: { data: { ...revision, saved: true, conflict: false, size: Buffer.byteLength(first[2]) } } });
  await expect(save).toBeDisabled();
});

test('远端差异读取失败不能显示内容相同，重试后可查看真实改动', async ({ page }) => {
  const { editor, requests, first } = await editReadme(page);
  const reads: Route[] = [];
  await page.route('**/api/SftpReadEditableFile*', route => { reads.push(route); });
  await requests[0].fulfill({ json: { data: { ...revision, saved: false, conflict: true, size: 70 } } });
  await page.getByRole('button', { name: '对比差异' }).click();
  await expect.poll(() => reads.length).toBe(1);
  await reads[0].fulfill({ json: { error: '无法访问远端版本' } });
  const retry = page.getByRole('button', { name: '重试对比' });
  await expect(retry).toBeEnabled();
  await expect(page.getByText('内容无差异')).toHaveCount(0);
  await retry.click();
  await expect.poll(() => reads.length).toBe(2);
  const content = first[2].replace('edit-A', 'remote-B');
  await reads[1].fulfill({ json: { data: {
    ...revision, path: first[1], content, encoding: first[3], isBinary: false, maxSizeMB: 4,
    size: Buffer.byteLength(content),
  } } });
  await expect(page.getByText('remote-B', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '收起对比' })).toBeVisible();
  await expect(editor).toContainText('edit-A');
  expect(requests).toHaveLength(1);
});
