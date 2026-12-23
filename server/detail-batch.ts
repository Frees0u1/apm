import { gh } from "./gh.ts";
import { ignore } from "../shared/ignore.mjs";

export type Comment = { body: string; author: { login: string } | null; createdAt: string; url: string };
export type Detail = { body: string; comments: Comment[]; commits: { oid: string; committedDate: string }[] };

const CHUNK = 100;
const NODE = "body comments(last: 100) { nodes { body author { login } createdAt url } }";

// One GraphQL read for the issues and pull requests of one repository (issueOrPullRequest aliases, as the title batch in
// index.server.ts). Throws when the request fails; a number GitHub does not return is absent from the map.
export async function readDetails(repo: string, numbers: number[]): Promise<Map<number, Detail>> {
  const [owner, name] = repo.split("/");
  const out = new Map<number, Detail>();
  for (let at = 0; at < numbers.length; at += CHUNK) {
    const part = numbers.slice(at, at + CHUNK);
    const fields = part.map((n) => `i${n}: issueOrPullRequest(number: ${Math.trunc(n)}) { ... on Issue { ${NODE} } ... on PullRequest { ${NODE} commits(last: 1) { nodes { commit { oid committedDate } } } } }`).join(" ");
    type Node = { body?: string; comments?: { nodes?: (Comment | null)[] }; commits?: { nodes?: ({ commit?: { oid: string; committedDate: string } } | null)[] } } | null;
    const res = JSON.parse(await gh(["api", "graphql", "-f", `query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
      "-f", `owner=${owner}`, "-f", `name=${name}`])) as { data?: { repository?: Record<string, Node> | null } };
    const repository = res.data?.repository;
    if (!repository) throw new Error("no repository in the batched read");
    for (const n of part) {
      const node = repository[`i${n}`];
      if (!node || typeof node.body !== "string" || !node.comments?.nodes) continue;
      out.set(n, {
        body: node.body,
        comments: node.comments.nodes.flatMap((c) => (c ? [c] : [])),
        commits: (node.commits?.nodes ?? []).flatMap((c) => (c?.commit ? [c.commit] : [])),
      });
    }
  }
  return out;
}

// Lazy, one per list call. `want` registers the numbers a call may read (before the first `get`); the first `get` sends one
// request for all of them. null: the batch failed or has no node for that number, so the caller runs its own per-item read.
export function detailLoader(repo: string, read: typeof readDetails = readDetails) {
  const wanted = new Set<number>();
  let loaded: Promise<Map<number, Detail>> | null = null;
  return {
    want(n: number) { if (!loaded) wanted.add(n); },
    async get(n: number): Promise<Detail | null> {
      if (!loaded) {
        wanted.add(n);
        // One tick later, so every card of a synchronous list pass has registered its numbers before the request goes out.
        loaded = Promise.resolve().then(() => read(repo, [...wanted]));
      }
      return (await loaded.catch((e) => { ignore("batched detail read failed; the caller reads this item alone", e); return null; }))?.get(n) ?? null;
    },
  };
}
