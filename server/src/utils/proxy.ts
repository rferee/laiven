import { BlockList, isIP } from 'net';

type TrustFunction = (address: string, hop: number) => boolean;
export type TrustProxySetting = false | string | TrustFunction;

const privateNetworks = new BlockList();
privateNetworks.addSubnet('127.0.0.0', 8, 'ipv4');
privateNetworks.addSubnet('10.0.0.0', 8, 'ipv4');
privateNetworks.addSubnet('172.16.0.0', 12, 'ipv4');
privateNetworks.addSubnet('192.168.0.0', 16, 'ipv4');
privateNetworks.addSubnet('169.254.0.0', 16, 'ipv4');
privateNetworks.addAddress('::1', 'ipv6');
privateNetworks.addSubnet('fc00::', 7, 'ipv6');
privateNetworks.addSubnet('fe80::', 10, 'ipv6');

function isPrivateAddress(address: string | undefined): boolean {
  const family = address ? isIP(address) : 0;
  if (!address || family === 0) return false;
  return privateNetworks.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Used when TRUST_PROXY is not set. Only a directly connected peer on a private
 * network counts as a proxy, and only for that one hop. So X-Forwarded-Proto from
 * the bundled nginx keeps working (secure cookies depend on it), while `request.ip`
 * is at most the address that peer itself appended. A client-supplied
 * X-Forwarded-For entry sits further left and is never read.
 */
export const trustPrivatePeerOnly: TrustFunction = (address, hop) => hop === 0 && isPrivateAddress(address);

/**
 * A hop count, for TRUST_PROXY=<n>. Fastify 5.12 treats a plain number as trusting
 * nothing, since a count alone can't tell a proxy from a client that connected
 * directly. So every counted hop also has to be on a private network: a public client
 * reaching a proxy directly is the client, whatever X-Forwarded-For it sends.
 */
const trustPrivateHops = (count: number): TrustFunction =>
  (address, hop) => hop < count && isPrivateAddress(address);

const PROXY_ADDR_NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isValidProxyEntry(entry: string): boolean {
  if (PROXY_ADDR_NAMES.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^\d+$/.test(prefix) && Number(prefix) <= (family === 6 ? 128 : 32);
}

/**
 * Turns TRUST_PROXY into Fastify's `trustProxy` option:
 * - unset: trustPrivatePeerOnly
 * - `false` or `0`: trust nothing
 * - a positive integer: that many proxy hops in front of the server, all on private networks
 * - a comma-separated list of IPs, CIDRs or loopback/linklocal/uniquelocal
 * `true` is refused because it makes the leftmost X-Forwarded-For entry, which the
 * client controls, the request IP.
 */
export function parseTrustProxy(value: string | undefined): TrustProxySetting {
  if (value === undefined) return trustPrivatePeerOnly;
  const setting = value.trim();
  if (setting === 'false' || setting === '0') return false;
  if (setting === 'true') {
    throw new Error('"true" would trust client-supplied X-Forwarded-For; use a hop count or a list of proxy CIDRs');
  }
  if (/^\d+$/.test(setting)) return trustPrivateHops(Number(setting));
  const entries = setting.split(',').map((entry) => entry.trim());
  const invalid = entries.find((entry) => !isValidProxyEntry(entry));
  if (invalid !== undefined) {
    throw new Error(`"${invalid}" is not a hop count, IP, CIDR, loopback, linklocal or uniquelocal`);
  }
  return entries.join(',');
}
