// The Approved stamp (docs/design.md 2.3.2a): who approved a PR, the words the stamp and its row say, and the one color the
// stamp draws with. Pure, so node tests cover the approver rule and the contrast (the component is client/ApprovedStamp.tsx).
import type { ApprovalFact } from "../shared/panel.ts";
import type { Translate } from "./i18n/index.ts";
import { contrast, mixColor, parse } from "./tint.ts";

export type Stamp = { by: string | null; via: "maintainer" | "supervisor" | null };

// The stamp of one PR, or null when the PR has none.
//  - `approval`: the server's fact, set only while the approval holds at the current head (stale and failed rows have none).
//  - `handled`: a Needs you row whose supervisor status is Handled. It stamps without a server fact, as "by supervisor",
//    until the snapshot brings the approver's login.
//  - `mine` (the list's `Pr.approved`: the signed-in user's approval at the head) with `me`: the signed-in login stands in
//    for an approver the fact does not name, so an optimistic Approve shows its author at once.
export function stampOf(p: { approval?: ApprovalFact | null; handled?: boolean; mine?: boolean; me?: string | null }): Stamp | null {
  const me = p.me ?? null;
  if (p.approval) {
    const own = p.approval.via === "maintainer" || (p.approval.via === null && p.mine === true);
    return { by: p.approval.by ?? (own ? me : null), via: p.approval.via };
  }
  if (p.handled) return { by: null, via: "supervisor" };
  if (p.mine && me) return { by: me, via: "maintainer" };
  return null;
}

// The small line under the stamp word, or null when nobody is known.
export function stampBy(s: Stamp, t: Translate): string | null {
  if (s.by) return t("review.stamp.by", { login: s.by });
  return s.via === "supervisor" ? t("review.stamp.bySupervisor") : null;
}

// The accessible label of the row or sheet: "Approved by <login>", "Approved by supervisor" or "Approved".
export function stampLabel(s: Stamp, t: Translate): string {
  if (s.by) return t("review.stamp.a11y", { login: s.by });
  return s.via === "supervisor" ? t("review.stamp.a11ySupervisor") : t("review.stamp.word");
}

type Tokens = { surface1: string; foreground: string; foregroundMuted: string; statusSuccess: string };
const MIXES = [0.2, 0.16, 0.12, 0.08, 0.05];
// The one color of the stamp: `statusSuccess` mixed into the surface it sits on, with no alpha. The share steps down until the
// foreground and the muted text both read at 4.5:1 over it, in a light and in a dark theme. A token that does not parse
// leaves the surface as given, so the stamp is invisible and nothing is unreadable. The same holds when no share keeps both
// at 4.5:1 (a theme whose muted text is already near the limit on `surface1`): the stamp then draws nothing.
export function stampColor(c: Tokens): string {
  const fg = parse(c.foreground), muted = parse(c.foregroundMuted);
  if (!fg || !muted || !parse(c.surface1) || !parse(c.statusSuccess)) return c.surface1;
  for (const k of MIXES) {
    const color = mixColor(c.surface1, c.statusSuccess, k);
    const bg = parse(color)!;
    if (contrast(fg, bg) >= 4.5 && contrast(muted, bg) >= 4.5) return color;
  }
  return c.surface1;
}

// Which act closes the review sheet when it is sent: only Accept on a design draft. Approve and the own-PR approve comment keep
// the sheet open, so the stamp lands on it; a Revise keeps it open for its message.
export const closesSheet = (kind: "approve" | "own" | "accept" | "revise"): boolean => kind === "accept";
