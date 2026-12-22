// The Docs view (docs/design.md section 11): the tracked Markdown files of the selected repository, listed by folder, and
// the chosen file rendered with the host's Markdown. Read only. Relative links and images stay inert.
import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { docsList, docsRead } from "../shared/contracts";
import { groupDocs, readErrorText } from "./docs-groups";
import { Banner, Btn, Empty, MONO, msg, Press, Skeleton, useUi } from "./kit";
import { radius, space, type } from "./tokens";

const DOCS_KEY = ["apm", "docs"];

// The repository comes from the Board title (docs/design.md 2.1): this view has no picker of its own.
export function DocsView({ repo }: { repo: string }) {
  const { c, compact } = useUi();
  const list = useRpc(docsList);
  const read = useRpc(docsRead);
  const [picked, setPicked] = useState<string | null>(null);
  const files = useQuery({ queryKey: [...DOCS_KEY, "list", repo], queryFn: () => list({ repo }) });
  const data = files.data;
  const paths = data?.status === "ok" ? data.files : [];
  // A file that is no longer tracked (the list changed) is not read again. A wide screen opens the first file; a phone shows the list first.
  const current = picked !== null && paths.includes(picked) ? picked : compact ? null : (groupDocs(paths)[0]?.files[0]?.path ?? null);
  const doc = useQuery({ queryKey: [...DOCS_KEY, "read", repo, current], queryFn: () => read({ repo, path: current! }), enabled: current !== null });

  if (files.error && !data) return <Pad><Banner text={`Couldn't list the docs: ${msg(files.error)}`} onRetry={() => void files.refetch()} /></Pad>;
  if (!data) return <Pad><View aria-busy accessibilityLabel="Loading docs" style={{ gap: space[2] }}><Skeleton h={40} r={radius.panel} /><Skeleton h={40} r={radius.panel} /><Skeleton h={40} r={radius.panel} /></View></Pad>;
  if (data.status === "no-checkout") {
    return <Pad><Empty title={`No checkout of ${repo} on this host`} text={`Docs are read from a checkout on this machine. Open a checkout of ${repo} as a Paseo workspace, or choose its path in Stats.`} /></Pad>;
  }
  if (!paths.length) return <Pad><Empty title="No Markdown files" text={`${repo} has no tracked .md file in its checkout on this host.`} /></Pad>;

  const listing = <FileList paths={paths} current={current} onPick={setPicked} />;
  const reader = current === null ? null : (
    <Reader path={current} loading={doc.isLoading} error={doc.error ? msg(doc.error) : null} text={doc.data?.path === current ? doc.data.text : null} onRetry={() => void doc.refetch()} />
  );
  // On a phone the list and the file take the screen in turn; Files returns to the list.
  if (compact) {
    return current ? (
      <Pad>
        <View style={{ alignItems: "flex-start" }}><Btn kind="quiet" icon="ChevronLeft" label="Files" a11y="Back to the file list" onPress={() => setPicked(null)} /></View>
        {reader}
      </Pad>
    ) : <Pad>{listing}</Pad>;
  }
  return (
    <View style={{ flex: 1, flexDirection: "row", borderTopWidth: 1, borderColor: c.border }}>
      <ScrollView style={{ width: 280, flexGrow: 0, flexShrink: 0, borderRightWidth: 1, borderColor: c.border }} contentContainerStyle={{ padding: space[3] }}>{listing}</ScrollView>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space[6] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center" }}>{reader}</View>
      </ScrollView>
    </View>
  );
}

function Pad({ children }: { children: React.ReactNode }) {
  const { compact } = useUi();
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: compact ? space[3] : space[4], paddingHorizontal: compact ? space[3] : space[6], paddingBottom: space[6], gap: space[3] }}>
      <View style={{ width: "100%", maxWidth: 960, alignSelf: "center", gap: space[3] }}>{children}</View>
    </ScrollView>
  );
}

function FileList(p: { paths: string[]; current: string | null; onPick(path: string): void }) {
  const { c, touch } = useUi();
  return (
    <View accessibilityLabel="Docs files" style={{ gap: space[4] }}>
      {groupDocs(p.paths).map((g) => (
        <View key={g.dir} style={{ gap: space[1] }}>
          <Text accessibilityRole="header" style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted, paddingHorizontal: space[2] }}>{g.title}</Text>
          {g.files.map((f) => {
            const on = f.path === p.current;
            return (
              <Press key={f.path} accessibilityRole="button" accessibilityLabel={`Open ${f.path}`} accessibilityState={{ selected: on }} onPress={() => p.onPick(f.path)}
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
  return (
    <View style={{ gap: space[3] }}>
      <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{p.path}</Text>
      {p.error ? <Banner text={readErrorText(p.path, p.error)} onRetry={p.onRetry} />
        : p.text === null || p.loading ? <View aria-busy accessibilityLabel={`Loading ${p.path}`} style={{ gap: space[2] }}><Skeleton h={24} r={radius.control} /><Skeleton h={96} r={radius.panel} /></View>
        : <Markdown>{p.text}</Markdown>}
    </View>
  );
}
