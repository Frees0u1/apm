// The kit's trusted domains for a page fetch and the form of one entry (spec: workflow/spec/permissions.md, web fetch).
// The config schema and the broker read it; shared/ cannot import workflow/.

// Official documentation and package-registry sites. No host where anyone can publish pages under the host name.
export const DEFAULT_TRUSTED_DOMAINS = [
  "developer.mozilla.org",
  "nodejs.org",
  "docs.github.com",
  "www.npmjs.com",
  "registry.npmjs.org",
  "pypi.org",
  "docs.python.org",
  "www.typescriptlang.org",
  "react.dev",
  "reactnative.dev",
  "code.claude.com",
];

// One host name in lowercase with no scheme, port, path or wildcard. The last label starts with a letter: no IPv4 address.
export const DOMAIN_PATTERN = "^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]([a-z0-9-]*[a-z0-9])?$";
