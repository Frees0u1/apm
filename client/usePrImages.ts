import { useRpc } from "@getpaseo/plugin/client";
import { useQueries } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { prImage, type PrImageOutput, type PrSummary } from "../shared/contracts";
import type { MessageKey } from "./i18n";
import { shouldLoad, shownImage } from "./image-viewer";

export type PrImage = PrSummary["images"][number];
type ImageFailureReason = Extract<PrImageOutput, { ok: false }>["reason"];
type ImageLoad = { kind: "idle" } | { kind: "loading" } | { kind: "ready"; uri: string } | { kind: "error"; reason: ImageFailureReason };
export type Gallery = {
  images: readonly PrImage[];
  /** The index of the image open in the viewer, or null. */
  open: number | null;
  setOpen(index: number | null): void;
  load(index: number): ImageLoad;
  /** A thumbnail reports that it is on screen: its bytes load. */
  see(index: number): void;
  retry(index: number): void;
};

// A refusal of the server (`ok: false`) travels as an error, so the query keeps no cached failure: a reopened sheet asks again.
class ImageFailure extends Error {
  constructor(readonly reason: ImageFailureReason) { super(reason); }
}

export const FAILURE_TEXT: Record<ImageFailureReason, MessageKey> = {
  missing: "review.images.error.missing",
  access: "review.images.error.access",
  "too-large": "review.images.error.tooLarge",
  "not-image": "review.images.error.notImage",
  failed: "review.images.error.failed",
};

// The images of a PR body for the review sheet. The hook lives in ReviewSheet, not in the sheet's content: host Modal content
// on native has no query context. Only an `asset` image that was seen, or that is open in the viewer, is read.
export function usePrImages(repo: string, number: number, headSha: string, images: readonly PrImage[]): Gallery {
  const image = useRpc(prImage);
  const [seen, setSeen] = useState<ReadonlySet<number>>(new Set());
  const [wanted, setOpen] = useState<number | null>(null);
  // The viewer shows only an `asset` image that is still in the list. A push or an edit of the body can change the list: the viewer is then closed, so the sheet below answers to close and back again.
  const open = shownImage(wanted, images);
  // The wanted index is dropped at once, so the viewer does not reopen if the image comes back later (state adjusted during render).
  if (wanted !== null && open === null) setOpen(null);
  const results = useQueries({
    queries: images.map((img) => ({
      queryKey: ["apm", "prImage", repo, number, headSha, img.index],
      queryFn: async () => {
        const out = await image({ repo, number, index: img.index });
        if (!out.ok) throw new ImageFailure(out.reason);
        return `data:${out.mimeType};base64,${out.data}`;
      },
      enabled: img.kind === "asset" && shouldLoad(img.index, seen, open),
      staleTime: Infinity,
      retry: false,
    })),
  });
  const see = useCallback((index: number) => setSeen((s) => (s.has(index) ? s : new Set(s).add(index))), []);
  const at = (index: number) => images.findIndex((img) => img.index === index);
  const load = (index: number): ImageLoad => {
    const q = results[at(index)];
    if (!q) return { kind: "idle" };
    if (q.isFetching) return { kind: "loading" };
    if (q.data) return { kind: "ready", uri: q.data };
    if (q.isError) return { kind: "error", reason: q.error instanceof ImageFailure ? q.error.reason : "failed" };
    return { kind: "idle" };
  };
  return { images, open, setOpen, load, see, retry: (index) => void results[at(index)]?.refetch() };
}
