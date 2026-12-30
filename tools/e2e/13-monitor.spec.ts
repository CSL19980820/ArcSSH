import { expect, test, type Page, type Route } from '@playwright/test';
import { ensureDemoHostConnected, saveMilestoneScreenshot, waitAppReady } from './helpers/assertions';

test.use({ locale: 'zh-CN' });

async function openMonitor(page: Page) {
  await page.addInitScript(() => {
    const NativeSource = window.EventSource;
    window.EventSource = class extends NativeSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(this.url).pathname === '/events') {
          (window as Window & { monitorEvents?: EventSource }).monitorEvents = this;
        }
      }
    };
  });
  await page.route('**/api/LoadSessionRestoreSnapshot', route => route.fulfill({ json: { data: '' } }));
  await page.route('**/api/SaveSessionRestoreSnapshot', route => route.fulfill({ json: { data: null } }));
  const calls: string[] = [];
  const starts: Route[] = [];
  const reads: Route[] = [];
  await page.route('**/api/GetMonitorSnapshot', route => { reads.push(route); });
  await page.route('**/api/StartStreamMonitor', route => {
    starts.push(route);
    calls.push('stream');
  });
  await page.route('**/api/StopStreamMonitor', route => {
    calls.push('stop-stream');
    return route.fulfill({ json: { data: null } });
  });
  await page.route('**/api/StopMonitor', route => {
    calls.push('stop-poll');
    return route.fulfill({ json: { data: null } });
  });
  await page.route('**/api/SetMonitorMode', route => {
    calls.push(route.request().postDataJSON().args[2] ? 'details' : 'basic');
    return route.fulfill({ json: { data: null } });
  });
  await waitAppReady(page);
  await ensureDemoHostConnected(page);
  const panel = page.locator('[data-monitor-session]:visible');
  if (!(await panel.isVisible())) await page.keyboard.press('Control+Shift+m');
  await expect(panel).toBeVisible();
  await expect.poll(() => calls.at(-1)).toBe('details');
  const sessionId = await panel.getAttribute('data-monitor-session');
  expect(sessionId).toBeTruthy();
  const sample = (timestamp: number, cpuTotalPercent: number) => ({
    sessionId, timestamp, cpuTotalPercent, cpuCores: [15, 25, 35, 45], ip: '127.0.0.1',
    osName: 'Linux', osVersion: 'Demo', timezone: '', uptimeSeconds: 3600, load1: 1, load5: 1.1, load15: 1.2,
    memTotalBytes: 8 * 1024 ** 3, memUsedBytes: 3 * 1024 ** 3, memCachedBytes: 1024 ** 3, memFreeBytes: 4 * 1024 ** 3,
    swapTotalBytes: 0, swapUsedBytes: 0, netRxBytesPerSec: 4000, netTxBytesPerSec: 1200,
    netRxTotalBytes: 120000, netTxTotalBytes: 100000, diskTotalBytes: 0, diskUsedBytes: 0, disks: [],
  });
  const emit = (event: string, data: object) => page.evaluate(({ event, data }) => {
    const source = (window as Window & { monitorEvents?: EventSource }).monitorEvents;
    if (!source) throw new Error('找不到演示事件流');
    source.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
  }, { event, data });
  return { panel, calls, starts, reads, sessionId, sample, emit };
}

test('迟到的刷新不回退曲线，异常保留最近采样，流提前退出后可重试并恢复轻量轮询', async ({ page }) => {
  const { panel, calls, starts, reads, sessionId, sample, emit } = await openMonitor(page);
  const refresh = panel.getByRole('button', { name: '立即刷新' });
  await emit('monitor:update', sample(100, 21.2));
  await expect(panel.getByText('21.2%', { exact: true })).toBeVisible();
  await refresh.click();
  await expect.poll(() => reads.length).toBe(1);
  await expect(refresh).toBeDisabled();
  await emit('monitor:update', sample(300, 36.7));
  await reads[0].fulfill({ json: { data: sample(200, 15.1) } });
  await expect(refresh).toBeEnabled();
  await expect(panel.getByText('36.7%', { exact: true })).toBeVisible();
  await refresh.click();
  await expect.poll(() => reads.length).toBe(2);
  await reads[1].fulfill({ json: { error: '采样超时' } });
  await expect(panel.getByRole('alert')).toContainText('采样超时');
  await expect(panel.getByText('36.7%', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '重试' }).click();
  await expect.poll(() => reads.length).toBe(3);
  await reads[2].fulfill({ json: { data: sample(400, 41.3) } });
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel.getByText('41.3%', { exact: true })).toBeVisible();
  const stream = panel.getByRole('button', { name: '切换持久流式监控' });
  await stream.click();
  await expect.poll(() => calls.slice(-2)).toEqual(['stop-poll', 'stream']);
  await emit('monitor:error', { sessionId, error: '流式采集已中断' });
  await starts[0].fulfill({ json: { data: null } });
  await expect.poll(() => calls.at(-1)).toBe('details');
  await expect(panel.getByRole('alert')).toContainText('流式采集已中断');
  await saveMilestoneScreenshot(page, '13-monitor-recovery');
  await panel.getByRole('button', { name: '重试' }).click();
  await expect.poll(() => starts.length).toBe(2);
  await starts[1].fulfill({ json: { data: null } });
  await expect(stream).toHaveAttribute('aria-pressed', 'true');
  await emit('monitor:update', { ...sample(450, 45.1), loadUnavailable: true, load1: 0, load5: 0, load15: 0 });
  await expect(panel.getByText('45.1%', { exact: true })).toBeVisible();
  await expect(page.getByText('负载', { exact: true })).toHaveCount(0);
  await emit('monitor:update', { ...sample(460, 46.2), load1: 0, load5: 0, load15: 0 });
  await expect(panel.getByText('负载', { exact: true })).toBeVisible();
  await expect(panel.getByText('0.00', { exact: true })).toHaveCount(3);
  await emit('monitor:update', { ...sample(500, 56.8), osName: 'Windows 11', osVersion: '', disks: null });
  await expect(panel.getByText('56.8%', { exact: true })).toBeVisible();
  await expect(panel.getByText('负载', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('缓存', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('可用', { exact: true })).toHaveCount(1);
  await expect(panel.getByText('查看进程列表')).toHaveCount(1);
  await panel.getByRole('button', { name: '收起监控栏' }).click();
  await expect.poll(() => calls.slice(-2)).toEqual(['stop-stream', 'basic']);
  expect(calls.filter(name => name === 'stop-stream')).toHaveLength(1);
});

test('网卡切换和断流时保留真实零值，鼠标和方向键能核对同一时刻的速率与累计量', async ({ page }) => {
  const { panel, sample, emit } = await openMonitor(page);
  const t = Date.UTC(2026, 0, 15, 2, 5, 0);
  const cpu = panel.getByRole('img', { name: 'CPU 使用率趋势' });
  const chart = panel.getByRole('img', { name: '网络速率趋势' });
  const network = panel.locator('section').filter({ has: page.getByRole('img', { name: '网络速率趋势' }) });
  const idle = {
    ...sample(t, 0), networkInterface: 'eth0', netTxBytesPerSec: 0, netRxBytesPerSec: 0,
    netTxTotalBytes: 512, netRxTotalBytes: 256,
  };
  await emit('monitor:update', idle);
  await expect(panel.getByText('0.0%', { exact: true })).toBeVisible();
  await expect(network.getByText('峰值 0 B/s', { exact: true })).toBeVisible();
  await expect(network.getByText('0 B/s', { exact: true })).toHaveCount(2);
  await emit('monitor:update', { ...sample(t + 2000, 44.5), networkInterface: 'eth0', netTxBytesPerSec: 375, netRxBytesPerSec: 200 });
  await expect(network.getByText('峰值 375 B/s', { exact: true })).toBeVisible();
  await emit('monitor:update', { ...idle, timestamp: t + 4000, cpuUnavailable: true, netRxUnavailable: true });
  await expect(panel.getByText('0.0%', { exact: true })).toHaveCount(0);
  await expect(network.getByText('--', { exact: true })).toHaveCount(1);
  await expect(network.getByText('0 B/s', { exact: true })).toHaveCount(1);
  await emit('monitor:update', { ...sample(t + 124000, 42.1), networkInterface: 'eth1', netTxUnavailable: true, netRxUnavailable: true });
  await emit('monitor:update', { ...sample(t + 126000, 37.4), networkInterface: 'eth1' });
  await emit('monitor:update', { ...sample(t + 128000, 26.5), networkInterface: 'eth1', netTxBytesPerSec: 3500, netRxBytesPerSec: 2200 });
  await expect(panel.getByText('26.5%', { exact: true })).toBeVisible();
  await expect(network.getByText('eth1', { exact: true })).toBeVisible();
  await cpu.hover();
  await expect(panel.getByText('间隔 2分', { exact: true })).toBeVisible();
  await expect(panel.getByText('26.5%', { exact: true })).toHaveCount(0);
  await chart.hover();
  await expect(network.getByText('间隔 2分', { exact: true })).toBeVisible();
  await expect(network.getByText('--', { exact: true })).toHaveCount(2);
  await saveMilestoneScreenshot(page, '13-monitor-gaps');
  await chart.press('Home');
  await expect(network.getByText('eth0', { exact: true })).toBeVisible();
  await expect(network.getByText('0 B/s', { exact: true })).toHaveCount(2);
  await expect(network).toContainText('512 B');
  await chart.press('ArrowRight');
  await expect(network.getByText('375 B/s', { exact: true })).toBeVisible();
  await chart.press('ArrowRight');
  await expect(network.getByText('--', { exact: true })).toHaveCount(1);
  await chart.press('ArrowRight');
  await expect(network.getByText('间隔 2分', { exact: true })).toBeVisible();
  await chart.press('End');
  await expect(network.getByText('eth1', { exact: true })).toBeVisible();
  await expect(network.getByText('3.4 KB/s', { exact: true })).toBeVisible();
  await expect(network).not.toContainText('512 B');
});

test('进程和容器独立显示，列表失败只重试对应一项，离开后忽略迟到结果', async ({ page }) => {
  const requests: Record<string, Route[]> = { ListSessionProcesses: [], ListSessionListeningPorts: [],
    ListSessionSystemdUnits: [], ListSessionContainers: [] };
  for (const method of Object.keys(requests)) {
    await page.route('**/api/' + method, route => { requests[method].push(route); });
  }
  const { panel } = await openMonitor(page);
  const proc = panel.getByRole('tab', { name: '进程', exact: true });
  await proc.click();
  await expect.poll(() => requests.ListSessionListeningPorts.length).toBe(1);
  await expect.poll(() => requests.ListSessionProcesses.length).toBe(1);
  await expect(panel.getByText('监听端口', { exact: true })).toBeVisible();
  await expect(panel.getByText('系统进程', { exact: true })).toBeVisible();
  const process = { pid: 327, user: 'demo', cpuPercent: 12, memPercent: 3, state: 'S', command: 'demo-worker' };
  await requests.ListSessionProcesses[0].fulfill({ json: { data: [process] } });
  await expect(panel.getByText('demo-worker', { exact: true })).toBeVisible();
  await requests.ListSessionListeningPorts[0].fulfill({ json: { error: '端口信息暂不可用' } });
  await expect(panel.getByRole('alert')).toContainText('端口信息暂不可用');
  await expect(panel.getByText('监听端口', { exact: true })).toBeVisible();
  await expect(panel.getByText('系统进程 (1)', { exact: true })).toBeVisible();
  await expect(panel.getByText('CPU 12.0%', { exact: true })).toBeVisible();
  await expect(panel.getByText('内存 3.0%', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '结束 PID 327 (SIGTERM)', exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '强制结束 PID 327 (SIGKILL)', exact: true })).toBeVisible();
  await saveMilestoneScreenshot(page, '13-monitor-processes');
  await panel.getByRole('button', { name: '重试' }).click();
  await expect.poll(() => requests.ListSessionListeningPorts.length).toBe(2);
  expect(requests.ListSessionProcesses).toHaveLength(1);
  await panel.getByRole('tab', { name: '服务', exact: true }).click();
  await requests.ListSessionListeningPorts[1].fulfill({ json: { error: '旧端口请求失败' } });
  await expect.poll(() => requests.ListSessionContainers.length).toBe(1);
  await expect.poll(() => requests.ListSessionSystemdUnits.length).toBe(1);
  await requests.ListSessionContainers[0].fulfill({ json: { data: [
    { id: 'demo-1', name: 'demo-container', image: 'demo:1', state: 'running', runtime: 'docker', ports: '', status: 'Up' },
  ] } });
  await requests.ListSessionSystemdUnits[0].fulfill({ json: { error: '服务状态不可用' } });
  await expect(panel.getByText('demo-container', { exact: true })).toBeVisible();
  await expect(panel.getByRole('alert')).toContainText('服务状态不可用');
  await expect(panel.getByText('Systemd 服务', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '重试' }).click();
  await expect.poll(() => requests.ListSessionSystemdUnits.length).toBe(2);
  await requests.ListSessionSystemdUnits[1].fulfill({ json: { data: [] } });
  await expect(panel.getByText('Systemd 服务 (0)', { exact: true })).toBeVisible();
  expect(requests.ListSessionContainers).toHaveLength(1);
  await expect(page.getByText('旧端口请求失败')).toHaveCount(0);
});
