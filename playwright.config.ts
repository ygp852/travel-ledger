import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const localChrome = '/home/t3svc/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  retries: 0,
  workers: 1,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3100',
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    launchOptions: fs.existsSync(localChrome)
      ? { executablePath: localChrome, args: ['--no-sandbox', '--disable-gpu'] }
      : undefined,
  },
});
