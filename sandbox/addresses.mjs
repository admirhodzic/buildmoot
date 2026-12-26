// Which addresses a model may have. Owners enter these, so without this check one could lead into the
// network that Buildmoot itself runs in. The backend uses it to try a model, and the sandbox's proxy
// for every connection, because a name can lead somewhere else later.
import dns from "node:dns";
import net from "node:net";

/** The address is not one that everybody on the internet can reach. */
export class NotPublic extends Error {}

// https://www.iana.org/assignments/iana-ipv4-special-registry and the same for IPv6
const special = new net.BlockList();
for (const range of `0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12
  192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24
  203.0.113.0/24 224.0.0.0/4 240.0.0.0/4 2001::/23 2001:db8::/32 2002::/16 3fff::/20`.split(
  /\s+/,
))
  addRange(special, range);
/** Everything else in IPv6 is private, special or not in use, also IPv4 addresses that are written that way. */
const inUse = new net.BlockList();
addRange(inUse, "2000::/3");

function addRange(list, range) {
  const [address, bits] = range.split("/");
  const type = net.isIPv6(address) ? "ipv6" : "ipv4";
  if (!net.isIP(address)) throw new Error(`${range} is not a network`);
  if (bits === undefined) list.addAddress(address, type);
  else list.addSubnet(address, Number(bits), type);
}

/** `blocked` are networks that the operator refuses too, such as Buildmoot's own public addresses. */
export function isPublic(address, blocked = []) {
  const version = net.isIP(address);
  if (!version) return false;
  const type = version === 6 ? "ipv6" : "ipv4";
  if (special.check(address, type)) return false;
  if (version === 6 && !inUse.check(address, type)) return false;
  const more = new net.BlockList();
  for (const range of blocked) addRange(more, range);
  return !more.check(address, type);
}

/**
 * Options for a request to `url` that let it connect to public addresses only. Throws NotPublic if the
 * address says already that it is not public. `privateHosts` are exceptions that the operator made,
 * each with its port, such as "models.example.internal:8000".
 */
export function guard(url, { privateHosts = [], blocked = [] } = {}) {
  const { protocol, host, hostname } = new URL(url);
  if (privateHosts.includes(host)) return {};
  if (protocol !== "https:") throw new NotPublic("The address needs https");
  const address = hostname.replace(/^\[|\]$/g, "");
  // Nothing is looked up for a number, so it is checked here.
  if (net.isIP(address) && !isPublic(address, blocked))
    throw new NotPublic(`${address} is not public`);
  return {
    lookup(name, options, done) {
      dns.lookup(name, { ...options, all: true }, (error, found) => {
        if (error) return done(error);
        const open = found.filter((a) => isPublic(a.address, blocked));
        if (!open.length)
          return done(new NotPublic(`${name} leads to a private network`));
        // Only what was checked is used, so a second answer cannot be a different one.
        if (options.all) done(null, open);
        else done(null, open[0].address, open[0].family);
      });
    },
  };
}
