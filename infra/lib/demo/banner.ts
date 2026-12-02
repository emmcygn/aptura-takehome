import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEMO_BANNER_TEXT = 'Demo: use made-up data only';

export interface OtherSite {
  url: string;
  label: 'expert' | 'ops';
}

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

const banner = (otherSite?: OtherSite) => {
  let link = '';
  if (otherSite) {
    const url = new URL(otherSite.url);
    if (url.protocol !== 'https:') throw new Error('The other site URL must use https://');
    const prompt = otherSite.label === 'ops' ? 'Aptura ops team?' : 'Expert?';
    link = ` · ${prompt} <a href="${escapeHtml(url.href)}" style="color:#fff;text-decoration:underline">Sign in on the ${otherSite.label} site</a>`;
  }
  return `<div role="status" data-aptura-demo-banner style="position:sticky;top:0;z-index:2147483647;background:#7a2e00;color:#fff;font:600 14px/1.4 system-ui,sans-serif;padding:6px 12px;text-align:center">${DEMO_BANNER_TEXT}${link}</div>`;
};

/**
 * Adds the demo warning to a built app's page, for the AWS demo's copy only. It
 * sits outside the app's root, so it shows on every page, including sign-in.
 */
export function addDemoBanner(html: string, otherSite?: OtherSite): string {
  if (html.includes('data-aptura-demo-banner')) throw new Error('The page already has the banner');
  const head = html.match(/<head[^>]*>/i);
  const body = html.match(/<body[^>]*>/i);
  if (head?.index === undefined || body?.index === undefined || body.index < head.index) {
    throw new Error('The page has no head and body to add the banner to');
  }
  const withMeta = html.replace(head[0], `${head[0]}<meta name="robots" content="noindex">`);
  return withMeta.replace(/<body[^>]*>/i, (tag) => `${tag}${banner(otherSite)}`);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [path, otherUrl, otherLabel, ...extra] = process.argv.slice(2);
  if (
    path === undefined ||
    extra.length > 0 ||
    (otherUrl === undefined) !== (otherLabel === undefined)
  ) {
    throw new Error('Usage: banner.ts <index.html> [other-site-url other-site-label]');
  }
  if (otherLabel !== undefined && otherLabel !== 'expert' && otherLabel !== 'ops') {
    throw new Error('The other site label must be expert or ops');
  }
  const otherSite: OtherSite | undefined =
    otherUrl && otherLabel ? { url: otherUrl, label: otherLabel } : undefined;
  writeFileSync(path, addDemoBanner(readFileSync(path, 'utf8'), otherSite));
}
