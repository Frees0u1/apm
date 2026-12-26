// The host of a page fetch the broker may trust (spec: workflow/spec/permissions.md, web fetch). Pure.
// A URL has a clean host only when it parses, uses `https:`, carries no user name or password, and names no port other
// than 443. An IP address is never a host name here.
import { DOMAIN_PATTERN } from "../../shared/trusted-domains.mjs";

const DOMAIN = new RegExp(DOMAIN_PATTERN);

// The lowercase host of a clean https URL, else null.
export function cleanHost(url) {
  if (typeof url !== "string") return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return DOMAIN.test(host) ? host : null;
}

// Whether `host` is `domain` or a subdomain of it (a dot boundary: `evil-nodejs.org` is neither).
export const hostIn = (host, domain) => host === domain || host.endsWith(`.${domain}`);

// The grant pattern for a fetch of `url`: `fetch <host>`, or null for a URL that has no clean host.
export function fetchPattern(url) {
  const host = cleanHost(url);
  return host ? `fetch ${host}` : null;
}

// The domain of a `fetch <domain>` grant pattern, else null.
export function grantDomain(pattern) {
  const m = /^fetch (\S+)$/.exec(pattern);
  return m && DOMAIN.test(m[1]) ? m[1] : null;
}
