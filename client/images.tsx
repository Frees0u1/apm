// Images with a New request (issue #57, docs/design.md 6.3): web and Electron only, through the browser's own file
// picker, paste and drop. The plugin SDK has no image picker or clipboard images on iOS/Android, so nothing shows there.
// The images go only to the drafting agent; nothing is uploaded to GitHub.
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { IMAGE_TYPES, imageProblem, imageTypeOf, MAX_IMAGES, type RequestImage } from "../shared/contracts";
import { useUi } from "./kit";

export const canAttach = Platform.OS === "web";

type WebFile = { name: string; type: string; size: number };
type FileListLike = ArrayLike<WebFile>;
type Transfer = { files: FileListLike; types: ArrayLike<string>; dropEffect: string };
type DragEvt = { preventDefault(): void; dataTransfer: Transfer | null };
type PasteEvt = { preventDefault(): void; clipboardData: { files: FileListLike; types: ArrayLike<string> } | null };
// The element for JSX: handlers that touch a ref are passed as props, which the refs rule accepts, unlike a call argument.
const Div = "div" as unknown as ComponentType<Record<string, unknown>>;

function readFile(file: WebFile): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new (globalThis as unknown as { FileReader: new () => { result: unknown; onload: (() => void) | null; onerror: (() => void) | null; readAsDataURL(f: unknown): void } }).FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name || "that image"}`));
    reader.readAsDataURL(file);
  });
}

// Reads the files that fit after the `held` images; returns them and the first reason a file was left out.
export async function readImages(files: FileListLike, held: readonly RequestImage[]): Promise<{ images: RequestImage[]; problem: string | null }> {
  const images: RequestImage[] = [];
  let problem: string | null = null;
  for (const file of Array.from(files)) {
    const why = imageProblem(file, held.length + images.length);
    if (why) {
      problem ??= why;
      continue;
    }
    try {
      const data = await readFile(file);
      // The bytes decide the type: a file's type comes from its name, which can be wrong.
      const mimeType = imageTypeOf(data);
      if (!mimeType) problem ??= `${file.name || "That file"} is not a PNG, JPEG, WebP or GIF image`;
      else if ([...held, ...images].some((i) => i.data === data)) problem ??= `${file.name || "That image"} is already added`;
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
  const { c } = useUi();
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  if (!canAttach) return <>{p.children}</>;
  const hasFiles = (e: DragEvt) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  return (
    <Div
      style={{ display: "flex", flexDirection: "column", borderRadius: 12, outline: over ? `2px dashed ${c.foregroundMuted}` : "none", outlineOffset: 2 }}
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
  const { c, compact } = useUi();
  if (!canAttach || !p.images.length) return null;
  const size = compact ? 64 : 56;
  return (
    <View accessibilityLabel={`${p.images.length} of ${MAX_IMAGES} images`} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {p.images.map((img, i) => (
        <View key={img.data.slice(-24) + i} style={{ width: size, height: size, borderRadius: 8, overflow: "hidden", borderWidth: 1, borderColor: c.border }}>
          {createElement("img", { src: `data:${img.mimeType};base64,${img.data}`, alt: `Image ${i + 1}`, style: { width: "100%", height: "100%", objectFit: "cover", display: "block" } })}
          <Pressable accessibilityRole="button" accessibilityLabel={`Remove image ${i + 1}`} onPress={() => p.onRemove(i)}
            hitSlop={6}
            style={({ pressed }) => ({
              position: "absolute", top: 2, right: 2, width: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center",
              backgroundColor: c.surface0, opacity: pressed ? 0.7 : 0.9,
            })}>
            <Icon name="X" size={12} color={c.foreground} />
          </Pressable>
        </View>
      ))}
    </View>
  );
}
