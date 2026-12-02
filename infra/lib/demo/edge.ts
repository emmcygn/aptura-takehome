/**
 * Runs on every request to both sites, before the cache. The key-value store maps
 * `reviewer-xxxxxxxx` to the SHA-256 of `name:password`. Passwords are random and at
 * least 128 bits, so a plain hash is enough, and deleting a key removes that access.
 */
export const EDGE_FUNCTION = String.raw`import cf from 'cloudfront';
import crypto from 'crypto';

const reviewers = cf.kvs();

async function allowed(header) {
  if (!header || header.value.length > 300) return false;
  const match = /^Basic ([A-Za-z0-9+\/]+={0,2})$/.exec(header.value);
  if (!match) return false;
  const entry = Buffer.from(match[1], 'base64').toString('utf8');
  const name = entry.split(':')[0];
  if (!/^reviewer-[a-z0-9]{8}$/.test(name)) return false;
  try {
    const expected = await reviewers.get(name);
    return crypto.createHash('sha256').update(entry).digest('hex') === expected;
  } catch (error) {
    return false;
  }
}

async function handler(event) {
  const request = event.request;
  if (!(await allowed(request.headers.authorization))) {
    return {
      statusCode: 401,
      statusDescription: 'Unauthorized',
      headers: {
        'www-authenticate': { value: 'Basic realm="Aptura demo"' },
        'cache-control': { value: 'no-store' },
      },
    };
  }
  delete request.headers.authorization;
  const uri = request.uri;
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    !uri.startsWith('/assets/') &&
    !uri.startsWith('/api/') &&
    uri !== '/favicon.ico' &&
    uri !== '/robots.txt'
  ) {
    request.uri = '/index.html';
  }
  return request;
}`;

const ROUTING_FUNCTION = String.raw`async function handler(event) {
  const request = event.request;
  delete request.headers.authorization;
  const uri = request.uri;
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    !uri.startsWith('/assets/') &&
    !uri.startsWith('/api/') &&
    uri !== '/favicon.ico' &&
    uri !== '/robots.txt'
  ) {
    request.uri = '/index.html';
  }
  return request;
}`;

/** Keeps the optional browser login separate from routing shared by both modes. */
export const edgeFunctionCode = (siteLogin: boolean): string =>
  siteLogin ? EDGE_FUNCTION : ROUTING_FUNCTION;
