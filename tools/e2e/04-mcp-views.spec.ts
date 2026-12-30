import { createServer } from 'node:net';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflowAndTruncation,
  attachErrorWatchers,
  ensureDemoHostConnected,
  saveMilestoneScreenshot,
  waitAppReady,
} from './helpers/assertions';

// 并行演示服务使用不同的本机临时端口，保留原有启动、授权和拒绝断言。
async function demoPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string') throw new Error('未取得演示端口');
  return String(address.port);
}

async function callApi<T>(page: import('@playwright/test').Page, method: string, args: unknown[] = []): Promise<T> {
  const resp = await page.request.post(`/api/${method}`, {
    data: { args },
  });
  expect(resp.ok(), `API ${method} HTTP ${resp.status()}`).toBeTruthy();
  const body = (await resp.json()) as { data?: T; error?: string };
  expect(body.error, `API ${method} error: ${body.error}`).toBeFalsy();
  return body.data as T;
}

test('04 - 切换主视图、已知主机指纹、MCP 策略配置与审批弹窗验证', async ({ page }) => {
  const errors = attachErrorWatchers(page);
  try {
    await waitAppReady(page);

    // 1. Switch primary sidebar views cleanly without layout overflow or text truncation.
    const sidebarNav = page.locator('aside[data-section="vault-sidebar"] nav').first();
    for (const pattern of [
      /Dual SFTP|双栏文件/,
      /Tunnels|端口转发/,
      /Keychain|钥匙串/,
      /Logs|连接日志/,
      /Hosts|主机管理/,
    ]) {
      const navBtn = sidebarNav.locator('button').filter({ hasText: pattern }).first();
      await navBtn.click();
      await page.waitForTimeout(180);
      await assertNoHorizontalOverflowAndTruncation(page, `sidebar-view-${pattern.source}`);
    }

    // Ensure at least one verified host key exists in known_hosts by connecting to demo host.
    await ensureDemoHostConnected(page);

    // 2. Open Settings dialog and inspect Known Hosts Manager.
    const settingsBtn = page.locator('button[aria-label="Settings"], button[aria-label="设置"]').first();
    await settingsBtn.click();

    const dialog = page.getByRole('dialog').first();
    await expect(dialog).toBeVisible({ timeout: 8_000 });

    const knownHostsNav = dialog.getByRole('button', { name: /Known Hosts|已知主机指纹/ }).first();
    await knownHostsNav.click();

    await expect(dialog.getByText(/Trusted Host Keys|受信任主机密钥|known_hosts/).first()).toBeVisible({
      timeout: 8_000,
    });
    const khSearch = dialog.locator('input[placeholder*="Search host"], input[placeholder*="搜索主机"]').first();
    await expect(khSearch).toBeVisible({ timeout: 5_000 });
    await khSearch.fill('127.0.0.1');
    await expect(dialog.getByText(/127\.0\.0\.1/).first()).toBeVisible({ timeout: 5_000 });
    await khSearch.fill('');
    await assertNoHorizontalOverflowAndTruncation(page, 'settings-known-hosts');

    // 3. Switch to MCP Gateway / MCP 安全网关, enable HTTP MCP, grant full access, and add a custom approval rule.
    const mcpNav = dialog.getByRole('button', { name: /MCP Gateway|MCP 安全网关/ }).first();
    await mcpNav.click();
    await expect(dialog.getByRole('tab', { name: '接入方式' }).first()).toBeVisible({ timeout: 8_000 });

    // 仅在当前演示数据目录配置本地服务。
    await dialog.getByRole('tab', { name: 'HTTP 服务' }).first().click();
    const httpSwitch = dialog
      .getByText('启用 HTTP 服务', { exact: true })
      .locator('xpath=ancestor::div[.//button[@role="switch"]][1]')
      .locator('button[role="switch"]')
      .first();
    await expect(httpSwitch).toBeVisible({ timeout: 5_000 });
    if ((await httpSwitch.getAttribute('aria-checked')) !== 'true') {
      await httpSwitch.click();
    }
    const portInput = dialog
      .getByText('监听端口', { exact: true })
      .locator('xpath=ancestor::div[.//input][1]')
      .locator('input')
      .first();
    await expect(portInput).toBeVisible({ timeout: 5_000 });
    await portInput.fill(await demoPort());

    // Switch to "权限与安全" tab to grant full access and configure a custom rule.
    await dialog.getByRole('tab', { name: '权限与安全' }).first().click();
    await expect(dialog.getByText('全局默认权限').first()).toBeVisible({ timeout: 8_000 });

    const fullAccessCard = dialog.locator('button', { hasText: '完全权限' }).first();
    await fullAccessCard.click();
    const grantConfirm = page.getByRole('button', { name: '确认授予' });
    if (await grantConfirm.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await grantConfirm.click();
    }

    const safetyHeader = dialog.locator('button', { hasText: '调用安全与自定义规则' }).first();
    await safetyHeader.click();
    await expect(dialog.getByText('人工审批策略').first()).toBeVisible({ timeout: 5_000 });

    const round = test.info().repeatEachIndex + 1;
    const ruleName = 'E2E高危拦截 ' + round;
    const marker = 'E2E_APPROVAL_CHECK_' + round + '_END';
    await dialog.locator('input[placeholder="规则名称"]').fill(ruleName);
    await dialog.locator('input[placeholder*="关键词或正则"]').fill(marker);
    await dialog.locator('button', { hasText: '添加规则' }).click();
    await expect(dialog.getByText(ruleName, { exact: true })).toBeVisible({ timeout: 5_000 });

    const applyBtn = dialog.locator('button', { hasText: '应用配置' }).first();
    await applyBtn.click();

    await dialog.getByRole('tab', { name: '接入方式' }).first().click();
    await dialog.getByRole('tab', { name: 'HTTP 服务' }).first().click();
    await expect(dialog.getByText('监听中').first()).toBeVisible({ timeout: 10_000 });
    await assertNoHorizontalOverflowAndTruncation(page, 'settings-mcp-panel');
    await saveMilestoneScreenshot(page, '04-mcp-settings-saved');

    // Close settings dialog so the live MCP approval dialog presents unobscured.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 5_000 });

    // 4. Drive a real HTTP MCP tool call that requires manual approval and verify McpApprovalDialog.
    const mcpStatus = await callApi<{
      httpRunning: boolean;
      httpEndpoint: string;
      httpToken: string;
    }>(page, 'GetMcpStatus');
    expect(mcpStatus.httpRunning).toBeTruthy();
    expect(mcpStatus.httpEndpoint).toBeTruthy();
    expect(mcpStatus.httpToken).toBeTruthy();

    const mcpHeaders = {
      Authorization: `Bearer ${mcpStatus.httpToken}`,
      'Content-Type': 'application/json',
      'X-Arcssh-Allow-Writes': 'true',
      'X-Arcssh-Client-Name': 'playwright-e2e',
      'X-Arcssh-Client-Version': '1.0.0',
    };

    const initResp = await page.request.post(mcpStatus.httpEndpoint, {
      headers: mcpHeaders,
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'playwright-e2e', version: '1.0.0' },
        },
      },
    });
    expect(initResp.ok()).toBeTruthy();
    const sessionIdHeader = initResp.headers()['mcp-session-id'];

    // Launch high-risk command call in parallel; backend suspends waiting on human approval.
    const rpcCallPromise = page.request.post(mcpStatus.httpEndpoint, {
      headers: {
        ...mcpHeaders,
        ...(sessionIdHeader ? { 'Mcp-Session-Id': sessionIdHeader } : {}),
      },
      data: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'arcssh_exec',
          arguments: {
            hostName: '本地演示环境',
            command: 'echo ' + marker,
          },
        },
      },
    });

    const approvalDialog = page
      .locator('[role="dialog"], [role="alertdialog"]')
      .filter({ hasText: 'MCP 操作人工审批' })
      .first();
    await expect(approvalDialog).toBeVisible({ timeout: 10_000 });
    await expect(approvalDialog).toContainText(marker);
    await assertNoHorizontalOverflowAndTruncation(page, 'mcp-approval-dialog');
    await saveMilestoneScreenshot(page, '04-mcp-approval-dialog');

    // Deny the request via UI and assert HTTP RPC immediately settles as denied.
    await approvalDialog.getByRole('button', { name: /拒绝/ }).click();
    await expect(approvalDialog).toBeHidden({ timeout: 5_000 });

    const rpcResp = await rpcCallPromise;
    expect(rpcResp.ok()).toBeTruthy();
    const rpcJson = (await rpcResp.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
      error?: { message?: string };
    };
    expect(rpcJson.result?.isError || rpcJson.error).toBeTruthy();
    const deniedText = JSON.stringify(rpcJson);
    expect(deniedText).toMatch(/approval\s*deny|denied|reject|拒绝|not approved|审批/i);

    errors.assertZeroErrors();
  } finally {
    errors.detach();
  }
});
