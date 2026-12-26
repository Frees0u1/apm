// The shapes of a credential in text: a token prefix followed by a body of realistic length, so text that only names a
// prefix ("the guard refuses ghp_") is no match. One list for the publication guard (server/github-privacy.mjs) and for the
// kept-data store (client/kept-data.ts). Pure and bundle-safe: shared/ loads in the client.
const CASE_FREE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~-]{20,})\b/i;
// Case-sensitive formats: private-key headers, AWS, Slack, Google, npm and GitLab tokens.
const CASE_SENSITIVE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\bA[KS]IA[0-9A-Z]{16}\b|\bxox[abeprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}|\bnpm_[A-Za-z0-9]{36}\b|\bglpat-[A-Za-z0-9_-]{20,}/;

export const hasCredential = (text) => CASE_FREE.test(text) || CASE_SENSITIVE.test(text);
