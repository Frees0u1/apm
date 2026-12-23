// Two repositories can both hold a decision with the same id, so a destructive confirmation is armed per repository and id.
export const confirmKey = (repo: string, id: string) => `${repo}:${id}`;
export const isArmed = (armed: string | null, repo: string, id: string) => armed === confirmKey(repo, id);
