// Images with a New request (docs/design.md 6.3): web and Electron only, through the browser's own file
// picker, paste and drop. The plugin SDK has no image picker or clipboard images on iOS/Android, so nothing shows there.
// The images go only to the drafting agent; nothing is uploaded to GitHub.
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Animated, Platform, View } from "react-native";
import { IMAGE_TYPES, imageProblem, imageTypeOf, MAX_IMAGES, type RequestImage } from "../shared/contracts";
import { useT } from "./i18n";
import { useUi, Press } from "./kit";
import { useLatest } from "./useLatest";
import { createKeyedTimers } from "./timers";
import { exitMs, useEnter } from "./motion";
import { radius, space } from "./tokens";

export const canAttach = Platform.OS === "web";
type T = ReturnType<typeof useT>;

type WebFile = { name: string; type: string; size: number };
type FileListLike = ArrayLike<WebFile>;
type Transfer = { files: FileListLike; types: ArrayLike<string>; dropEffect: string };
type DragEvt = { preventDefault(): void; dataTransfer: Transfer | null };
type PasteEvt = { preventDefault(): void; clipboardData: { files: FileListLike; types: ArrayLike<string> } | null };
// The element for JSX: handlers that touch a ref are passed as props, which the refs rule accepts, unlike a call argument.
const Div = "div" as unknown as ComponentType<Record<string, unknown>>;

function readFile(t: T, file: WebFile): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new (globalThis as unknown as { FileReader: new () => { result: unknown; onload: (() => void) | null; onerror: (() => void) | null; readAsDataURL(f: unknown): void } }).FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(file.name ? t("requests.images.readFailed", { name: file.name }) : t("requests.images.readFailedNoName")));
    reader.readAsDataURL(file);
  });
}

// Reads the files that fit after the `held` images; returns them and the first reason a file was left out.
export async function readImages(t: T, files: FileListLike, held: readonly RequestImage[]): Promise<{ images: RequestImage[]; problem: string | null }> {
  const images: RequestImage[] = [];
  let problem: string | null = null;
  for (const file of Array.from(files)) {
    const why = imageProblem(file, held.length + images.length);
    if (why) {
      problem ??= why;
      continue;
    }
    try {
      const data = await readFile(t, file);
      // The bytes decide the type: a file's type comes from its name, which can be wrong.
      const mimeType = imageTypeOf(data);
      if (!mimeType) problem ??= file.name ? t("requests.images.notImage", { name: file.name }) : t("requests.images.notImageNoName");
      else if ([...held, ...images].some((i) => i.data === data)) problem ??= file.name ? t("requests.images.alreadyAdded", { name: file.name }) : t("requests.images.alreadyAddedNoName");
      else images.push({ mimeType, data });
    } catch (e) {
      problem ??= (e as Error).message;
    }
  }
  return { images, problem };
}

// Files pasted into the field or dropped anywhere on the composer. A paste that also holds rich text (copied from a page
// or a document) pastes the text only, so the field behaves as usual.
export function ImageTarget(p: { onFiles(files: FileListLike): void; children: ReactNode }) {
  const { c, reduceMotion } = useUi();
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  if (!canAttach) return <>{p.children}</>;
  const hasFiles = (e: DragEvt) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  return (
    <Div
      style={{
        display: "flex", flexDirection: "column", borderRadius: radius.panel, outline: `2px dashed ${over ? c.accent : "transparent"}`, outlineOffset: 2,
        // The highlight fades with the web's own transition (none under reduce motion).
        transition: reduceMotion ? "none" : "outline-color 150ms ease-out",
      }}
      onPaste={(e: PasteEvt) => {
        const data = e.clipboardData;
        // Copied from a page or a document (rich text): paste the text. A file copied in Finder or Explorer also
        // carries its name as plain text; then the file is meant.
        if (!data?.files.length || Array.from(data.types).includes("text/html")) return;
        e.preventDefault();
        // Copied now: the event's DataTransfer is locked once this handler returns.
        p.onFiles(Array.from(data.files));
      }}
      // Enter/leave fire at every child boundary, so count depth.
      onDragEnter={(e: DragEvt) => { if (hasFiles(e)) { depth.current++; setOver(true); } }}
      onDragOver={(e: DragEvt) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e: DragEvt) => {
        if (!hasFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(e: DragEvt) => {
        depth.current = 0;
        setOver(false);
        if (!e.dataTransfer?.files.length) return;
        e.preventDefault();
        p.onFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {p.children}
    </Div>
  );
}

// Opens the browser's file picker for images.
export function pickImages(onFiles: (files: FileListLike) => void) {
  const doc = (globalThis as unknown as { document?: { createElement(t: string): { type: string; accept: string; multiple: boolean; files: FileListLike | null; onchange: (() => void) | null; click(): void } } }).document;
  if (!doc) return;
  const input = doc.createElement("input");
  input.type = "file";
  input.accept = IMAGE_TYPES.join(",");
  input.multiple = true;
  input.onchange = () => { if (input.files?.length) onFiles(input.files); };
  input.click();
}

// Thumbnails of the images with the request, each with a remove button.
export function Thumbnails(p: { images: readonly RequestImage[]; onRemove(index: number): void }) {
  const t = useT();
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const latest = useLatest(p);
  const timers = useRef(createKeyedTimers());
  // A fade still running at unmount ends at once: the removal the user asked for is never lost with the sheet content.
  useEffect(() => { const pending = timers.current; return () => pending.flushAll(); }, []);
  if (!canAttach || !p.images.length) return null;
  // A removed thumbnail fades out first; the image leaves the draft when the fade ends. A second press while it fades does nothing.
  const remove = (key: string) => {
    const started = timers.current.start(key, exitMs("glide"), () => {
      setLeaving((s) => { const n = new Set(s); n.delete(key); return n; });
      const at = latest.current.images.findIndex((img) => thumbKey(img) === key);
      if (at >= 0) latest.current.onRemove(at);
    });
    if (started) setLeaving((s) => new Set(s).add(key));
  };
  return (
    <View accessibilityLabel={t("requests.images.count", { shown: p.images.length, count: MAX_IMAGES })} style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
      {p.images.map((img, i) => <Thumb key={thumbKey(img)} img={img} index={i} leaving={leaving.has(thumbKey(img))} onRemove={() => remove(thumbKey(img))} />)}
    </View>
  );
}

const thumbKey = (img: RequestImage) => `${img.data.length}:${img.data.slice(0, 64)}:${img.data.slice(-64)}`;

function Thumb(p: { img: RequestImage; index: number; leaving: boolean; onRemove(): void }) {
  const t = useT();
  const { c, compact, reduceMotion } = useUi();
  const enter = useEnter(!p.leaving, { appear: true, distance: 4, reduceMotion });
  const size = compact ? 64 : 56;
  return (
    <Animated.View style={[enter.style, { width: size, height: size, borderRadius: radius.card, overflow: "hidden", borderWidth: 1, borderColor: c.border }]}>
      {createElement("img", { src: `data:${p.img.mimeType};base64,${p.img.data}`, alt: t("requests.images.alt", { number: p.index + 1 }), style: { width: "100%", height: "100%", objectFit: "cover", display: "block" } })}
      <Press accessibilityRole="button" accessibilityLabel={t("requests.images.remove", { number: p.index + 1 })} disabled={p.leaving} dim={false} onPress={p.onRemove}
        hitSlop={6}
        style={{
          position: "absolute", top: 2, right: 2, width: 20, height: 20, borderRadius: radius.pill, alignItems: "center", justifyContent: "center",
          backgroundColor: c.surface0, opacity: 0.9,
        }}>
        <Icon name="X" size={12} color={c.foreground} />
      </Press>
    </Animated.View>
  );
}
