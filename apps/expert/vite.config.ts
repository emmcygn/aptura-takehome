import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type ProxyOptions } from 'vite';

import { releaseCheck } from './release-check.ts';

export const appPort = 5173;
export const appProxy: ProxyOptions = {
  target: 'http://localhost:4000',
  changeOrigin: false,
  // Keep the browser Origin. The API compares it to this app's configured origin.
  headers: { 'x-aptura-app': 'expert' },
};

export default defineConfig({
  envDir: false,
  envPrefix: [],
  plugins: [react(), tailwindcss(), releaseCheck()],
  resolve: { dedupe: ['react', 'react-dom'] },
  build: { sourcemap: false },
  server: {
    port: appPort,
    strictPort: true,
    proxy: { '^/api(?:/|$)': appProxy },
  },
  preview: {
    port: appPort,
    strictPort: true,
    proxy: { '^/api(?:/|$)': appProxy },
  },
});
