import { test, expect, type Page, type Route } from '@playwright/test';
import { ensureDemoHostConnected, ensureSftpPaneVisible, resizeFileSidebar, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test.use({ locale: 'zh-CN' });

async function captureTransferEvents(page: Page) {
  await page.addInitScript(() => {
    // 通过浏览器演示版的同一个事件入口回放进度，不向真实主机发起传输。
    const NativeSource = window.EventSource;
    window.EventSource = class extends NativeSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(this.url).pathname === '/events') {
          (window as Window & { transferEvents?: EventSource }).transferEvents = this;
        }
      }
    };
  });
}

async function openTransferCenter(page: Page) {
  await waitAppReady(page);
  return showTransferCenter(page);
}

async function showTransferCenter(page: Page) {
  await page.keyboard.press('Control+Shift+p');
  await page.keyboard.insertText('传输中心');
  await page.getByRole('option', { name: /传输中心/ }).first().click();
  const dialog = page.getByRole('dialog', { name: '传输中心' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function emitTransfer(page: Page, row: object) {
  await page.evaluate(record => {
    const source = (window as Window & { transferEvents?: EventSource }).transferEvents;
    if (!source) throw new Error('找不到演示版事件流');
    source.dispatchEvent(new MessageEvent('sftp:progress', { data: JSON.stringify(record) }));
  }, row);
}

test('同名冲突只处理当前批次，回执不明时保留原选择并允许重试', async ({ page }) => {
  await captureTransferEvents(page);
  const prompts = ['first', 'second', 'third'].map(transferId => ({
    transferId, direction: 'upload', srcPath: '/' + transferId + '/report.csv', dstPath: '/out/report.csv',
    isDir: false, srcSize: 1024, dstSize: 512, dstMtime: 0,
  }));
  const submissions: unknown[][] = [];
  const checks: Route[] = [];
  await page.route('**/api/SftpResolveConflict', route => {
    const args = route.request().postDataJSON().args;
    submissions.push(args);
    return route.fulfill({ json: args[0] === 'second' ? { error: '未收到答复' } : { data: null } });
  });
  await page.route('**/api/SftpPendingConflicts', route => { checks.push(route); });
  await waitAppReady(page);
  await page.evaluate(items => {
    const source = (window as Window & { transferEvents?: EventSource }).transferEvents;
    if (!source) throw new Error('找不到演示版事件流');
    for (const item of items) {
      source.dispatchEvent(new MessageEvent('sftp:conflict', { data: JSON.stringify(item) }));
    }
  }, [prompts[0], prompts[0], prompts[1], prompts[2]]);

  const dialog = page.getByRole('alertdialog', { name: /report\.csv/ });
  const all = dialog.getByRole('checkbox');
  await expect(dialog).toContainText('1 / 3');
  await expect(dialog).toContainText(prompts[0].srcPath);
  await all.click();
  await dialog.getByRole('button', { name: '跳过' }).click();
  await expect(dialog).toContainText(prompts[1].srcPath);
  await expect(all).not.toBeChecked();
  await all.click();
  const keep = dialog.getByRole('button', { name: '保留副本' });
  for (const result of [{ data: prompts.slice(1) }, { error: '暂时无法查询' }, { data: [prompts[2]] }]) {
    await expect(keep).toBeEnabled();
    await expect(all).toBeChecked();
    await keep.click();
    await expect.poll(() => checks.length).toBe(1);
    await expect(keep).toBeDisabled();
    await page.keyboard.press('Escape');
    await checks.shift()!.fulfill({ json: result });
  }
  await expect(dialog).toContainText(prompts[2].srcPath);
  await expect(all).not.toBeChecked();
  await dialog.getByRole('button', { name: '中止传输' }).click();
  await expect(dialog).toBeHidden();
  expect(submissions).toEqual([
    ['first', 'skip', true],
    ['second', 'keep-both', true],
    ['second', 'keep-both', true],
    ['second', 'keep-both', true],
    ['third', 'cancel', false],
  ]);
});

test('传输中心加载期间保留已完成事件，暂停与已取消分开显示', async ({ page }) => {
  await captureTransferEvents(page);
  const lists: Route[] = [];
  await page.route('**/api/SftpListTransfers', route => { lists.push(route); });
  const row = (id: string, name: string, status: string, direction = 'download') => ({
    transferId: id, sessionId: 'demo', fileName: name, localPath: '/tmp/' + name,
    remotePath: '/home/ops/' + name, direction, bytesDone: 1048576, bytesTotal: 4194304,
    bytesPerSec: status === 'running' ? 524288 : 0, resumable: direction !== 'relay',
    updatedAt: 100, status,
  });
  const initial = [
    row('one', '项目配置.zip', 'running'),
    row('two', '巡检报告.csv', 'paused', 'upload'),
    row('three', '日志归档.tar.gz', 'running', 'relay'),
    row('four', '已取消的备份.zip', 'cancelled'),
    { ...row('five', '远端文档.pdf', 'error'), error: '目录不可用' },
  ];
  const dialog = await openTransferCenter(page);
  await expect.poll(() => lists.length).toBe(1);
  const done = { ...initial[0], status: 'done', bytesDone: 4194304, bytesPerSec: 0, updatedAt: 110 };
  await emitTransfer(page, done);
  await expect(dialog.getByText('项目配置.zip')).toBeVisible();
  await lists[0].fulfill({ json: { data: initial } });
  await expect(dialog.getByRole('button', { name: '全部 (5)' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '传输中 (1)' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '历史 (3)' })).toBeVisible();
  await expect(dialog.getByText('已取消', { exact: true })).toBeVisible();
  await expect(dialog.getByText('完成', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '暂停传输' })).toHaveCount(0);
  await saveMilestoneScreenshot(page, '08-transfer-center');
  await dialog.getByRole('button', { name: '失败 (1)' }).click();
  await expect(dialog.getByText('远端文档.pdf')).toBeVisible();
  await expect(dialog.getByText('巡检报告.csv')).toHaveCount(0);
  const search = dialog.getByRole('textbox', { name: '搜索传输任务' });
  await search.fill('/home/ops/远端文档.PDF');
  await expect(dialog.getByText('远端文档.pdf')).toBeVisible();
  await search.fill('不存在的文件');
  await expect(dialog.getByText('没有匹配的传输任务')).toBeVisible();
  await search.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(search).toHaveValue('');
  await expect(dialog.getByRole('button', { name: '失败 (1)' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: '已暂停 (1)' }).click();
  await expect(dialog.getByText('巡检报告.csv')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '断点续传' })).toBeEnabled();
  await expect(dialog.getByText('已取消', { exact: true })).toHaveCount(0);
});

test('主机筛选只批量处理匹配任务，等待续传可取消，失败项可重试', async ({ page }) => {
  await captureTransferEvents(page);
  const row = (id: string, status: string, hostName = '华东归档', direction = 'download') => ({
    transferId: id, sessionId: hostName === '华东归档' ? 'east' : 'west', hostName,
    fileName: id + '.csv', localPath: '/tmp/' + id + '.csv', remotePath: '/data/' + id + '.csv',
    direction, status, bytesDone: 1024, bytesTotal: 8192, startedAt: 1, updatedAt: 2,
    resumable: direction !== 'relay',
  });
  const paused = Array.from({ length: 6 }, (_, i) => row('报表-' + (i + 1), 'paused'));
  const initial = [
    ...paused, row('未选中', 'paused', '西部备份'), row('指标', 'running'), row('趋势', 'running'),
    row('跨机', 'running', '华东归档', 'relay'), row('其他', 'running', '西部备份'),
  ];
  const pauseIds: string[] = [];
  const resume = new Map<string, Route>();
  await page.route('**/api/SftpListTransfers', route => route.fulfill({ json: { data: initial } }));
  await page.route('**/api/SftpPauseTransfer', route => {
    const id = route.request().postDataJSON().args[0];
    pauseIds.push(id);
    return route.fulfill({ json: id === '指标' ? { data: null } : { error: '任务已结束' } });
  });
  await page.route('**/api/SftpResumeTransfer', route => {
    const id = route.request().postDataJSON().args[0];
    expect(resume.has(id)).toBeFalsy();
    resume.set(id, route);
  });
  const dialog = await openTransferCenter(page);
  await dialog.getByRole('textbox', { name: '搜索传输任务' }).fill('华东');
  await dialog.getByRole('button', { name: '传输中 (4)' }).click();
  await dialog.getByRole('button', { name: '暂停 2 项' }).click();
  await expect(page.getByText('已接收 1，失败 1', { exact: true })).toBeVisible();
  expect(pauseIds.sort()).toEqual(['指标', '趋势'].sort());
  await expect(page.getByText('任务已结束', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '已暂停 (7)' }).click();
  await expect(dialog.getByText('未选中.csv')).toHaveCount(0);
  await dialog.getByRole('button', { name: '继续 6 项' }).click();
  await expect.poll(() => [...resume.keys()].sort()).toEqual(paused.slice(0, 4).map(row => row.transferId));
  for (const record of paused.slice(0, 4)) {
    await emitTransfer(page, { ...record, status: 'running', startedAt: 3, updatedAt: 3 });
  }
  await expect(dialog.getByText('等待续传')).toHaveCount(2);
  await saveMilestoneScreenshot(page, '08-transfer-queued');
  await dialog.getByRole('button', { name: '取消排队' }).last().click();
  await expect(dialog.getByText('等待续传')).toHaveCount(1);
  await resume.get('报表-1')!.fulfill({ json: { data: null } });
  await expect.poll(() => resume.has('报表-5')).toBeTruthy();
  await emitTransfer(page, { ...paused[0], status: 'done', updatedAt: 4, startedAt: 3 });
  await emitTransfer(page, { ...paused[1], status: 'error', error: '磁盘空间不足', updatedAt: 4, startedAt: 3 });
  await resume.get('报表-2')!.fulfill({ json: { error: '磁盘空间不足' } });
  for (const record of paused.slice(2, 5)) {
    await emitTransfer(page, { ...record, status: 'done', updatedAt: 4, startedAt: 3 });
    await resume.get(record.transferId)!.fulfill({ json: { data: null } });
  }
  await expect(page.getByText('已完成 4，已取消 1，失败 1', { exact: true })).toBeVisible();
  expect(resume.size).toBe(5);
  await dialog.getByRole('button', { name: '失败 (1)' }).click();
  await expect(dialog.getByText('报表-2.csv')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '断点续传' })).toBeEnabled();
  await saveMilestoneScreenshot(page, '08-transfer-partial');
  resume.delete('报表-2');
  await dialog.getByRole('button', { name: '断点续传' }).click();
  await expect.poll(() => resume.has('报表-2')).toBeTruthy();
  await expect(dialog.getByRole('button', { name: '断点续传' })).toBeDisabled();
  await resume.get('报表-2')!.fulfill({ json: { data: null } });
  await emitTransfer(page, { ...paused[1], status: 'done', updatedAt: 6, startedAt: 5 });
  await expect(dialog.getByRole('button', { name: '失败 (0)' })).toBeVisible();
});

test('会话编号重用不更换历史主机，同名主机可分开筛选、查错和批量继续', async ({ page }) => {
  await captureTransferEvents(page);
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  const files = await ensureSftpPaneVisible(page);
  const sessionId = await files.getAttribute('data-sftp-drop-session');
  expect(sessionId).toBeTruthy();
  const row = (transferId: string, fileName: string, hostId?: string, hostName?: string) => ({
    transferId, sessionId, fileName, hostId, hostName, localPath: '/tmp/' + fileName,
    remotePath: '/data/' + fileName, direction: 'download', status: 'paused', resumable: true,
    bytesDone: 1024, bytesTotal: 8192, startedAt: 1, updatedAt: 2,
  });
  const failed = {
    ...row('failed', '归档目录', 'east-1', '华东归档'), status: 'error', error: '磁盘空间不足', childrenCount: 1,
  };
  const initial = [
    row('first', '报表一.csv', 'east-1', '华东归档'),
    row('second', '报表二.csv', 'east-1', '华东归档'),
    row('another', '另一主机.csv', 'east-2', '华东归档'),
    row('path', '华东归档.csv', 'west', '西部备份'),
    { ...row('missing-id', '仅有名字.csv', undefined, '华东归档'), resumable: false },
    { ...row('legacy', '历史任务.csv'), status: 'done', resumable: false },
    { ...row('live', '当前任务.csv'), status: 'running' },
    failed,
  ];
  const resumed: string[] = [];
  await page.route('**/api/SftpListTransfers', route => route.fulfill({ json: { data: initial } }));
  await page.route('**/api/SftpListTransferChildren', route => route.fulfill({ json: { data: [{
    ...failed, parentId: 'failed', transferId: 'child', fileName: '明细.csv',
    remotePath: '/data/归档目录/明细.csv', error: '写入失败', childrenCount: 0,
  }] } }));
  await page.route('**/api/SftpResumeTransfer', route => {
    resumed.push(route.request().postDataJSON().args[0]);
    return route.fulfill({ json: { data: null } });
  });

  const dialog = await showTransferCenter(page);
  const task = (name: string) => dialog.locator('[data-index]').filter({ hasText: name });
  await expect(task('历史任务.csv').getByText('原主机未知')).toBeVisible();
  await expect(task('当前任务.csv').getByText('本地演示环境')).toBeVisible();
  await expect(task('仅有名字.csv').getByRole('button', { name: /仅显示此主机/ })).toHaveCount(0);
  const search = dialog.getByRole('textbox', { name: '搜索传输任务' });
  await search.fill('本地演示环境');
  await expect(dialog.locator('[data-index]')).toHaveCount(1);
  await expect(dialog.getByText('当前任务.csv')).toBeVisible();
  await search.fill('华东归档');
  await expect(dialog.getByText('华东归档.csv')).toBeVisible();
  await expect(task('另一主机.csv').getByRole('button', { name: /华东归档 · east-2/ })).toBeVisible();
  await task('报表一.csv').getByRole('button', { name: /仅显示此主机的传输 华东归档 · east-1/ }).click();
  await expect(search).toHaveValue('华东归档');
  await expect(dialog.locator('[data-index]')).toHaveCount(3);
  await expect(dialog.getByText('另一主机.csv')).toHaveCount(0);
  await expect(dialog.getByText('华东归档.csv')).toHaveCount(0);
  await expect(dialog.getByText('仅有名字.csv')).toHaveCount(0);
  await search.fill('磁盘空间不足');
  await expect(dialog.getByText('归档目录', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '展开 1 个子文件' }).click();
  await expect(dialog.getByText('明细.csv')).toHaveAttribute('title', '/data/归档目录/明细.csv');
  await expect(dialog.getByText('写入失败')).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  const clearHost = dialog.getByRole('button', { name: '清除主机筛选 华东归档' });
  await expect(clearHost).toBeVisible();
  await saveMilestoneScreenshot(page, '08-transfer-host-filter');
  await dialog.getByRole('button', { name: '已暂停 (5)' }).click();
  await dialog.getByRole('button', { name: '继续 2 项' }).click();
  await expect.poll(() => resumed.slice().sort()).toEqual(['first', 'second']);
  await clearHost.click();
  await expect(dialog.getByText('另一主机.csv')).toBeVisible();
  await expect(dialog.getByText('华东归档.csv')).toBeVisible();
});

test('旧记录提示重选，取消后的重试只提交原编号，换连接被拒后保留记录', async ({ page }) => {
  await captureTransferEvents(page);
  const copy = {
    transferId: 'copy', sessionId: 'reused', direction: 'upload', status: 'cancelled', resumable: true,
    fileName: '归档 (1).csv', localPath: '/tmp/归档.csv', remotePath: '/data/归档 (1).csv',
    bytesDone: 512, bytesTotal: 2048, startedAt: 1, updatedAt: 2,
  };
  const records = [
    copy,
    { ...copy, transferId: 'old', fileName: '旧上传.csv', status: 'paused', resumable: false },
    { ...copy, transferId: 'old-folder', fileName: '旧目录', status: 'paused', direction: 'download', resumable: false },
    { ...copy, transferId: 'relay', fileName: '跨机.txt', status: 'error', direction: 'relay', resumable: false },
  ];
  const requests: Route[] = [];
  await page.route('**/api/SftpListTransfers', route => route.fulfill({ json: { data: records } }));
  await page.route(/\/api\/Sftp(?:ResumeTransfer|DownloadPaths|UploadPaths|RelayTransfer)$/, route => {
    requests.push(route);
  });
  const dialog = await openTransferCenter(page);
  await expect(dialog.getByText('请重选上传项和目标')).toBeVisible();
  await expect(dialog.getByText('请重选下载项和目标')).toBeVisible();
  await expect(dialog.getByText('请重选跨机传输两端')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '断点续传' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '已暂停 (2)' }).click();
  await expect(dialog.getByRole('button', { name: /^继续 .*项/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: '全部 (4)' }).click();
  const retry = dialog.getByRole('button', { name: '重试传输' });
  await expect(retry).toHaveCount(1);
  await saveMilestoneScreenshot(page, '08-transfer-reselect');
  const search = dialog.getByRole('textbox', { name: '搜索传输任务' });
  await search.fill('归档');
  await retry.click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].request().url()).toMatch(/\/api\/SftpResumeTransfer$/);
  expect(requests[0].request().postDataJSON().args).toEqual(['copy']);
  await expect(retry).toBeDisabled();
  await requests[0].fulfill({ json: { error: '未找到原连接，请用原主机和账号重新连接后再续传' } });
  await expect(page.getByText(/未找到原连接/)).toBeVisible();
  await expect(search).toHaveValue('归档');
  await expect(dialog.getByText(copy.fileName, { exact: true })).toBeVisible();
  await expect(retry).toBeEnabled();

  await retry.click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1].request().postDataJSON().args).toEqual(['copy']);
  const restarted = { ...copy, sessionId: 'original-reopened', status: 'running', startedAt: 3, updatedAt: 4 };
  await emitTransfer(page, restarted);
  await expect(dialog.getByRole('button', { name: '取消传输' })).toBeEnabled();
  await emitTransfer(page, copy);
  await emitTransfer(page, { ...restarted, status: 'done', updatedAt: 5, bytesDone: copy.bytesTotal });
  await requests[1].fulfill({ json: { data: null } });
  await expect(dialog.getByText('完成', { exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(requests).toHaveLength(2);
});

test('加载失败可重试，清除历史后迟到进度不会恢复已移除记录', async ({ page }) => {
  await captureTransferEvents(page);
  const record = {
    transferId: 'history', sessionId: 'east', fileName: '归档.csv', remotePath: '/data/归档.csv',
    localPath: '/tmp/归档.csv', direction: 'download', status: 'done', bytesDone: 2048,
    bytesTotal: 2048, startedAt: 1, updatedAt: 3, hostName: '华东归档', childrenCount: 1,
  };
  let reads = 0;
  let clears = 0;
  const childReads: Route[] = [];
  await page.route('**/api/SftpListTransferChildren', route => { childReads.push(route); });
  await page.route('**/api/SftpListTransfers', route => route.fulfill({
    json: ++reads === 1 ? { error: '传输历史暂不可用' } : { data: [record] },
  }));
  await page.route('**/api/SftpClearCompletedTransfers', route => {
    clears++;
    return route.fulfill({ json: { data: null } });
  });
  const dialog = await openTransferCenter(page);
  await expect(dialog.getByText('传输历史暂不可用')).toBeVisible();
  await dialog.getByRole('button', { name: '重新加载' }).click();
  await expect(dialog.getByText('归档.csv')).toBeVisible();
  const expand = dialog.getByRole('button', { name: '展开 1 个子文件' });
  await expand.click();
  await expect.poll(() => childReads.length).toBe(1);
  await dialog.getByRole('button', { name: '收起子文件' }).click();
  await expand.click();
  await expect.poll(() => childReads.length).toBe(2);
  const child = { ...record, transferId: 'child', parentId: record.transferId, fileName: '最新清单.csv' };
  await childReads[1].fulfill({ json: { data: [child] } });
  await expect(dialog.getByText('最新清单.csv')).toBeVisible();
  await childReads[0].fulfill({ json: { data: [{ ...child, fileName: '旧清单.csv' }] } });
  await expect(dialog.getByText('旧清单.csv')).toHaveCount(0);
  await dialog.getByRole('button', { name: '清除全部传输历史' }).click();
  await expect.poll(() => reads).toBe(3);
  expect(clears).toBe(1);
  await emitTransfer(page, { ...record, status: 'running', updatedAt: 2 });
  await emitTransfer(page, { ...record, transferId: 'fresh', status: 'running', fileName: '新任务.csv' });
  await expect(dialog.getByText('新任务.csv')).toBeVisible();
  await expect(dialog.getByText('归档.csv')).toHaveCount(0);
});

test('会话弹层只渲染视口附近的任务，失败下载优先续传，跨机定位使用源路径', async ({ page }) => {
  await captureTransferEvents(page);
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  const actions: string[][] = [];
  let finishPause!: () => void;
  const pause = new Promise<void>(resolve => { finishPause = resolve });
  await page.route(/\/api\/Sftp(?:PauseTransfer|ResumeTransfer|CancelTransfer|DownloadPaths|UploadPaths|RelayTransfer)$/, async route => {
    actions.push([route.request().url().split('/').pop()!, ...route.request().postDataJSON().args]);
    if (route.request().url().endsWith('SftpPauseTransfer')) await pause;
    return route.fulfill({ json: { data: null } });
  });
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  const files = await ensureSftpPaneVisible(page);
  const sessionId = await files.getAttribute('data-sftp-drop-session');
  expect(sessionId).toBeTruthy();
  const base = {
    sessionId, fileName: '资料.csv', localPath: '/tmp/资料.csv', remotePath: '/reports/资料.csv',
    direction: 'download', bytesDone: 1024, bytesTotal: 4096, startedAt: 1, updatedAt: 2, resumable: true,
  };
  await page.evaluate(record => {
    const source = (window as Window & { transferEvents?: EventSource }).transferEvents;
    if (!source) throw new Error('找不到演示版事件流');
    for (let index = 1; index <= 160; index++) {
      const row = { ...record, transferId: 'item-' + index, fileName: '文件-' + index + '.csv', status: 'paused' };
      source.dispatchEvent(new MessageEvent('sftp:progress', { data: JSON.stringify(row) }));
    }
  }, base);
  await emitTransfer(page, { ...base, transferId: 'failed', status: 'error', error: '网络中断' });
  await emitTransfer(page, { ...base, transferId: 'relay', sessionId: 'other', srcSessionId: sessionId,
    dstSessionId: 'other', srcPath: '/source/资料.csv', direction: 'relay', status: 'running', resumable: false });
  await emitTransfer(page, { ...base, transferId: 'running', status: 'running', fileName: '运行中.csv' });
  await resizeFileSidebar(page, files, 186);
  await page.mouse.move(630, 300);
  const summary = page.getByText('传输中 2', { exact: true });
  await expect(summary).toBeVisible();
  expect(await summary.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expect(files.getByRole('button', { name: '清除本会话传输历史' })).toBeInViewport({ ratio: 1 });
  await saveMilestoneScreenshot(page, '08-footer');
  await files.getByRole('button', { name: '传输管理', exact: true }).click();
  const menu = page.locator('[data-slot="popover-content"]:visible').filter({ hasText: '传输管理' });
  await expect(menu.getByText('运行中.csv', { exact: true })).toBeVisible();
  await expect(menu.getByText('/source', { exact: true })).toBeVisible();
  await menu.getByRole('button', { name: '暂停传输', exact: true }).click();
  await expect.poll(() => actions).toEqual([['SftpPauseTransfer', 'running']]);
  await menu.locator('.group').filter({ hasText: '运行中.csv' }).getByRole('button', { name: '取消传输', exact: true }).click();
  await expect(page.getByText('上一项操作仍在处理中')).toBeVisible();
  finishPause();
  await menu.getByRole('button', { name: /已暂停\s*160/ }).click();
  await expect(menu.getByText('文件-160.csv', { exact: true })).toBeVisible();
  await expect(menu.getByText('文件-1.csv', { exact: true })).toHaveCount(0);
  expect(await menu.getByRole('button', { name: '断点续传' }).count()).toBeLessThan(25);
  await saveMilestoneScreenshot(page, '08-transfer-session');
  await menu.getByRole('button', { name: /失败\s*1/ }).click();
  await menu.getByRole('button', { name: '断点续传' }).click();
  await expect.poll(() => actions).toEqual([['SftpPauseTransfer', 'running'], ['SftpResumeTransfer', 'failed']]);

  const copy = { ...base, direction: 'upload', status: 'cancelled', transferId: 'owned',
    remotePath: '/reports/资料 (1).csv', fileName: '资料 (1).csv' };
  await emitTransfer(page, copy);
  await emitTransfer(page, { ...copy, transferId: 'unknown', fileName: '资料.csv',
    remotePath: '/reports/资料.csv', resumable: false });
  await menu.getByRole('button', { name: /上传\s*2/ }).click();
  const unowned = menu.locator('.group').filter({ hasText: '请重选上传项和目标' });
  await expect(unowned.getByText('资料.csv', { exact: true })).toBeVisible();
  await expect(unowned.getByRole('button', { name: '重试传输' })).toHaveCount(0);
  await menu.getByRole('button', { name: '重试传输' }).click();
  await expect.poll(() => actions).toEqual([
    ['SftpPauseTransfer', 'running'], ['SftpResumeTransfer', 'failed'], ['SftpResumeTransfer', 'owned'],
  ]);
});
