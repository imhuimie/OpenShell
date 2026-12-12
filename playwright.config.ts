import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4173';

export default defineConfig({
  testDir: './tests/ui',
  use: { baseURL },
  webServer: { command: 'npm exec -- vite preview --host 127.0.0.1 --port 4173 --strictPort', url: baseURL },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1270, height: 790 } } },
    { name: 'minimum', use: { viewport: { width: 780, height: 500 } } },
    { name: 'narrow', use: { viewport: { width: 600, height: 500 } } },
  ],
});
