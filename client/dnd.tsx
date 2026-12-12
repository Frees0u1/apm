import { createElement, useEffect, useRef, type ComponentType, type ReactNode } from "react";
import { Platform } from "react-native";
import { useUi } from "./kit";
import { DRAG_SCALE, reduced } from "./motion-tokens";
import { lift } from "./tokens";

// Native HTML5 drag and drop on web only; on every platform the visible Move control on each card is the equal path.
export const canDrag = Platform.OS === "web";
const MIME = "text/x-apm-issue";

type Transfer = { setData(t: string, v: string): void; getData(t: string): string; types: ArrayLike<string>; effectAllowed: string; dropEffect: string };
type El = { style: Record<string, string>; contains(node: unknown): boolean };
type DragEvt = { preventDefault(): void; dataTransfer: Transfer | null; currentTarget: El };
const div = (props: Record<string, unknown>, children: ReactNode) => createElement("div", props as never, children);
// The same element for JSX: handlers that touch a ref are passed as props, which the refs rule accepts, unlike a call argument.
const Div = "div" as unknown as ComponentType<Record<string, unknown>>;

export function Draggable(props: { id: string; disabled?: boolean; onStart(): void; onEnd(): void; children: ReactNode }) {
  const { reduceMotion, c } = useUi();
  if (!canDrag) return <>{props.children}</>;
  const shadow = lift(c.surface0).boxShadow as string;
  return div(
    {
      draggable: !props.disabled, // off while typing in the card, so text can be selected
      style: { cursor: "grab", transition: reduceMotion ? undefined : "opacity 120ms ease-out" },
      onDragStart: (e: DragEvt) => {
        e.dataTransfer?.setData(MIME, props.id);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        const el = e.currentTarget;
        // The drag image is taken when this handler returns, so the lift is set now: scale 1.02 and the lift shadow
        // (the deeper surface step). Reduce motion drops the scale.
        if (!reduced("scale", reduceMotion)) el.style.transform = `scale(${DRAG_SCALE})`;
        el.style.boxShadow = shadow;
        // Deferred so the browser snapshots that image before the source goes back to scale 1 and dims, keeping its gap.
        setTimeout(() => {
          el.style.transform = "";
          el.style.boxShadow = "";
          el.style.opacity = "0.4";
          props.onStart();
        });
      },
      onDragEnd: (e: DragEvt) => {
        e.currentTarget.style.opacity = "";
        e.currentTarget.style.transform = "";
        e.currentTarget.style.boxShadow = "";
        props.onEnd();
      },
    },
    props.children,
  );
}

const ours = (e: DragEvt) => Array.from(e.dataTransfer?.types ?? []).includes(MIME);

// `accept` false (the source column) leaves dropEffect at none, so it is never highlighted or dropped on.
export function DropZone(props: { accept: boolean; onDrop(id: string): void; onHover(over: boolean): void; children: ReactNode }) {
  // Enter/leave also fire at every child boundary, and relatedTarget is null in some browsers, so count depth instead.
  const depth = useRef(0);
  useEffect(() => {
    if (!props.accept) depth.current = 0; // the drag ended
  }, [props.accept]);
  if (!canDrag) return <>{props.children}</>;
  return (
    <Div
      style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}
      onDragEnter={() => {
        depth.current++;
      }}
      onDragOver={(e: DragEvt) => {
        if (!props.accept || !ours(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        props.onHover(true);
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) props.onHover(false);
      }}
      onDrop={(e: DragEvt) => {
        depth.current = 0;
        props.onHover(false);
        const id = e.dataTransfer?.getData(MIME);
        if (!props.accept || !id) return;
        e.preventDefault();
        props.onDrop(id);
      }}
    >
      {props.children}
    </Div>
  );
}
