import { expect, test, type Page, type Route } from '@playwright/test';
import {
  assertNoHorizontalOverflowAndTruncation,
  ensureDemoHostConnected,
  ensureSftpPaneVisible,
  resizeFileSidebar,
  saveMilestoneScreenshot,
  waitAppReady,
} from './helpers/assertions';

const workspace = '/home/ops/workspace';
test.use({ locale: 'zh-CN' });

async function openWorkspace(page: Page) {
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  const pane = await ensureSftpPaneVisible(page);
  await expect(pane).toHaveAttribute('data-sftp-drop-dir', workspace);
  const readme = pane.getByText('README.md', { exact: true });
  await expect(readme).toBeVisible();
  return { pane, readme };
}

test('切换目录时不显示上一目录的文件，读取失败后可原地重试', async ({ page }) => {
  const { pane, readme } = await openWorkspace(page);
  const target = `${workspace}/missing-at-first`;
  const requests: Route[] = [];
  await page.route('**/api/SftpList', route => {
    if (route.request().postDataJSON().args[1] !== target) return route.continue();
    requests.push(route);
  });

  await pane.getByRole('button', { name: '编辑路径' }).click();
  const path = pane.getByRole('textbox');
  await path.fill(target);
  await path.press('Enter');
  await expect.poll(() => requests.length).toBe(1);
  await expect(pane).toHaveAttribute('data-sftp-drop-dir', target);
  await expect.soft(readme).toHaveCount(0, { timeout: 1500 });

  await requests[0].fulfill({ json: { error: '目录暂不可用' } });
  const failure = pane.locator('[data-sftp-load-error]');
  const retry = failure.getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible({ timeout: 3000 });
  await expect(readme).toHaveCount(0);
  await assertNoHorizontalOverflowAndTruncation(page, 'sftp-load-error');
  await expect(failure).toContainText('目录暂不可用');
  await expect(pane.getByRole('button', { name: '返回上级目录' })).toBeInViewport({ ratio: 1 });
  await expect(pane.getByRole('button', { name: '展开上级路径' })).toBeInViewport({ ratio: 1 });
  await saveMilestoneScreenshot(page, '07-retry');
  await retry.click();
  await expect.poll(() => requests.length).toBe(2);
  await requests[1].fulfill({ json: { data: [{
    name: 'recovered.txt', path: `${target}/recovered.txt`, isDir: false, isSymlink: false,
    linkTarget: '', size: 42, mode: '-rw-r--r--', permOctal: '0644', modTime: 1700000000,
  }] } });
  await expect(pane.getByText('recovered.txt', { exact: true })).toBeVisible();
  await expect(pane).toHaveAttribute('data-sftp-drop-dir', target);
  await expect(failure).toHaveCount(0);
  await expect(readme).toHaveCount(0);
});

test('重命名请求未完成时重复回车只提交一次，失败保留草稿，重试成功后关闭', async ({ page }) => {
  const { readme } = await openWorkspace(page);
  const requests: Route[] = [];
  // 手动回应每次请求，保证断言时仍在等待结果，不改动演示文件。
  await page.route('**/api/SftpRename', route => { requests.push(route); });
  await readme.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /重命名/ }).click();
  const dialog = page.getByRole('dialog', { name: '重命名' });
  const input = dialog.getByRole('textbox');
  const draft = 'README-保留草稿.md';
  await expect(input).toHaveValue('README.md');
  await input.fill(draft);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(dialog.getByRole('button', { name: '确定' })).toBeEnabled();
  await input.press('Enter');
  await expect.poll(() => requests.length).toBe(1);
  await expect(dialog).toBeVisible({ timeout: 1500 });
  await expect(input).not.toBeEditable();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  expect(requests).toHaveLength(1);
  await requests[0].fulfill({ json: { error: '暂时无法重命名' } });
  await expect(page.getByText('暂时无法重命名', { exact: true })).toBeVisible();
  await expect(input).toHaveValue(draft, { timeout: 3000 });
  await expect(input).toBeEditable();
  await expect(readme).toBeVisible();
  await dialog.getByRole('button', { name: '确定' }).click();
  await expect.poll(() => requests.length).toBe(2);
  await expect(dialog).toBeVisible();
  for (const request of requests) {
    expect(request.request().postDataJSON().args.slice(1)).toEqual([
      `${workspace}/README.md`, `${workspace}/${draft}`,
    ]);
  }
  await requests[1].fulfill({ json: { data: null } });
  await expect(dialog).toHaveCount(0);
  expect(requests).toHaveLength(2);
});

test('编辑路径时回车完成中文组字，方向键选中建议后才能按建议导航', async ({ page }) => {
  const { pane } = await openWorkspace(page);
  await pane.getByRole('button', { name: '编辑路径' }).click();
  const input = pane.getByRole('textbox');
  await input.fill('log');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(input).toBeFocused();
  await expect(pane).toHaveAttribute('data-sftp-drop-dir', workspace);
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(pane).toHaveAttribute('data-sftp-drop-dir', workspace + '/logs');
  await expect(pane.getByText('app.log', { exact: true })).toBeVisible();
});

test('展开目录改名失败后仍显示原内容，重试成功后从新路径读取', async ({ page }) => {
  const { pane } = await openWorkspace(page);
  const before = workspace + '/logs';
  const after = workspace + '/archived';
  const renamed = 'archived';
  const expand = pane.getByRole('button', { name: '展开目录 logs', exact: true });
  await expand.press('Enter');
  await expect(pane.getByText('app.log', { exact: true })).toBeVisible();
  const writes: Route[] = [];
  await page.route('**/api/SftpRename', route => { writes.push(route); });
  await pane.getByText('logs', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /重命名/ }).click();
  const dialog = page.getByRole('dialog', { name: '重命名' });
  const input = dialog.getByRole('textbox');
  await input.fill(renamed);
  await input.press('Enter');
  await expect.poll(() => writes.length).toBe(1);
  await writes[0].fulfill({ json: { error: '无法重命名已展开目录' } });
  await expect(input).toBeEditable();
  await expect(input).toHaveValue(renamed);
  await expect(pane.getByText('app.log', { exact: true })).toBeVisible();
  const meta = { isSymlink: false, linkTarget: '', size: 10, modTime: 1800000000 };
  const fetched: string[] = [];
  await page.route(/\/api\/SftpList(?:Async)?$/, route => {
    const path = route.request().postDataJSON().args[1];
    if (path !== workspace && path !== after) return route.continue();
    fetched.push(path);
    const entry = path === workspace
      ? { ...meta, name: renamed, path: after, mode: 'drwxr-xr-x', permOctal: '0755', isDir: true }
      : { ...meta, name: 'after.log', path: after + '/after.log', mode: '-rw-r--r--', permOctal: '0644', isDir: false };
    return route.fulfill({ json: { data: [entry] } });
  });
  await input.press('Enter');
  await expect.poll(() => writes.length).toBe(2);
  for (const write of writes) expect(write.request().postDataJSON().args.slice(1)).toEqual([before, after]);
  await writes[1].fulfill({ json: { data: null } });
  await expect(dialog).not.toBeVisible();
  await expect(pane.getByText('after.log', { exact: true })).toBeVisible();
  expect(fetched).toContain(after);
  await expect(pane.getByText('app.log', { exact: true })).toHaveCount(0);
  await pane.getByRole('button', { name: '收起目录 archived', exact: true }).press('Space');
  await expect(pane.getByText('after.log', { exact: true })).toHaveCount(0);
  await expect(pane).toHaveAttribute('data-sftp-drop-dir', workspace);
});

test('文件栏切换停靠位置后操作保持精简，行菜单仅点按打开', async ({ page }) => {
  const { pane } = await openWorkspace(page);
  const more = pane.getByRole('button', { name: '更多文件操作', exact: true });
  const toolbar = pane.getByRole('group', { name: '文件列表操作' });
  for (const width of [400, 186, 260]) {
    await resizeFileSidebar(page, pane, width);
    await expect(toolbar.getByRole('button')).toHaveCount(4);
    await expect(more).toBeInViewport({ ratio: 1 });
    await expect(pane.getByRole('button', { name: '筛选文件' })).toBeInViewport({ ratio: 1 });
    if (width === 186) {
      await page.mouse.move(620, 300);
      const current = pane.locator('[aria-current="location"]');
      await expect(current).toHaveText('workspace');
      await expect.poll(() => current.evaluate(el => el.clientWidth)).toBeGreaterThan(48);
      await saveMilestoneScreenshot(page, '07-slim-sidebar');
      await current.click();
      await expect(pane.getByRole('textbox')).toHaveValue(workspace);
      await page.keyboard.press('Escape');
      await pane.getByRole('button', { name: '展开上级路径' }).click();
      await expect(page.getByRole('menuitem', { name: '/', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu', { includeHidden: true })).toHaveCount(0);
    }
  }
  const toBottom = page.getByRole('menuitem', { name: '切换到底部宽表' });
  await more.click();
  await toBottom.click();
  const up = pane.getByRole('button', { name: '上级目录', exact: true });
  await expect(up).toBeInViewport({ ratio: 1 });
  await page.mouse.move(400, 180);
  const rowMenu = pane.getByRole('button', { name: '更多操作 README.md' });
  await expect(rowMenu).toBeVisible();
  await saveMilestoneScreenshot(page, '07-bottom-files');
  await expect(pane.getByRole('button', { name: '新建文件', exact: true })).toHaveCount(0);
  await expect(pane.getByRole('button', { name: '上传文件', exact: true })).toBeVisible();
  await expect(pane.getByRole('group', { name: '文件列表操作' }).getByRole('button')).toHaveCount(5);
  await expect(pane.getByTitle(/^上级目录 \(/)).toHaveCount(0);
  const quick = pane.getByRole('button', { name: '下载文件 README.md' });
  await expect(quick).toHaveCSS('opacity', '0');
  await rowMenu.hover();
  await expect(quick).toHaveCSS('opacity', '1');
  // 原实现停留 90 毫秒就会弹出菜单，遮挡相邻行。
  await page.waitForTimeout(240);
  await expect(page.getByRole('menuitem', { name: /重命名/ })).toHaveCount(0);
  await rowMenu.focus();
  await page.keyboard.press('Enter');
  const edit = page.getByRole('menuitem', { name: /在线编辑/ });
  await expect(edit).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(edit).not.toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(edit).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rowMenu).toBeFocused();
  await more.press('Enter');
  await expect(page.getByRole('menuitem', { name: '新建文件', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '上传文件夹', exact: true })).toBeVisible();
  await page.getByRole('menuitem', { name: '切换到左侧边栏' }).click();
  await expect(pane.getByRole('group', { name: '文件列表操作' }).getByRole('button')).toHaveCount(4);
  await expect(pane.getByRole('button', { name: '编辑路径' })).toBeVisible();
  await expect(pane.getByRole('button', { name: '筛选文件' })).toBeVisible();
});

test.describe('宽屏触控文件栏', () => {
  test.use({ hasTouch: true });
  test('无鼠标时可点行菜单，查看操作再返回同一目录', async ({ page }) => {
    const { pane, readme } = await openWorkspace(page);
    const button = pane.getByRole('button', { name: '更多操作 README.md' });
    await expect(button).toBeInViewport({ ratio: 1 });
    await button.tap();
    await expect(page.getByRole('menuitem', { name: /重命名/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(readme).toBeVisible();
    await expect(pane).toHaveAttribute('data-sftp-drop-dir', workspace);
  });
});

const localDir = 'D:\\演示工作区\\待发布';
const localNames = ['发布说明.md', '回滚计划.pdf', '发布清单.csv', '环境配置示例.yaml'];

async function openDualWorkspace(page: Page, duplicate = false) {
  const writes: { method: string; args: unknown[] }[] = [];
  const entry = (name: string, path: string, isDir = false) => ({
    name, path, isDir, isSymlink: false, linkTarget: '', size: isDir ? 0 : 3584 + name.length * 256,
    mode: isDir ? 'drwxr-xr-x' : '-rw-r--r--', permOctal: isDir ? '0755' : '0644', modTime: 1_729_606_200_000,
  });
  const local = localNames.map(name => entry(name, localDir + '\\' + name));
  const remote = (dir: string) => dir === workspace
    ? ['归档目录', '构建产物.zip', '核验包.zip', '部署配置.toml'].map((name, i) => entry(name, dir + '/' + name, i === 0))
    : [];
  // 只使用演示会话。导航前接管整个文件接口，未列出的操作也不能落到真实文件系统。
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await page.route('**/api/GetShellCwd', route => route.fulfill({ json: { data: workspace } }));
  await page.route(/\/api\/(?:LocalFs|Sftp)\w+$/, route => {
    const method = new URL(route.request().url()).pathname.split('/').at(-1)!;
    const { args } = route.request().postDataJSON();
    const reply = (data: unknown) => route.fulfill({ json: { data } });
    switch (method) {
      case 'LocalFsRoots': return reply([entry('D:', 'D:\\', true)]);
      case 'LocalFsHomeDir': return reply(localDir);
      case 'LocalFsList': return reply(args[0] === localDir ? local : []);
      case 'SftpListAsync':
      case 'SftpList': return reply(remote(args[1]));
      case 'SftpListBatch': return reply(Object.fromEntries(args[1].map((dir: string) => [dir, remote(dir)])));
      case 'SftpListTransfers':
      case 'SftpListExternalWatches':
      case 'SftpListLocalEditors':
      case 'SftpPendingConflicts': return reply([]);
      case 'SftpGetBridgeStatus': return reply({ running: false, readOnly: true });
      case 'SftpUploadPaths':
      case 'SftpRelayTransfer':
        writes.push({ method, args });
        return reply(method === 'SftpUploadPaths' ? ['demo-upload'] : 'demo-relay');
      default:
        writes.push({ method, args });
        return route.fulfill({ json: { error: '测试未允许此文件操作' } });
    }
  });
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  if (duplicate) {
    const tabs = page.getByRole('tab').filter({ hasText: '本地演示环境' });
    await tabs.first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '复制会话', exact: true }).click();
    await expect(tabs).toHaveCount(2);
  }
  await page.keyboard.press('Control+Shift+p');
  await page.keyboard.insertText('双栏文件');
  await page.getByRole('option', { name: /双栏文件/ }).first().click();
  await expect(page.getByText(localNames[0], { exact: true })).toBeVisible();
  const panes = page.locator('[data-sftp-drop-dir="' + workspace + '"]:visible');
  await expect(panes).toHaveCount(1);
  await expect(panes.getByText('构建产物.zip', { exact: true })).toBeVisible();
  return { panes, writes };
}

test('双栏本机多选后筛选，按钮和拖放只上传可见选中项，窄屏操作可点', async ({ page }) => {
  const { panes: right, writes } = await openDualWorkspace(page);
  const sessionId = await right.getAttribute('data-sftp-drop-session');
  expect(sessionId).toBeTruthy();
  const local = (name: string) => page.getByText(name, { exact: true });
  const filter = page.getByPlaceholder('筛选本机文件', { exact: true });
  const toggle = page.getByRole('button', { name: '筛选本机文件', exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(filter).toBeHidden();
  await page.mouse.move(5, 5);
  await saveMilestoneScreenshot(page, '07-dual-default');
  await local(localNames[0]).click();
  await local(localNames[1]).click({ modifiers: ['Control'] });
  await expect(page.getByRole('button', { name: '上传选中 (2)', exact: true })).toBeEnabled();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(filter).toBeFocused();
  await filter.fill('发布');
  await expect(local(localNames[1])).toHaveCount(0);
  await expect(local(localNames[2])).toBeVisible();
  const upload = page.getByRole('button', { name: '上传选中 (1)', exact: true });
  await expect(upload).toBeEnabled();
  await page.mouse.move(5, 5);
  await saveMilestoneScreenshot(page, '07-dual-selected');

  await page.setViewportSize({ width: 840, height: 720 });
  const actions = page.getByRole('group', { name: '本机选中操作' });
  for (const name of ['上传选中 (1)', '重命名', '删除选中本地项', '取消选中']) {
    const control = actions.getByRole('button', { name, exact: true });
    await expect(control).toBeInViewport({ ratio: 1 });
    await expect(control).toBeEnabled();
    await expect.poll(() => control.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  }
  await assertNoHorizontalOverflowAndTruncation(page, 'dual-local-actions');
  await saveMilestoneScreenshot(page, '07-dual-narrow');
  const selected = page.locator('[data-local-entry]').filter({ hasText: localNames[0] });
  const expected = (dir: string) => ({
    method: 'SftpUploadPaths', args: [sessionId, dir, [localDir + '\\' + localNames[0]]],
  });
  await upload.click();
  await expect.poll(() => writes).toEqual([expected(workspace)]);
  await selected.dragTo(right.getByText('构建产物.zip', { exact: true }));
  await expect.poll(() => writes).toEqual([expected(workspace), expected(workspace)]);
  await selected.dragTo(page.getByRole('button', { name: '下载整个目录', exact: true }));
  await expect.poll(() => writes).toEqual([expected(workspace), expected(workspace), expected(workspace)]);
  await selected.dragTo(right.getByText('归档目录', { exact: true }));
  await expect.poll(() => writes).toEqual([
    expected(workspace), expected(workspace), expected(workspace), expected(workspace + '/归档目录'),
  ]);
  await actions.getByRole('button', { name: '取消选中' }).click();
  await expect(actions).toHaveCount(0);
  await filter.press('Escape');
  await expect(filter).toHaveValue('');
  await expect(local(localNames[1])).toBeVisible();
  await expect(actions).toHaveCount(0);
  await filter.press('Escape');
  await expect(filter).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1 });
});

test('双栏远端直传多选时禁用，恢复单选后按实际方向发送', async ({ page }) => {
  const { panes, writes } = await openDualWorkspace(page, true);
  await page.getByRole('button', { name: '远端 ↔ 远端', exact: true }).click();
  await expect(panes).toHaveCount(2);
  const left = panes.nth(0);
  const right = panes.nth(1);
  const source = await left.getAttribute('data-sftp-drop-session');
  const target = await right.getAttribute('data-sftp-drop-session');
  expect(source).toBeTruthy();
  expect(target).toBeTruthy();
  expect(source).not.toBe(target);
  const send = left.getByRole('button', { name: '直传到右侧主机' });
  const back = right.getByRole('button', { name: '直传到左侧主机' });
  await expect(send).toBeDisabled();
  await expect(back).toBeDisabled();
  const first = left.getByText('构建产物.zip', { exact: true });
  const other = left.getByText('核验包.zip', { exact: true });
  await first.click({ modifiers: ['Control'] });
  await expect(send).toBeEnabled();
  await other.click({ modifiers: ['Control'] });
  await expect(send).toBeDisabled();
  await send.locator('..').hover();
  await expect(page.getByRole('tooltip')).toContainText('仅支持单选');
  await saveMilestoneScreenshot(page, '07-dual-relay-multiple');
  expect(writes).toEqual([]);
  await first.click({ modifiers: ['Control'] });
  await expect(send).toBeEnabled();
  await send.click();
  const forward = { method: 'SftpRelayTransfer', args: [source, workspace + '/核验包.zip', target, workspace + '/核验包.zip'] };
  await expect.poll(() => writes).toEqual([forward]);
  await right.getByText('构建产物.zip', { exact: true }).click({ modifiers: ['Control'] });
  await expect(back).toBeEnabled();
  await back.click();
  await expect.poll(() => writes).toEqual([
    forward,
    { method: 'SftpRelayTransfer', args: [target, workspace + '/构建产物.zip', source, workspace + '/构建产物.zip'] },
  ]);
});

test('双栏主机选择和菜单遵守地址打码，传输设置收起后仍保留状态', async ({ page }) => {
  await page.route('**/api/ListHosts', async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.data.prefs, { privacyMask: true, packedTransferEnabled: true, bridgeReadOnly: true });
    await route.fulfill({ response, json });
  });
  const saves: boolean[] = [];
  await page.route('**/api/SaveAppPrefs', route => {
    saves.push(route.request().postDataJSON().args[0].packedTransferEnabled);
    return route.fulfill({ json: { data: null } });
  });
  const { writes } = await openDualWorkspace(page);
  const selector = page.getByRole('combobox').filter({ hasText: '本地演示环境' });
  await expect(selector).toBeVisible();
  await expect(selector).not.toContainText('127.0.0.1');
  await expect(selector).toContainText('127.***.***.***');
  await selector.click();
  await expect(page.getByRole('listbox')).not.toContainText('127.0.0.1');
  await page.keyboard.press('Escape');
  const settings = page.getByRole('button', { name: '传输设置', exact: true });
  await expect(settings).toContainText('桥接只读');
  await settings.click();
  const packed = page.getByRole('menuitemcheckbox', { name: '优先打包传输目录' });
  await expect(packed).toBeChecked();
  await expect(page.getByRole('menuitemcheckbox', { name: '开发工具桥接只读' })).toBeChecked();
  await saveMilestoneScreenshot(page, '07-dual-settings');
  await packed.click();
  await expect.poll(() => saves.at(-1)).toBe(false);
  await settings.click();
  await expect(packed).not.toBeChecked();
  await page.keyboard.press('Escape');
  expect(writes).toEqual([]);
});

async function enterLocalDir(page: Page, dir: string) {
  await page.getByTitle('点击编辑本地路径', { exact: true }).click();
  const input = page.locator('input:focus');
  await input.fill(dir);
  await input.press('Enter');
}

function localRow(dir: string, name: string) {
  return { name, path: dir + '\\' + name, isDir: false, size: 6144, modTime: 1_729_606_200_000 };
}

test('本地目录切换后旧请求迟到，不能替换当前标签和选中项', async ({ page }) => {
  await openDualWorkspace(page);
  const earlier = 'D:\\演示工作区\\归档';
  const latest = 'D:\\演示工作区\\交付';
  const pending: Route[] = [];
  await page.route('**/api/LocalFsList', route => {
    if (route.request().postDataJSON().args[0] === earlier) {
      pending.push(route);
      return;
    }
    return route.fulfill({ json: { data: [localRow(latest, '版本说明.md')] } });
  });
  await page.getByText(localNames[0], { exact: true }).click();
  await enterLocalDir(page, earlier);
  await expect.poll(() => pending.length).toBe(1);
  await expect.soft(page.getByText(localNames[0], { exact: true })).toHaveCount(0, { timeout: 1000 });
  await expect.soft(page.getByRole('button', { name: '上传选中 (1)' })).toHaveCount(0, { timeout: 1000 });
  await enterLocalDir(page, latest);
  const current = page.getByText('版本说明.md', { exact: true });
  await current.click();
  const response = page.waitForResponse(r => r.url().endsWith('/api/LocalFsList') && r.request().postDataJSON().args[0] === earlier);
  await pending[0].fulfill({ json: { data: [localRow(earlier, '历史归档.log')] } });
  await (await response).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await saveMilestoneScreenshot(page, '07-local-race');
  await expect(page.getByTitle('点击编辑本地路径')).toHaveText(latest, { timeout: 1000 });
  await expect(current).toBeVisible();
  await expect(page.getByRole('button', { name: '上传选中 (1)' })).toBeEnabled();
  await expect(page.getByText('历史归档.log', { exact: true })).toHaveCount(0);
});

test('本地目录失败可原地重试，失败期间不能误传上一目录', async ({ page }) => {
  await openDualWorkspace(page);
  const dir = 'D:\\演示工作区\\构建记录';
  let calls = 0;
  await page.route('**/api/LocalFsList', route => {
    if (route.request().postDataJSON().args[0] !== dir) return route.fallback();
    calls++;
    return route.fulfill({ json: calls === 1 ? { error: '目录暂时不可用' } : { data: [localRow(dir, '构建报告.md')] } });
  });
  await enterLocalDir(page, dir);
  await expect(page.getByText('目录暂时不可用').first()).toBeVisible();
  await saveMilestoneScreenshot(page, '07-local-retry');
  await expect(page.getByText(localNames[0], { exact: true })).toHaveCount(0, { timeout: 1500 });
  await expect(page.getByRole('button', { name: '下载整个目录' })).toBeDisabled();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByText('构建报告.md', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '下载整个目录' })).toBeEnabled();
  expect(calls).toBe(2);
});

test('本地重命名重复回车只提交一次，重名保留输入并允许重试', async ({ page }) => {
  await openDualWorkspace(page);
  const pending: Route[] = [];
  await page.route('**/api/LocalFsRename', route => { pending.push(route); });
  await page.getByText(localNames[0], { exact: true }).click();
  await page.getByRole('group', { name: '本机选中操作' }).getByRole('button', { name: '重命名' }).click();
  const dialog = page.getByRole('dialog');
  const input = dialog.getByRole('textbox');
  await input.fill(localNames[2]);
  await input.press('Enter');
  await input.press('Enter');
  await expect.poll(() => pending.length).toBeGreaterThan(0);
  await expect.soft(dialog.getByRole('button', { name: '处理中' })).toBeDisabled({ timeout: 1000 });
  expect(pending).toHaveLength(1);
  await pending[0].fulfill({ json: { error: '同名文件或文件夹已存在，请换个名称' } });
  await expect(input).toBeEditable();
  await expect(input).toHaveValue(localNames[2]);
  await expect(page.getByText(/同名文件或文件夹已存在/).first()).toBeVisible();
  await input.fill('发布说明-修订.md');
  await input.press('Enter');
  await expect.poll(() => pending.length).toBe(2);
  expect(pending[1].request().postDataJSON().args).toEqual([localDir + '\\' + localNames[0], localDir + '\\发布说明-修订.md']);
  await pending[1].fulfill({ json: { data: null } });
  await expect(dialog).toBeHidden();
});

test('本地标签读取相互独立，关闭未完成标签不会带回旧列表', async ({ page }) => {
  await openDualWorkspace(page);
  const dir = 'D:\\演示工作区\\预览';
  const pending: Route[] = [];
  await page.route('**/api/LocalFsList', route => {
    if (route.request().postDataJSON().args[0] === dir) { pending.push(route); return; }
    return route.fallback();
  });
  await page.getByRole('button', { name: '新建本地标签页' }).click();
  await expect(page.getByRole('button', { name: '关闭 待发布 标签页' })).toHaveCount(2);
  await expect(page.getByText(localNames[0], { exact: true })).toBeVisible();
  await enterLocalDir(page, dir);
  await expect.poll(() => pending.length).toBe(1);
  await page.getByRole('button', { name: /关闭 .* 标签页/ }).last().click();
  await expect(page.getByText(localNames[0], { exact: true })).toBeVisible();
  const response = page.waitForResponse(r => r.url().endsWith('/api/LocalFsList') && r.request().postDataJSON().args[0] === dir);
  await pending[0].fulfill({ json: { data: [localRow(dir, '误传项.zip')] } });
  await (await response).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await saveMilestoneScreenshot(page, '07-local-tabs');
  await expect(page.getByText('误传项.zip')).toHaveCount(0, { timeout: 1000 });
  await expect(page.getByText(localNames[0], { exact: true })).toBeVisible();
});

test('本机五万项只挂载可视行，连续选择和删除核对都能到达末尾', async ({ page }) => {
  const { writes } = await openDualWorkspace(page);
  const dir = 'D:\\演示工作区\\发布记录';
  const name = (i: number) => '构建-' + String(i).padStart(5, '0') + (i % 3 === 0 ? '.zip' : i % 3 === 1 ? '.log' : '.json');
  const data = Array.from({ length: 50000 }, (_, i) => localRow(dir, name(i)));
  await page.route('**/api/LocalFsList', route => route.fulfill({ json: { data } }));
  await enterLocalDir(page, dir);
  const grid = page.getByRole('grid', { name: '本机文件' });
  await expect(grid).toHaveAttribute('aria-rowcount', '50000');
  await expect(grid.getByText(name(0))).toBeVisible();
  const rendered = await grid.getByRole('row').count();
  expect(rendered).toBeLessThan(80);
  console.log('本机文件 50000 项，首屏挂载', rendered);
  await grid.getByText(name(0)).click();
  await grid.getByText(name(5)).click({ modifiers: ['Shift'] });
  const amount = (n: number) => page.getByRole('button', { name: '上传选中 (' + n + ')', exact: true });
  await expect(amount(6)).toBeEnabled();
  await grid.press('End');
  await expect(grid.getByText(name(49999))).toBeInViewport();
  await grid.press('Shift+ArrowUp');
  await expect(amount(2)).toBeEnabled();
  await grid.press('F2');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await grid.press('Home');
  await grid.press('F2');
  const rename = page.getByRole('dialog');
  await expect(rename.getByRole('textbox')).toHaveValue(name(0));
  await rename.getByRole('button', { name: '取消' }).click();
  await grid.press('Control+a');
  await expect(amount(50000)).toBeEnabled();
  await grid.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('50000');
  const list = dialog.getByRole('list', { name: '待删除的本机项目' });
  await expect(list.getByText(name(0))).toBeVisible();
  expect(await list.getByRole('listitem').count()).toBeLessThan(30);
  await saveMilestoneScreenshot(page, '07-local-delete');
  await list.locator('..').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(list.getByText(name(49999))).toBeInViewport();
  await page.setViewportSize({ width: 840, height: 400 });
  await expect(dialog.getByRole('button', { name: '取消' })).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: '确认删除' })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole('button', { name: '取消' }).click();
  await grid.press('Escape');
  await expect(amount(50000)).toHaveCount(0);
  await page.getByRole('button', { name: '筛选本机文件', exact: true }).click();
  const search = page.getByPlaceholder('筛选本机文件');
  await search.fill('构建-4999');
  await expect(grid).toHaveAttribute('aria-rowcount', '10');
  await grid.press('Control+a');
  await expect(amount(10)).toBeEnabled();
  await page.setViewportSize({ width: 840, height: 620 });
  await expect(amount(10)).toBeInViewport({ ratio: 1 });
  await expect(grid.getByRole('row', { selected: true })).toHaveCount(10);
  await expect(page.getByText('10 / 50,000', { exact: true })).toBeVisible();
  await saveMilestoneScreenshot(page, '07-local-keyboard');
  await search.fill('构建-49999');
  await expect(amount(1)).toBeEnabled();
  expect(writes).toEqual([]);
});

test('本机切换目录后迟到的下载完成不会导航回旧目录', async ({ page }) => {
  await openDualWorkspace(page);
  const dir = 'D:\\演示工作区\\其他';
  const pending: Route[] = [];
  await page.route('**/api/SftpPackedDownloadPaths', route => { pending.push(route); });
  await page.route('**/api/LocalFsList', route => {
    if (route.request().postDataJSON().args[0] !== dir) return route.fallback();
    return route.fulfill({ json: { data: [localRow(dir, '其他文件.txt')] } });
  });
  await page.getByRole('button', { name: '下载整个目录' }).click();
  await expect.poll(() => pending.length).toBe(1);
  expect(pending[0].request().postDataJSON().args.slice(-1)).toEqual([localDir]);
  await enterLocalDir(page, dir);
  await expect(page.getByText('其他文件.txt')).toBeVisible();
  const after: string[] = [];
  page.on('request', r => {
    if (r.url().endsWith('/api/LocalFsList')) after.push(r.postDataJSON().args[0]);
  });
  await pending[0].fulfill({ json: { data: null } });
  await expect(page.getByText('已下载至 ' + localDir).first()).toBeVisible();
  // 覆盖旧实现在传输完成后延迟 800 毫秒刷新的时间窗。
  await page.waitForTimeout(1000);
  await expect(page.getByTitle('点击编辑本地路径')).toHaveText(dir);
  await expect(page.getByText('其他文件.txt')).toBeVisible();
  expect(after).toEqual([]);
});

test('本机关闭隐藏文件时立即清除旧选择，等待目录期间不能传出隐藏项', async ({ page }) => {
  const { writes } = await openDualWorkspace(page);
  const pending: Route[] = [];
  const hidden = '.临时备份';
  await page.route('**/api/LocalFsList', route => {
    if (!route.request().postDataJSON().args[1]) { pending.push(route); return; }
    return route.fulfill({ json: { data: [localRow(localDir, hidden)] } });
  });
  const toggle = async () => {
    await page.getByRole('button', { name: '更多本地文件操作' }).click();
    await page.getByRole('menuitemcheckbox', { name: '显示隐藏文件' }).click();
  };
  await toggle();
  await page.getByText(hidden, { exact: true }).click();
  const selected = page.getByRole('group', { name: '本机选中操作' });
  await expect(selected).toBeVisible();
  await toggle();
  await expect.poll(() => pending.length).toBe(1);
  await expect(page.getByText(hidden, { exact: true })).toHaveCount(0);
  await expect(selected).toHaveCount(0);
  await pending[0].fulfill({ json: { data: [localRow(localDir, localNames[0])] } });
  await expect(page.getByText(localNames[0], { exact: true })).toBeVisible();
  await toggle();
  await expect(page.getByText(hidden, { exact: true })).toBeVisible();
  await expect(selected).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('本机删除只提交一次，部分失败保留剩余的选中项', async ({ page }) => {
  await openDualWorkspace(page);
  const pending: Route[] = [];
  await page.route('**/api/LocalFsDeletePaths', route => { pending.push(route); });
  await page.route('**/api/LocalFsList', route => route.fulfill({ json: { data: [localRow(localDir, localNames[1])] } }));
  const grid = page.getByRole('grid', { name: '本机文件' });
  await grid.getByText(localNames[0]).click();
  await grid.getByText(localNames[1]).click({ modifiers: ['Shift'] });
  await grid.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await expect.poll(() => pending.length).toBe(1);
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('button', { name: '处理中' })).toBeDisabled();
  expect(pending[0].request().postDataJSON().args[0]).toEqual(localNames.slice(0, 2).map(name => localRow(localDir, name).path));
  await pending[0].fulfill({ json: { error: '剩余文件正被占用' } });
  await expect(dialog).toHaveCount(0);
  await expect(grid.getByText(localNames[0])).toHaveCount(0);
  await expect(grid.getByRole('row', { selected: true })).toHaveText(new RegExp(localNames[1]));
  expect(pending).toHaveLength(1);
});

test('远端筛选后全选只操作命中文件，不选中用于导航的上级目录', async ({ page }) => {
  const { pane } = await openWorkspace(page);
  const sent: unknown[][] = [];
  await page.route(/\/api\/SftpDelete(?:Paths)?$/, route => {
    sent.push(route.request().postDataJSON().args.slice(1));
    return route.fulfill({ json: { data: null } });
  });
  await pane.getByRole('button', { name: '展开目录 logs', exact: true }).press('Enter');
  const child = pane.getByText('app.log', { exact: true });
  await expect(child).toBeVisible();
  await pane.getByRole('button', { name: '筛选文件', exact: true }).click();
  await pane.getByPlaceholder('筛选文件名').fill('app.log');
  await expect(pane.getByText('README.md', { exact: true })).toHaveCount(0);
  await expect(child).toBeVisible();
  const list = pane.locator('.arc-list-contain');
  await list.press('Control+a');
  await list.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await saveMilestoneScreenshot(page, '07-remote-matches');
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent).toEqual([[workspace + '/logs/app.log']]);
});

test('远端多选删除失败后重新读取目录，只保留尚在的选中项', async ({ page }) => {
  const { panes: pane, writes } = await openDualWorkspace(page);
  const paths = ['构建产物.zip', '核验包.zip'];
  const pending: Route[] = [];
  await page.route('**/api/SftpDeletePaths', route => { pending.push(route); });
  await page.route(/\/api\/SftpList(?:Async)?$/, route => {
    if (route.request().postDataJSON().args[1] !== workspace) return route.fallback();
    return route.fulfill({ json: { data: [{
      name: paths[1], path: workspace + '/' + paths[1], size: 512, isDir: false,
      mode: '-rw-r--r--', permOctal: '0644', modTime: 1729606200
    }] } });
  });
  for (const name of paths) await pane.getByText(name, { exact: true }).click({ modifiers: ['Control'] });
  const list = pane.locator('.arc-list-contain');
  await list.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const names = dialog.getByRole('list', { name: '待删除的远端项目' });
  for (const name of paths) await expect(names).toContainText(workspace + '/' + name);
  await saveMilestoneScreenshot(page, '07-remote-delete');
  await dialog.getByRole('button', { name: '确认删除' }).click();
  await expect.poll(() => pending.length).toBe(1);
  expect(pending[0].request().postDataJSON().args[1]).toEqual(paths.map(name => workspace + '/' + name));
  await pending[0].fulfill({ json: { error: '第二个文件被占用' } });
  await expect(dialog).toHaveCount(0);
  await expect(pane.getByText(paths[0], { exact: true })).toHaveCount(0, { timeout: 2500 });
  await expect(pane.getByText(paths[1], { exact: true })).toBeVisible();
  await list.press('Delete');
  await expect(dialog).toContainText(paths[1]);
  await dialog.getByRole('button', { name: '取消' }).click();
  expect(pending).toHaveLength(1);
  expect(writes).toEqual([]);
});

test('远端五万项可以跳到末行，范围选择不挤动列表，取消后无删除请求', async ({ page }) => {
  const { panes: pane, writes } = await openDualWorkspace(page);
  const data = Array.from({ length: 50000 }, (_, n) => {
    const name = '交付-' + String(n).padStart(5, '0') + '.zip';
    return {
      name, path: workspace + '/' + name, size: 8192, isDir: false, isSymlink: false,
      mode: '-rw-r--r--', permOctal: '0644', linkTarget: '', modTime: 1729606200000,
    };
  });
  await page.route(/\/api\/SftpList(?:Async)?$/, route => route.fulfill({ json: { data } }));
  await pane.getByRole('button', { name: '刷新目录' }).click();
  const list = pane.locator('.arc-list-contain');
  await expect(list.getByText(data[0].name)).toBeVisible();
  const count = await list.locator('.arc-row-contain').count();
  console.log('远端 50000 项，首屏挂载', count);
  expect(count).toBeLessThan(70);
  await list.press('End');
  await expect(list.getByText(data.at(-1)!.name)).toBeInViewport();
  const top = (await list.boundingBox())!.y;
  await list.press('Shift+ArrowUp');
  await expect(pane.getByRole('button', { name: '下载选中 2 项' })).toBeEnabled();
  expect((await list.boundingBox())!.y).toBe(top);
  await expect(list.locator('[data-sftp-selected]')).toHaveCount(2);
  await list.press('Control+a');
  await expect(pane.getByRole('button', { name: '下载选中 50000 项' })).toBeEnabled();
  await list.press('Delete');
  const dialog = page.getByRole('alertdialog');
  const names = dialog.getByRole('list', { name: '待删除的远端项目' });
  await expect(names.getByText(data[0].name, { exact: true })).toBeVisible();
  expect(await names.getByRole('listitem').count()).toBeLessThan(30);
  await names.locator('..').evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(names.getByText(data.at(-1)!.name, { exact: true })).toBeInViewport();
  await dialog.getByRole('button', { name: '取消' }).click();
  await list.press('Escape');
  await expect(list.locator('[data-sftp-selected]')).toHaveCount(0);
  await list.press('Home');
  await expect(list.getByText(data[0].name)).toBeInViewport();
  expect(writes).toEqual([]);
});

test('远端框选只复用工具栏一行，窄栏保留多选操作和目录位置', async ({ page }) => {
  const { pane } = await openWorkspace(page);
  await resizeFileSidebar(page, pane, 186);
  const list = pane.locator('.arc-list-contain');
  const top = (await list.boundingBox())!.y;
  await list.press('Control+a');
  const download = pane.getByRole('button', { name: /下载选中 .* 项/ });
  await expect(download).toBeInViewport({ ratio: 1 });
  const buttons = pane.getByRole('group', { name: '文件列表操作' });
  await expect(buttons.getByRole('button')).toHaveCount(4);
  const more = buttons.getByRole('button', { name: '更多文件操作' });
  await expect(more).toBeInViewport({ ratio: 1 });
  await expect(pane.locator('[aria-current="location"]')).toHaveText('workspace');
  expect((await list.boundingBox())!.y).toBe(top);
  await page.mouse.move(640, 500);
  await saveMilestoneScreenshot(page, '07-remote-narrow');
  await more.click();
  await expect(page.getByRole('menuitem', { name: '压缩选中' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '修改权限' })).toBeVisible();
  await page.keyboard.press('Escape');
  await buttons.getByRole('button', { name: '取消选中' }).click();
  await expect(download).toHaveCount(0);
});
