import { BlockList, isIP, isIPv4 } from 'node:net';

/** Addresses the load balancer can have: it sits in the VPC, next to the API. */
const privateNetworks = new BlockList();
privateNetworks.addSubnet('10.0.0.0', 8);
privateNetworks.addSubnet('172.16.0.0', 12);
privateNetworks.addSubnet('192.168.0.0', 16);

/** `::ffff:10.0.0.1` is how a dual-stack socket reports `10.0.0.1`. */
function unmapIPv4(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  return mapped ?? address;
}

/**
 * Fastify `trustProxy` for: viewer -> CloudFront -> load balancer -> API.
 *
 * Each hop appends the address it was called from to `X-Forwarded-For`, so it
 * ends with `<viewer>, <CloudFront>`, and the socket's peer is the load
 * balancer. Trusting exactly those two proxies makes `request.ip` the viewer.
 * Whatever the viewer put in the header comes before that and is never used.
 *
 * This must be a function: Fastify ignores a hop count given as a number.
 */
export function trustCloudFrontAndLoadBalancer(address: string, hop: number): boolean {
  if (hop === 0) {
    const peer = unmapIPv4(address);
    return isIPv4(peer) && privateNetworks.check(peer);
  }
  return hop === 1;
}

/** A valid address to store, or null. */
export function storableIp(ip: string): string | null {
  const address = unmapIPv4(ip);
  return isIP(address) === 0 ? null : address;
}

/**
 * The network to rate-limit. One IPv6 customer usually has a whole /64 to pick
 * addresses from, so those count as one.
 */
export function rateLimitNetwork(ip: string): string {
  const address = unmapIPv4(ip);
  if (isIP(address) !== 6) return address;
  const [head = '', tail] = (address.split('%')[0] ?? '').toLowerCase().split('::');
  const start = head === '' ? [] : head.split(':');
  const end = tail === undefined || tail === '' ? [] : tail.split(':');
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  const groups = [...start, ...Array<string>(zeros).fill('0'), ...end];
  const network = groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16));
  return `${network.join(':')}::/64`;
}
