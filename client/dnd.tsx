import { createElement, type ReactNode } from "react";
import { Platform } from "react-native";

// Native HTML5 drag and drop on web only; on every platform the visible Move control on each card is the equal path.
export const canDrag = Platform.OS === "web";
const MIME = "text/x-apm-issue";

type Transfer = { setData(t: string, v: string): void; getData(t: string): string; types: ArrayLike<string>; effectAllowed: string; dropEffect: string };
type El = { style: Record<string, string>; contains(node: unknown): boolean };
type DragEvt = { preventDefault(): void; dataTransfer: Transfer | null; currentTarget: El; relatedTarget: unknown };
const div = (props: Record<string, unknown>, children: ReactNode) => createElement("div", props as never, children);

export function Draggable(props: { id: number; reduceMotion: boolean; onStart(): void; onEnd(): void; children: ReactNode }) {
  if (!canDrag) return <>{props.children}</>;
  return div(
    {
      draggable: true,
      style: { cursor: "grab", transition: props.reduceMotion ? undefined : "opacity 120ms ease-out" },
      onDragStart: (e: DragEvt) => {
        e.dataTransfer?.setData(MIME, String(props.id));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        const el = e.currentTarget;
        // Deferred so the browser snapshots the drag image before the source dims and the board re-renders.
        setTimeout(() => {
          el.style.opacity = "0.4";
          props.onStart();
        });
      },
      onDragEnd: (e: DragEvt) => {
        e.currentTarget.style.opacity = "";
        props.onEnd();
      },
    },
    props.children,
  );
}

const ours = (e: DragEvt) => Array.from(e.dataTransfer?.types ?? []).includes(MIME);

// `accept` false (the source column) leaves dropEffect at none, so it is never highlighted or dropped on.
export function DropZone(props: { accept: boolean; onDrop(id: number): void; onHover(over: boolean): void; children: ReactNode }) {
  if (!canDrag) return <>{props.children}</>;
  return div(
    {
      style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0 },
      onDragOver: (e: DragEvt) => {
        if (!props.accept || !ours(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        props.onHover(true);
      },
      // Moving onto a child card also fires dragleave; only leaving the zone itself counts.
      onDragLeave: (e: DragEvt) => {
        if (!e.currentTarget.contains(e.relatedTarget)) props.onHover(false);
      },
      onDrop: (e: DragEvt) => {
        props.onHover(false);
        const id = Number(e.dataTransfer?.getData(MIME));
        if (!props.accept || !id) return;
        e.preventDefault();
        props.onDrop(id);
      },
    },
    props.children,
  );
}
