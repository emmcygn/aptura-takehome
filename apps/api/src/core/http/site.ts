import type { Env } from '@aptura/config';
import type { UserRole } from '@aptura/db';

/**
 * Which of the two apps a request came through. A site has the same name as
 * the only role that may use it.
 */
export type Site = UserRole;

/** Set by CloudFront on the request to the load balancer; viewers cannot change it. */
export const EDGE_HEADER = 'x-aptura-edge';
/** Set by each app's development proxy. Ignored in production. */
export const DEV_APP_HEADER = 'x-aptura-app';
/**
 * The account an app's page was using when it started a request. It never gives
 * access or chooses an account. It can only get a request refused, if the
 * cookie now belongs to someone else.
 */
export const ACCOUNT_HEADER = 'x-aptura-account';

type Headers = Record<string, string | string[] | undefined>;
type SiteEnv = Pick<Env, 'NODE_ENV' | 'EXPERT_APP_URL' | 'OPS_APP_URL'>;

/**
 * The site, or null when it is not known (nothing that needs a site then works).
 *
 * Production only believes the edge header: the ops site's IP allow-list lives
 * at its edge, so a request that claims to be ops any other way has not passed
 * it. Outside production there is no edge, so only the app header counts.
 */
export function siteOf(headers: Headers, env: SiteEnv): Site | null {
  const value = headers[env.NODE_ENV === 'production' ? EDGE_HEADER : DEV_APP_HEADER];
  return value === 'expert' || value === 'ops' ? value : null;
}

/**
 * In production each site has its own domain, so both can use the same name.
 * On localhost browsers share cookies between ports, so a shared name would
 * sign you out of one app when you sign in to the other.
 */
export function sessionCookieName(site: Site, env: SiteEnv): string {
  return env.NODE_ENV === 'production' ? 'aptura_session' : `aptura_session_${site}`;
}

/**
 * True if a page at `origin` may change state through `site`. Each site only
 * accepts its own app: the two domains can share a parent domain, and then
 * SameSite cookies do not protect one from the other.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  site: Site | null,
  env: SiteEnv,
): boolean {
  if (origin === undefined) return false;
  const origins: Record<Site, string> = {
    expert: new URL(env.EXPERT_APP_URL).origin,
    ops: new URL(env.OPS_APP_URL).origin,
  };
  return site === null ? Object.values(origins).includes(origin) : origins[site] === origin;
}
