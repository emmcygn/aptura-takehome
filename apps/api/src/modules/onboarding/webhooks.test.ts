import { createHmac } from 'node:crypto';
import {
  FakeESign,
  FakeIdentity,
  MemoryBlobStore,
  StripeIdentity,
  type Ports,
} from '@aptura/ports';
import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { AppDeps } from '../../deps.js';
import { registerProviderWebhookRoutes } from './webhooks.js';

// Made-up keys; Stripe's HTTP is never called here.
const SECRET = 'whsec_route_test';

function app(ports: Pick<Ports, 'esign' | 'identity'>) {
  const server = fastify();
  const log = { info: vi.fn() };
  registerProviderWebhookRoutes(server, {
    ports: ports as Ports,
    log: log as unknown as AppDeps['log'],
  });
  return { server, log };
}

const fakes = () => ({
  esign: new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob: new MemoryBlobStore(),
  }),
  identity: new FakeIdentity({ env: { NODE_ENV: 'test' }, expertAppUrl: 'http://localhost:5173' }),
});

describe('provider webhook routes', () => {
  it('answer 404 while the fakes are selected', async () => {
    const { server } = app(fakes());
    for (const url of ['/api/webhooks/docusign', '/api/webhooks/stripe-identity']) {
      const response = await server.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(response.statusCode).toBe(404);
    }
  });

  it('pass the exact raw bytes to the adapter and map refusals to 401', async () => {
    const identity = new StripeIdentity({
      settings: { secretKey: 'sk_test_x', webhookSecret: SECRET },
      blob: new MemoryBlobStore(),
      expertAppUrl: 'http://localhost:5173',
      legacy: fakes().identity,
      fetch: () => Promise.reject(new Error('no provider calls in tests')),
    });
    const { server, log } = app({ ...fakes(), identity });
    // Whitespace that a JSON re-encode would drop: the signature must still match.
    const raw =
      '{ "id": "evt_9", "object": "event", "type": "customer.created", "livemode": false }';
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
    const ok = await server.inject({
      method: 'POST',
      url: '/api/webhooks/stripe-identity',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` },
      payload: raw,
    });
    expect(ok.statusCode).toBe(200);
    const bad = await server.inject({
      method: 'POST',
      url: '/api/webhooks/stripe-identity',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=00` },
      payload: raw,
    });
    expect(bad.statusCode).toBe(401);
    // Logs carry the outcome only, never the body or signature.
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(v1);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('evt_9');
  });
});
