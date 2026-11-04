import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { readFileSync } from 'fs';

const pkg = JSON.parse(
  readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'),
) as { version: string };

export default defineConfig(({ mode }) => {
  // The backend reads PORT from the root .env, so the dev proxy has to follow it.
  const { PORT = '3001' } = loadEnv(mode, path.resolve(__dirname, '..'), '');

  return {
    plugins: [react()],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: `http://127.0.0.1:${PORT}`,
          changeOrigin: true,
        },
      },
      // WSL on a Windows-mounted drive doesn't deliver inotify events, so
      // native file watching silently misses edits. Poll instead.
      watch: {
        usePolling: true,
        interval: 300,
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: './src/test-setup.ts',
      css: true,
    },
  };
});
