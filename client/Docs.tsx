// The Docs view (docs/design.md section 11): the tracked Markdown files of the selected repository, listed by folder, and
// the chosen file rendered with the host's Markdown. Read only. Relative links and images stay inert.
import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { RefreshControl, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { docsList, docsRead } from "../shared/contracts";
import { docsCurrent, docsStale, groupDocs, readErrorText } from "./docs-groups";
import { useT } from "./i18n";
import { Banner, Btn, Empty, MONO, msg, Press, Skeleton, useUi } from "./kit";
import { DOCS_KEY, refreshDocs, useUserRefresh } from "./refresh";
import { contentWidth, radius, space, type } from "./tokens";
import { TAB } from "./tab-timings.ts";
import { timeRpc, useTabFirstContent } from "./useTabTiming";
import { keptOptions, keptSince, readKept } from "./kept-read";
import { KeptMark } from "./KeptMark";

const DOCS_VIEW: readonly string[] = ["docs"];

// The repository comes from the Board title (docs/design.md 2.1): this view has no picker of its own.
// The open file lives in Screen, so a tab switch keeps it.
export function DocsView({ repo, open, onOpen }: { repo: string; open: string | null; onOpen(path: string | null): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const list = useRpc(docsList);
  const read = useRpc(docsRead);
  // The phone list's scroll offset, kept while the view stays mounted. `restore` is set when the list is left and cleared once the offset is back.
  const listY = useRef(0);
  const restore = useRef(false);
  const listRef = useRef<NativeScrollView | null>(null);
  const listKey = [...DOCS_KEY, "list", repo] as const;
  const files = useQuery({
    queryKey: listKey, queryFn: (ctx) => readKept(ctx, { repo, contract: docsList, views: DOCS_VIEW, good: (r) => r.status === "ok" }, () => list({ repo })),
    ...keptOptions({ key: listKey, repo, name: docsList.name, schema: docsList.output, staleMs: 0 }),
  });
  const data = files.data;
  const keptAt = keptSince(listKey, files);
  useTabFirstContent(data !== undefined || !!files.error, { label: TAB.docs });
  const paths = data?.status === "ok" ? data.files : [];
  // A file that is no longer tracked (the list changed) is not read again. A wide screen opens the first file; a phone shows the list first.
  const current = docsCurrent(paths, open, compact);
  // Every pick sets `restore`: a late scroll event of the list that has just left the screen must not overwrite the saved offset.
  const pick = (path: string | null) => { restore.current = true; onOpen(path); };
  // A file that is no longer tracked leaves the slot in Screen, so it does not open again when it returns to the list.
  const stale = docsStale(data?.status === "ok", paths, open);
  useEffect(() => { if (stale) onOpen(null); }, [stale, onOpen]);
  const doc = useQuery({ queryKey: [...DOCS_KEY, "read", repo, current], queryFn: () => timeRpc(docsRead, () => read({ repo, path: current! }), DOCS_VIEW), enabled: current !== null });

  if (files.error && !data) return <Pad><Banner text={t("docs.listFailed", { error: msg(files.error) })} onRetry={() => void files.refetch()} /></Pad>;
  if (!data) return <Pad><View aria-busy accessibilityLabel={t("docs.loadingA11y")} style={{ gap: space[2] }}><Skeleton h={40} r={radius.panel} /><Skeleton h={40} r={radius.panel} /><Skeleton h={40} r={radius.panel} /></View></Pad>;
  if (data.status === "no-checkout") {
    return <Pad><Empty title={t("docs.noCheckout.title", { repo })} text={t("docs.noCheckout.text", { repo })} /></Pad>;
  }
  if (!paths.length) return <Pad><Empty title={t("docs.empty.title")} text={t("docs.empty.text", { repo })} /></Pad>;

  // The old-data mark and a failed read of the list sit over the files; the files of the kept list stay.
  const notice = (
    <>
      <KeptMark at={keptAt} inset={false} />
      {files.error ? <Banner text={t("docs.listFailed", { error: msg(files.error) })} onRetry={() => void files.refetch()} /> : null}
    </>
  );
  const listing = <View style={{ gap: space[3] }}>{notice}<FileList paths={paths} current={current} onPick={pick} /></View>;
  const reader = current === null ? null : (
    <Reader path={current} loading={doc.isLoading} error={doc.error ? msg(doc.error) : null} text={doc.data?.path === current ? doc.data.text : null} onRetry={() => void doc.refetch()} />
  );
  // On a phone the list and the file take the screen in turn; Files returns to the list.
  // The list and the file have their own ScrollViews, so the offset of one never carries into the other; the file's is keyed by path and opens at its top.
  if (compact) {
    return current ? (
      <View style={{ flex: 1 }}>
        <View style={{ alignItems: "flex-start", paddingHorizontal: space[3], paddingVertical: space[1], borderBottomWidth: 1, borderColor: c.border }}>
          <Btn kind="quiet" icon="ChevronLeft" label={t("docs.files")} a11y={t("docs.backToList")} onPress={() => pick(null)} />
        </View>
        <Pad key={current}>{reader}</Pad>
      </View>
    ) : (
      <Pad key="list" scroller={listRef}
        onScroll={(y) => { if (!restore.current) listY.current = y; }}
        onSize={() => { if (restore.current) { restore.current = false; listRef.current?.scrollTo({ y: listY.current, animated: false }); } }}>
        {listing}
      </Pad>
    );
  }
  return (
    <View style={{ flex: 1, flexDirection: "row", borderTopWidth: 1, borderColor: c.border }}>
      <ScrollView style={{ width: 280, flexGrow: 0, flexShrink: 0, borderRightWidth: 1, borderColor: c.border }} contentContainerStyle={{ padding: space[3] }}>{listing}</ScrollView>
      <ScrollView key={current ?? "none"} style={{ flex: 1 }} contentContainerStyle={{ padding: space[6] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.reader, alignSelf: "center" }}>{reader}</View>
      </ScrollView>
    </View>
  );
}

function Pad({ children, scroller, onScroll, onSize }: { children: React.ReactNode; scroller?: React.RefObject<NativeScrollView | null>; onScroll?(y: number): void; onSize?(): void }) {
  const { c, compact } = useUi();
  const qc = useQueryClient();
  const pull = useUserRefresh(() => refreshDocs(qc));
  return (
    <ScrollView ref={scroller} refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined} onScroll={onScroll ? (e) => onScroll(e.nativeEvent.contentOffset.y) : undefined} scrollEventThrottle={16} onContentSizeChange={onSize}
      style={{ flex: 1 }} contentContainerStyle={{ paddingTop: compact ? space[3] : space[4], paddingHorizontal: compact ? space[3] : space[6], paddingBottom: space[6], gap: space[3] }}>
      <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[3] }}>{children}</View>
    </ScrollView>
  );
}

function FileList(p: { paths: string[]; current: string | null; onPick(path: string): void }) {
  const { c, touch } = useUi();
  const t = useT();
  return (
    <View accessibilityLabel={t("docs.filesA11y")} style={{ gap: space[4] }}>
      {groupDocs(p.paths, t).map((g) => (
        <View key={g.dir} style={{ gap: space[1] }}>
          <Text accessibilityRole="header" style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted, paddingHorizontal: space[2] }}>{g.title}</Text>
          {g.files.map((f) => {
            const on = f.path === p.current;
            return (
              <Press key={f.path} accessibilityRole="button" accessibilityLabel={t("docs.openFile", { path: f.path })} accessibilityState={{ selected: on }} onPress={() => p.onPick(f.path)}
                style={{ minHeight: touch ? 44 : 32, justifyContent: "center", paddingHorizontal: space[2], borderRadius: radius.control, backgroundColor: on ? c.surface2 : "transparent" }}>
                <Text numberOfLines={1} style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "400", color: c.foreground }}>{f.name}</Text>
              </Press>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function Reader(p: { path: string; loading: boolean; error: string | null; text: string | null; onRetry(): void }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ gap: space[3] }}>
      <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{p.path}</Text>
      {p.error ? <Banner text={readErrorText(p.path, p.error, t)} onRetry={p.onRetry} />
        : p.text === null || p.loading ? <View aria-busy accessibilityLabel={t("docs.loadingFile", { path: p.path })} style={{ gap: space[2] }}><Skeleton h={24} r={radius.control} /><Skeleton h={96} r={radius.panel} /></View>
        : <Markdown>{p.text}</Markdown>}
    </View>
  );
}
