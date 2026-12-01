import { build } from 'vite';
import { expect, it } from 'vitest';
import { isAllowedOrigin, siteOf } from '../api/src/core/http/site';
import config, { appProxy, appPort } from './vite.config';

it('fixes the dev port and app identity while preserving Origin', () => {
  expect(appPort).toBe(5173);
  expect(appProxy).toMatchObject({
    target: 'http://localhost:4000',
    changeOrigin: false,
    headers: { 'x-aptura-app': 'expert' },
  });
  expect(Object.keys(appProxy.headers ?? {}).map((name) => name.toLowerCase())).not.toContain(
    'origin',
  );
  expect(appProxy.rewrite).toBeUndefined();
  expect(config.server).toMatchObject({
    port: 5173,
    strictPort: true,
    proxy: { '^/api(?:/|$)': appProxy },
  });
  const env = {
    NODE_ENV: 'development',
    EXPERT_APP_URL: 'http://localhost:5173',
    OPS_APP_URL: 'http://localhost:5174',
  } as const;
  const site = siteOf(appProxy.headers ?? {}, env);
  expect(site).toBe('expert');
  expect(isAllowedOrigin(env.EXPERT_APP_URL, site, env)).toBe(true);
  expect(isAllowedOrigin(env.OPS_APP_URL, site, env)).toBe(false);
  expect(isAllowedOrigin(undefined, site, env)).toBe(false);
});

it('builds production assets without server modules, credentials or public source maps', async () => {
  const result = await build({ build: { write: false } });
  if (!result || (!Array.isArray(result) && !('output' in result)))
    throw new Error('Expected build output');
  const assets = (Array.isArray(result) ? result : [result]).flatMap((bundle) => bundle.output);
  expect(assets.some((asset) => asset.fileName === 'index.html')).toBe(true);
  expect(assets.some((asset) => asset.fileName.endsWith('.css'))).toBe(true);
  expect(assets.filter((asset) => asset.type === 'chunk').length).toBeGreaterThan(1);
  for (const asset of assets) {
    expect(asset.fileName).not.toMatch(/\.map$/);
    if (asset.type === 'chunk') {
      expect(asset.code).not.toMatch(
        /sourceMappingURL|DATABASE_URL|AWS_SECRET_ACCESS_KEY|-----BEGIN [A-Z ]*PRIVATE KEY-----|node:crypto|aptura_session_/,
      );
      for (const id of Object.keys(asset.modules)) {
        expect(id.split('/node_modules/').at(-1)).not.toMatch(
          /(?:apps[/\\]api|packages[/\\](?:db|config|ports)|node:(?!modules)|fastify|drizzle-orm|@trpc[/\\]server[/\\](?:dist[/\\](?:node|adapters)|adapters)|@aws-sdk|@node-rs|browser-external)/,
        );
      }
    }
  }
});
