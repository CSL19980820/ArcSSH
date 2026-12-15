import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.ARCSSH_E2E_PORT || '18765');
const BASE_URL = process.env.ARCSSH_E2E_BASE_URL || `http://127.0.0.1:${PORT}`;
const REPO_ROOT = path.resolve(__dirname, '../..');
const RUN_ID = process.env.ARCSSH_E2E_RUN_ID || `${process.pid}`;
const DATA_DIR = process.env.ARCSSH_E2E_DATA_DIR || path.join(os.tmpdir(), `arcssh-e2e-data-${RUN_ID}`);
export const SCREENSHOT_DIR =
  process.env.ARCSSH_E2E_SCREENSHOT_DIR || path.join(os.tmpdir(), 'arcssh-e2e-screenshots');

function resolveChromiumExecutable(headless: boolean): string | undefined {
  const override = process.env.ARCSSH_E2E_CHROMIUM_PATH?.trim();
  if (override && fs.existsSync(override)) {
    return override;
  }
  try {
    const defaultExe = chromium.executablePath();
    if (defaultExe && fs.existsSync(defaultExe)) {
      return undefined;
    }
  } catch {
    // Fall back to cached/system browsers when default Playwright cache is missing.
  }

  const localPlaywrightDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'ms-playwright')
    : '';
  if (localPlaywrightDir && fs.existsSync(localPlaywrightDir)) {
    const dirs = fs.readdirSync(localPlaywrightDir).sort().reverse();
    if (headless) {
      for (const name of dirs) {
        if (!name.startsWith('chromium_headless_shell-')) continue;
        const candidate = path.join(
          localPlaywrightDir,
          name,
          'chrome-headless-shell-win64',
          'chrome-headless-shell.exe'
        );
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    for (const name of dirs) {
      if (!name.startsWith('chromium-')) continue;
      const candidate = path.join(localPlaywrightDir, name, 'chrome-win64', 'chrome.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  const systemCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return systemCandidates.find((p) => fs.existsSync(p));
}

const HEADLESS = process.env.ARCSSH_E2E_HEADED !== '1';
const EXECUTABLE_PATH = resolveChromiumExecutable(HEADLESS);

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 12_000,
  },
  outputDir: path.join(os.tmpdir(), 'arcssh-e2e-test-results'),
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    actionTimeout: 10_000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        headless: HEADLESS,
        launchOptions: EXECUTABLE_PATH ? { executablePath: EXECUTABLE_PATH } : undefined,
      },
    },
  ],
  webServer: process.env.ARCSSH_E2E_BASE_URL
    ? undefined
    : {
        command: `go run ./cmd/devserver --addr 127.0.0.1:${PORT} --data-dir "${DATA_DIR}" --demo-sshd`,
        cwd: REPO_ROOT,
        url: BASE_URL,
        timeout: 90_000,
        reuseExistingServer: false,
        env: {
          ...process.env,
          ARCSSH_KEYSTORE: 'file',
          ARCSSH_E2E_SCREENSHOT_DIR: SCREENSHOT_DIR,
        },
      },
});
