import { createElement, type ReactNode } from "react";
import { Platform } from "react-native";

// Native HTML5 drag and drop on web only; on native, the always-visible "Move to…" button on each card is the equivalent path.
export const canDrag = Platform.OS === "web";
const MIME = "text/x-apm-issue";

type Transfer = { setData(t: string, v: string): void; getData(t: string): string; types: ArrayLike<string>; effectAllowed: string; dropEffect: string };
type DragEvt = { preventDefault(): void; dataTransfer: Transfer | null };
const div = (props: Record<string, unknown>, children: ReactNode) => createElement("div", props as never, children);

export function Draggable({ id, children }: { id: number; children: ReactNode }) {
  if (!canDrag) return <>{children}</>;
  return div(
    {
      draggable: true,
      style: { cursor: "grab" },
      onDragStart: (e: DragEvt) => {
        e.dataTransfer?.setData(MIME, String(id));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      },
    },
    children,
  );
}

const ours = (e: DragEvt) => Array.from(e.dataTransfer?.types ?? []).includes(MIME);

export function DropZone(props: { onDrop: (id: number) => void; onHover: (over: boolean) => void; children: ReactNode }) {
  if (!canDrag) return <>{props.children}</>;
  return div(
    {
      style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0 },
      onDragOver: (e: DragEvt) => {
        if (!ours(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        props.onHover(true);
      },
      onDragLeave: () => props.onHover(false),
      onDrop: (e: DragEvt) => {
        props.onHover(false);
        const id = Number(e.dataTransfer?.getData(MIME));
        if (!id) return;
        e.preventDefault();
        props.onDrop(id);
      },
    },
    props.children,
  );
}
