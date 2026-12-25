// New request (docs/design.md section 6): tap Request, say it, Send. The sheet closes at once; the board's server
// drafts and files the issue and this file only shows what happens: toasts, the Requests indicator and list.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Animated, Platform, Text, View, type TextInput as NativeTextInput } from "react-native";
import {
  canSendRequest, confirmRequest, discardRequest, firstLineOf, MAX_IMAGES, paginate, partitionRequests, refreshRequests, requestChips, withEditedImages, withEditedWords, newRequestId, reopenRequest, requestProviders, requestsFeed, retryRequest, clearRequest, reviseRequest, setRequestType, setTypeSuccessMessage, submitRequest, SUBMITTED_PAGE_SIZE, undoRequest,
  type FeedGateState, type RequestChip, type RequestImage, type RequestRow,
} from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { withoutImage } from "./draftImages";
import { useBoardSubscription } from "./board-subscription";
import { feedGate } from "./feed-gate";
import { FeedGate } from "./FeedGate";
import { useT } from "./i18n";
import { createSlotTimer } from "./timers";
import { createRequestSeen } from "./request-seen";
import { noSurfaces, surfacesReducer } from "./request-surfaces";
import { useLatest } from "./useLatest";
import { canAttach,ImageTarget, pickImages, readImages, Thumbnails } from "./images";
import { useNow } from "./useNow";
import type { LoginState } from "./login";
import { lift, optical, radius, space, type } from "./tokens";
import { Banner, Btn, GhBanner, IconButton, INPUT_FONT_COMPACT, InlineError, msg, open, PickRow, Sheet, Skeleton, Spinner, TABULAR, useUi, type C, Press } from "./kit";
import { useEnter } from "./motion";
import { cachedTone, stateFamily } from "./tint";

// The words typed and the images added (web only), kept until they are sent, so closing the sheet by accident or changing
// the repository loses nothing. The repository is not kept: every new form starts with the one the Board shows (6.3).
// `sends` counts Sends, so an image still being read when its form is sent does not come back into the next draft.
const draft: { text: string; images: RequestImage[]; sends: number } = { text: "", images: [], sends: 0 };
// A Send whose answer was lost keeps its request id, so sending the same words and images again starts no second agent.
const unsent = new Map<string, { text: string; images: string; id: string }>();
// How long the Confirm & file check shows before the Preview sheet closes.
const DONE_MS = 700;
// A short fingerprint, not the whole base64 (up to 20 MB): length and both ends of each image.
const imagesKey = (images: readonly RequestImage[]) => images.map((i) => `${i.data.length}:${i.data.slice(0, 64)}:${i.data.slice(-64)}`).join("|");
type Words = { repo: string; text: string; images?: RequestImage[] };
type ProviderChoices = { providers: { id: string; label: string; available: boolean; mode: string | null; usedPct: number | null; suggested: boolean }[]; suggestion: { provider: string; model: string; modelLabel: string; thinking: string | null } | null };
const TRIAGE = "Triage"; // the state a request starts in when its draft names none: a workflow state name, as the board shows it
// The drafting agent's line: the suggestion names its model (and thinking), any other provider gets the light default.
const agentLine = (t: ReturnType<typeof useT>, label: string, s: ProviderChoices["suggestion"]) =>
  s ? t(s.thinking ? "requests.compose.agentModelThinking" : "requests.compose.agentModel", { label, model: s.modelLabel, thinking: s.thinking ?? "" }) : t("requests.compose.agentLight", { label });

type Toast =
  | { kind: "drafting"; repo: string }
  | { kind: "preview"; row: RequestRow }
  | { kind: "filing"; repo: string }
  | { kind: "filed"; row: RequestRow }
  | { kind: "closed"; row: RequestRow }
  | { kind: "failed"; text: string; row?: RequestRow; words?: Words };

type Ctl = {
  rows: RequestRow[];
  // A new form starts with the repository the Board shows; Edit on a failed request passes the repository it was sent to.
  compose(repo?: string, text?: string, images?: RequestImage[]): void;
  openList(): void;
  openPreview(requestId: string): void;
  // A sheet of the requests (form, list or preview) is open: the Agents tab's Escape key leaves it to that sheet.
  sheetOpen: boolean;
};
const RequestsContext = createContext<Ctl | null>(null);
export const useRequests = () => useContext(RequestsContext);

// Opens the sheet, preview, or Requests list when a screen param asks for it (inside the provider, which owns them).
export function OpenRequests({ signal }: { signal: { open: number; list: number; preview: { id: string; nonce: number } | null } }) {
  const ctl = useRequests();
  useEffect(() => { if (signal.open && ctl) ctl.compose(); }, [signal.open]); // eslint-disable-line react-hooks/exhaustive-deps -- fire only when the signal changes, not when ctl does
  useEffect(() => { if (signal.list && ctl) ctl.openList(); }, [signal.list]); // eslint-disable-line react-hooks/exhaustive-deps -- fire only when the signal changes, not when ctl does
  useEffect(() => { if (signal.preview && ctl) ctl.openPreview(signal.preview.id); }, [signal.preview?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps -- fire only when the nonce changes, not when ctl does
  return null;
}

// Owns the feed, the sheet, the list and the toasts; the toolbar indicator reaches them through useRequests().
export function RequestsProvider(p: {
  // repos: every configured repository (the form can file to any); repo: the one the Board shows, which scopes the chip and list and starts the form.
  repos: string[]; repo: string; login: LoginState; openAgent?(agentId: string): void; onFiled(row: RequestRow): void; children: ReactNode;
}) {
  const t = useT();
  const { compact } = useUi();
  const toastApi = useToast();
  const qc = useQueryClient();
  const submit = useRpc(submitRequest);
  const confirm = useRpc(confirmRequest);
  const revise = useRpc(reviseRequest);
  const discard = useRpc(discardRequest);
  const retry = useRpc(retryRequest);
  const clear = useRpc(clearRequest);
  const undo = useRpc(undoRequest);
  const reopen = useRpc(reopenRequest);
  const setType = useRpc(setRequestType);
  const refresh = useRpc(refreshRequests);
  const listProviders = useRpc(requestProviders);
  const [allRows, setRows] = useState<RequestRow[]>([]);
  const rows = useMemo(() => allRows.filter((r) => sameName(r.repo, p.repo)), [allRows, p.repo]);
  // The form sheet, the Requests list and the Preview sheet (client/request-surfaces.ts). The feed handler and a failed
  // Send read them through `shownRef`, which follows them after each render.
  const [surfaces, dispatch] = useReducer(surfacesReducer, noSurfaces);
  const { sheet, listOpen, previewId } = surfaces;
  const shownRef = useLatest(surfaces);
  // The request whose Confirm & file succeeded: its button shows the check for a moment before the sheet closes.
  const [doneId, setDoneId] = useState<string | null>(null);
  const doneRef = useRef<string | null>(null);
  const doneTimer = useRef(createSlotTimer());
  const confirming = useRef(new Set<string>());
  // A second request finishing replaces the first one's timer, so the first never clears the second's check early.
  const finishPreview = (id: string) => {
    if (doneRef.current === id) return;
    doneRef.current = id;
    setDoneId(id);
    doneTimer.current.set(DONE_MS, () => {
      if (doneRef.current !== id) return;
      doneRef.current = null;
      setDoneId(null);
      dispatch({ type: "previewDone", id });
    });
  };
  useEffect(() => { const slot = doneTimer.current; return () => slot.clear(); }, []);
  const [refreshing, setRefreshing] = useState(false);
  const refreshSeq = useRef(0);
  const [toast, setToast] = useState<Toast | null>(null);
  // The toast stays drawn while it slides out: `shownToast` holds its content until the exit ends.
  const [shownToast, setShownToast] = useState<Toast | null>(null);
  if (toast && shownToast !== toast) setShownToast(toast);
  const [busy, setBusy] = useState<string | null>(null);
  const tracker = useRef(createRequestSeen());
  const providers = useQuery({ queryKey: ["apm", "request-providers"], queryFn: () => listProviders({}), enabled: sheet.open, staleTime: 30_000 });

  // Until the first event the list shows the feed's loading gate, not "No requests" (client/feed-gate.ts).
  const [loaded, setLoaded] = useState(false);
  const sub = useBoardSubscription(requestsFeed, {}, (event) => {
    setLoaded(true);
    for (const { id, to } of tracker.current.observe(event.requests)) {
      const row = event.requests.find((r) => r.id === id)!;
      const shown = shownRef.current;
      if (to === "preview") {
        if (!shown.sheet.open && !shown.listOpen && !shown.previewId) {
          setToast(null);
          dispatch({ type: "openPreview", id: row.id });
        } else if (shown.previewId !== row.id) {
          setToast({ kind: "preview", row });
        }
      } else if (to === "filed") {
        if (shown.previewId === row.id) finishPreview(row.id);
        setToast({ kind: "filed", row });
        p.onFiled(row);
      } else {
        setToast({ kind: "failed", text: t("requests.toast.fileFailed", { error: row.error ?? t("requests.toast.unknownError") }), row });
      }
    }
    setRows(event.requests);
  });

  // The filed and closed toasts stay 8 s, or until dismissed; drafting/preview/filing stay until replaced or dismissed.
  useEffect(() => {
    if (!toast || toast.kind === "drafting" || toast.kind === "preview" || toast.kind === "filing") return;
    const timeout = setTimeout(() => setToast(null), 8000);
    return () => clearTimeout(timeout);
  }, [toast]);

  const compose = (repo?: string, text?: string, images?: RequestImage[]) => {
    // Edit brings back a failed request's words; words typed since for a new request stay below them, not lost.
    if (text !== undefined) draft.text = withEditedWords(draft.text, text);
    if (images?.length) draft.images = withEditedImages(draft.images, images);
    dispatch({ type: "compose", repo: repo ?? (p.repo || null) });
  };

  const openPreview = (id: string) => {
    setToast(null);
    dispatch({ type: "openPreview", id });
  };

  const send = async (repo: string, text: string, images: RequestImage[], provider?: string) => {
    const prev = unsent.get(repo);
    const key = imagesKey(images);
    const requestId = prev && prev.text === text && prev.images === key ? prev.id : newRequestId();
    unsent.set(repo, { text, images: key, id: requestId });
    const rollback = tracker.current.begin(requestId, "drafting");
    // Sent words and images leave the draft at once, so a form opened while drafting does not offer them again.
    draft.sends++;
    if (draft.text.trim() === text) draft.text = "";
    if (imagesKey(draft.images) === key) draft.images = [];
    dispatch({ type: "sent" });
    setToast({ kind: "drafting", repo });
    try {
      await submit({ repo, text, requestId, ...(images.length ? { images } : {}), ...(provider ? { provider } : {}) });
      unsent.delete(repo);
    } catch (e) {
      rollback();
      // An open form owns the draft and would overwrite them; then the toast's Edit brings the words back.
      if (!shownRef.current.sheet.open) {
        draft.text = withEditedWords(draft.text, text);
        draft.images = withEditedImages(draft.images, images);
      }
      setToast({ kind: "failed", text: t("requests.toast.draftFailed", { error: msg(e) }), words: { repo, text, images } });
    }
  };

  const act = async (id: string, label: string, work: () => Promise<unknown>) => {
    setBusy(`${id}:${label}`);
    try {
      await work();
    } catch (e) {
      toastApi.error(msg(e));
    } finally {
      setBusy(null);
    }
  };
  const doConfirm = async (row: RequestRow) => {
    // A second press before the first answers files nothing: the set is read synchronously, unlike `busy`.
    if (confirming.current.has(row.id)) return;
    confirming.current.add(row.id);
    try {
      await confirmNow(row);
    } finally {
      confirming.current.delete(row.id);
    }
  };
  const confirmNow = (row: RequestRow) => act(row.id, "confirm", async () => {
    const rollback = tracker.current.begin(row.id, "filing");
    setToast({ kind: "filing", repo: row.repo });
    try {
      await confirm({ requestId: row.id });
    } catch (e) {
      setToast((cur) => (cur?.kind === "filing" ? null : cur));
      // Put the status back, so the next feed event is not mistaken for a new transition (a "ready" toast or sheet).
      rollback();
      throw e;
    }
    finishPreview(row.id);
  });
  const doRevise = (row: RequestRow, feedback: string) => act(row.id, "revise", async () => {
    const rollback = tracker.current.begin(row.id, "drafting");
    try {
      await revise({ requestId: row.id, feedback });
    } catch (e) {
      rollback();
      throw e;
    }
  });
  const doDiscard = (row: RequestRow) => act(row.id, "discard", async () => {
    await discard({ requestId: row.id });
    dispatch({ type: "discarded", id: row.id });
    setToast({ kind: "closed", row: { ...row, number: null } });
  });
  const doUndo = (row: RequestRow) => act(row.id, "close", async () => {
    const { number } = await undo({ requestId: row.id });
    setToast({ kind: "closed", row: { ...row, number } });
    void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
  });
  const doReopen = (row: RequestRow) => act(row.id, "reopen", async () => {
    await reopen({ requestId: row.id });
    setToast(null);
    toastApi.show(t("requests.toast.reopened", { number: row.number ?? "" }), { variant: "success" });
    void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
  });
  const doSetType = (row: RequestRow) => act(row.id, "set-type", async () => {
    const res = await setType({ requestId: row.id });
    if (res.typeDiscrepancy) {
      toastApi.error(t("requests.toast.typeStill", { observed: res.typeDiscrepancy.observed ?? t("requests.noType"), number: res.number, requested: res.typeDiscrepancy.requested }));
    } else {
      toastApi.show(setTypeSuccessMessage(res.number, res.issueType), { variant: "success" });
      void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
    }
  });
  const doRetry = (row: RequestRow) => act(row.id, "retry", async () => {
    const rollback = tracker.current.begin(row.id, row.retry === "github" ? "filing" : "drafting");
    try {
      await retry({ requestId: row.id });
    } catch (e) {
      rollback();
      throw e;
    }
  });
  // `busy` holds one action at a time, and Clear and Retry both disable while either runs. A refusal keeps the row and toasts the reason.
  const doClear = (row: RequestRow) => act(row.id, "clear", async () => {
    await clear({ requestId: row.id });
    setToast((cur) => (cur?.kind === "failed" && cur.row?.id === row.id ? null : cur));
  });
  const change = (row: RequestRow) => {
    if (row.agentId && p.openAgent) {
      dispatch({ type: "leaveForAgent" });
      setToast(null);
      p.openAgent(row.agentId);
    }
  };

  const previewRow = previewId ? allRows.find((r) => r.id === previewId) ?? null : null;

  const runRefresh = async (silent: boolean) => {
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    try {
      await refresh({});
    } catch (e) {
      if (!silent) toastApi.error(msg(e));
    } finally {
      if (refreshSeq.current === seq) setRefreshing(false);
    }
  };

  // Opening the Requests list syncs submitted issues' live type, GitHub status and APM state.
  const openList = () => {
    dispatch({ type: "openList" });
    void runRefresh(true);
  };

  const doRefresh = () => {
    if (!refreshing) void runRefresh(false);
  };

  const feed: FeedGateState = { ...feedGate(t, sub, loaded), retry: sub.retry };
  const noProvider = sheet.open && providers.data && !providers.data.current ? t("requests.noProvider") : null;
  const ctl: Ctl = { rows, compose, openList, openPreview, sheetOpen: sheet.open || listOpen || !!previewRow };
  return (
    <RequestsContext.Provider value={ctl}>
      {p.children}
      {shownToast ? (
        <RequestToast toast={shownToast} visible={!!toast} busy={busy} canChange={!!p.openAgent} onDismiss={() => setToast(null)}
          onPreview={(r) => openPreview(r.id)} onDiscard={doDiscard}
          onChange={change} onUndo={doUndo} onReopen={doReopen}
          onEdit={(w) => { setToast(null); compose(w.repo, w.text, w.images); }} onOpenList={() => { setToast(null); openList(); }} />
      ) : null}
      <ComposeSheet open={sheet.open} repo={sheet.repo} opened={sheet.opened} repos={p.repos} compact={compact} toast={toastApi}
        blocked={noProvider} login={p.login} loading={providers.isLoading} providers={providers.data}
        onRepo={(repo) => dispatch({ type: "sheetRepo", repo })} onClose={() => dispatch({ type: "closeSheet" })} onSend={send} />
      <PreviewSheet open={!!previewRow} row={previewRow} busy={busy} done={!!previewRow && previewRow.id === doneId} login={p.login} toast={toastApi}
        onClose={() => dispatch({ type: "closePreview" })} onConfirm={doConfirm} onRevise={doRevise} onDiscard={doDiscard} />
      <RequestsList open={listOpen} rows={rows} feed={feed} busy={busy} refreshing={refreshing} canChange={!!p.openAgent} onClose={() => dispatch({ type: "closeList" })} onNew={() => compose()}
        onRefresh={() => void doRefresh()} onPreview={(r) => openPreview(r.id)} onDiscard={doDiscard}
        onChange={change} onCloseIssue={doUndo} onRetry={doRetry} onClear={doClear} onEdit={(row) => compose(row.repo, row.text)} onSetType={doSetType} />
    </RequestsContext.Provider>
  );
}

/* ---------- Compose: the repository, one field and Send (6.3) ---------- */

function ComposeSheet(p: {
  open: boolean; repo: string | null; opened: number; repos: string[]; compact: boolean; toast: ToastApi; blocked: string | null;
  login: LoginState; loading: boolean; providers?: ProviderChoices; onRepo(repo: string): void; onClose(): void; onSend(repo: string, text: string, images: RequestImage[], provider?: string): void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  // The drafting provider the user switched to for this request; null = the suggestion.
  const [chosen, setChosen] = useState<string | null>(null);
  const [images, setImages] = useState<RequestImage[]>([]);
  const [picking, setPicking] = useState(false);
  // The field is uncontrolled (see Multiline in TaskBoard.tsx): a controlled `value` inside the sheet arrives a render
  // late and overwrites newer typing, which breaks IME composition and moves the caret. Each open gives it a new key
  // and the draft, set during render so it mounts once with the right text; `initial` stays fixed while it is mounted.
  const [field, setField] = useState({ key: -1, initial: "" });
  if (p.open && field.key !== p.opened) {
    setField({ key: p.opened, initial: draft.text });
    setText(draft.text);
    setImages(draft.images);
    setPicking(false);
    setChosen(null);
  }
  const edit = (v: string) => {
    setText(v);
    draft.text = v;
  };
  const changeImages = (next: RequestImage[]) => {
    setImages(next);
    draft.images = next;
  };
  // Reading is async: the result joins the draft as it is then (another paste may have finished first), and is dropped
  // if the form was sent meanwhile.
  const addFiles = async (files: ArrayLike<{ name: string; type: string; size: number }>) => {
    const sends = draft.sends;
    const { images: added, problem } = await readImages(t, files, draft.images);
    if (draft.sends !== sends) return;
    const next = withEditedImages(added, draft.images);
    if (next.length > draft.images.length) changeImages(next);
    const full = added.length > next.length - draft.images.length && next.length === MAX_IMAGES ? t("requests.images.limit", { max: MAX_IMAGES }) : null;
    if (problem ?? full) p.toast.error((problem ?? full)!);
  };
  // Only a configured repository counts as selected: one no longer configured (Edit, or settings changed while open) shows as none.
  const repo = p.repo && p.repos.includes(p.repo) ? p.repo : null;
  const canSend = canSendRequest(repo, p.repos, text) && !p.blocked && p.login === "signed-in";
  const send = () => { if (canSend && repo) p.onSend(repo, text.trim(), images, chosen ?? undefined); };
  return (
    <Sheet title={t("requests.compose.title")} open={p.open} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: space[4], gap: space[3] }}>
      <ComposeBody {...p} repo={repo} fieldKey={field.key} initial={field.initial} picking={picking} canSend={canSend} images={images} chosen={chosen} onChosen={setChosen}
        onText={edit} onPicking={setPicking} onSendNow={send} onFiles={(f) => void addFiles(f)} onRemoveImage={(i) => changeImages(withoutImage(draft.images, images[i]))} />
    </Sheet>
  );
}

function ComposeBody(p: {
  repo: string | null; repos: string[]; toast: ToastApi; blocked: string | null; login: LoginState; loading: boolean;
  fieldKey: number; initial: string; picking: boolean; canSend: boolean; images: RequestImage[]; providers?: ProviderChoices; chosen: string | null; onChosen(id: string | null): void;
  onRepo(repo: string): void; onText(v: string): void; onPicking(v: boolean): void; onSendNow(): void;
  onFiles(files: ArrayLike<{ name: string; type: string; size: number }>): void; onRemoveImage(index: number): void;
}) {
  const t = useT();
  const { c, compact } = useUi();
  const [focused, setFocused] = useState(false);
  const input = useRef<NativeTextInput>(null);
  const [switching, setSwitching] = useState(false);
  const usable = (p.providers?.providers ?? []).filter((o) => o.available && o.mode);
  const suggestion = p.providers?.suggestion ?? null;
  const shown = (p.chosen && usable.find((o) => o.id === p.chosen)) || usable.find((o) => o.id === suggestion?.provider) || null;
  return (
    <View style={{ gap: space[3] }}>
      {/* Always shown, even with one configured repository: the user picks where the issue goes (6.3). */}
      <View style={{ gap: space[1] + optical }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t("requests.compose.repository")}</Text>
        <Press accessibilityRole="button" aria-expanded={p.picking} onPress={() => p.onPicking(!p.picking)}
          accessibilityLabel={p.repo ? t("requests.compose.repositoryA11y", { repo: p.repo }) : t("requests.compose.repositoryNoneA11y")}
          style={(s) => ({
            flexDirection: "row", alignItems: "center", gap: space[2], minHeight: compact ? 44 : 36, paddingHorizontal: space[3], borderRadius: radius.card,
            borderWidth: 1, borderColor: p.picking ? c.foregroundMuted : c.border,
            backgroundColor: s.hovered || s.pressed ? c.surface2 : c.surface0,
          })}>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize, color: p.repo ? c.foreground : c.foregroundMuted }}>{p.repo ?? t("requests.compose.chooseRepository")}</Text>
          <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
        </Press>
        {p.picking ? (
          <View>
            {p.repos.map((r) => <PickRow key={r} label={r} current={r === p.repo} onPress={() => { p.onRepo(r); p.onPicking(false); input.current?.focus(); }} />)}
          </View>
        ) : null}
      </View>
      {p.login === "signed-out" ? <GhBanner toast={p.toast} /> : p.blocked ? <Banner text={p.blocked} /> : null}
      {/* The drafting agent: suggested from every provider of the host (never the profile), light model and low thinking; the user can switch. */}
      {shown ? (
        <View style={{ gap: space[1] + optical }}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t("requests.compose.agent")}</Text>
          <Press accessibilityRole="button" aria-expanded={switching} onPress={() => setSwitching(!switching)}
            accessibilityLabel={t("requests.compose.agentA11y", { label: shown.label })}
            style={(s) => ({
              flexDirection: "row", alignItems: "center", gap: space[2], minHeight: compact ? 44 : 36, paddingHorizontal: space[3], borderRadius: radius.card,
              borderWidth: 1, borderColor: switching ? c.foregroundMuted : c.border, backgroundColor: s.hovered || s.pressed ? c.surface2 : c.surface0,
            })}>
            <Text numberOfLines={1} style={{ flex: 1, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize, color: c.foreground }}>
              {agentLine(t, shown.label, shown.id === suggestion?.provider ? suggestion : null)}{p.chosen ? "" : ` ${t("requests.compose.suggestedMark")}`}
            </Text>
            <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
          </Press>
          {switching ? (
            <View>
              {usable.map((o) => (
                <PickRow key={o.id} label={o.label} current={o.id === shown.id}
                  detail={<Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{o.usedPct === null ? t("requests.compose.usageUnknown") : t("requests.compose.usagePct", { pct: Math.round(o.usedPct) })}{o.suggested ? ` · ${t("requests.compose.suggested")}` : ""}</Text>}
                  onPress={() => { p.onChosen(o.suggested ? null : o.id); setSwitching(false); }} />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      <ImageTarget onFiles={p.onFiles}>
      <View style={{ borderRadius: radius.panel, borderWidth: 1, borderColor: focused ? c.foregroundMuted : c.border, backgroundColor: c.surface0, padding: space[3], gap: space[2] }}>
        {/* On a phone the keyboard waits until a repository is chosen, so it does not cover the list. */}
        <TextInput key={p.fieldKey} ref={input} multiline autoFocus={!compact || !!p.repo} defaultValue={p.initial} onChangeText={p.onText} accessibilityLabel={t("requests.compose.yourRequest")} textAlignVertical="top"
          placeholder={t("requests.compose.placeholder")} placeholderTextColor={c.foregroundMuted}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onKeyPress={(e) => {
            // Cmd/Ctrl+Enter sends on wide layouts (react-native-web passes the modifier keys).
            const k = e.nativeEvent as unknown as { key: string; metaKey?: boolean; ctrlKey?: boolean };
            if (!compact && k.key === "Enter" && (k.metaKey || k.ctrlKey)) p.onSendNow();
          }}
          style={{ minHeight: compact ? 120 : 132, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize, lineHeight: type.title.lineHeight, color: c.foreground, padding: 0,
            ...(Platform.OS === "web" ? { outlineStyle: "none" } as object : {}) }} />
        <Thumbnails images={p.images} onRemove={p.onRemoveImage} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
          {canAttach ? (
            <Press accessibilityRole="button" accessibilityLabel={t("requests.compose.addImages")} disabled={p.images.length >= MAX_IMAGES}
              accessibilityState={{ disabled: p.images.length >= MAX_IMAGES }} onPress={() => pickImages(p.onFiles)}
              style={{
                height: compact ? 44 : 32, width: compact ? 44 : 32, borderRadius: radius.card, alignItems: "center", justifyContent: "center",

              }}>
              <Icon name="ImagePlus" size={16} color={c.foregroundMuted} />
            </Press>
          ) : null}
          <View style={{ flex: 1 }} />
          <Press accessibilityRole="button" accessibilityLabel={t("requests.compose.draftA11y")} accessibilityState={{ disabled: !p.canSend }} disabled={!p.canSend} onPress={p.onSendNow}
            style={{
              height: compact ? 44 : 36, minWidth: compact ? 44 : 36, paddingHorizontal: space[3] + optical, borderRadius: compact ? radius.pill : radius.card, backgroundColor: c.accent,
              flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space[1] + optical,
            }}>
            {p.loading ? <Spinner color={c.accentForeground} /> : <Icon name="ArrowUp" size={14} color={c.accentForeground} />}
            <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.accentForeground }}>{t("requests.compose.draft")}</Text>
          </Press>
        </View>
      </View>
      </ImageTarget>
    </View>
  );
}

/* ---------- Preview before filing ---------- */

function PreviewSheet(p: {
  open: boolean; row: RequestRow | null; busy: string | null; done: boolean; login: LoginState; toast: ToastApi;
  onClose(): void; onConfirm(r: RequestRow): Promise<void>; onRevise(r: RequestRow, feedback: string): Promise<void>; onDiscard(r: RequestRow): Promise<void>;
}) {
  const t = useT();
  return (
    <Sheet title={t("requests.preview.title")} open={p.open} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: space[4], gap: space[3] }}>
      {p.row ? <PreviewBody key={p.row.id} row={p.row} busy={p.busy} done={p.done} login={p.login} toast={p.toast} onConfirm={p.onConfirm} onRevise={p.onRevise} onDiscard={p.onDiscard} /> : null}
    </Sheet>
  );
}

function PreviewBody(p: {
  row: RequestRow; busy: string | null; done: boolean; login: LoginState; toast: ToastApi;
  onConfirm(r: RequestRow): Promise<void>; onRevise(r: RequestRow, feedback: string): Promise<void>; onDiscard(r: RequestRow): Promise<void>;
}) {
  const t = useT();
  const { c, compact, reduceMotion } = useUi();
  const [feedback, setFeedback] = useState("");
  const [fieldKey, setFieldKey] = useState(0);
  const [focused, setFocused] = useState(false);
  const r = p.row;
  const d = r.draft;
  const regenerating = r.status === "drafting" || p.busy === `${r.id}:revise`;
  const filing = r.status === "filing" || p.busy === `${r.id}:confirm`;
  const discarding = p.busy === `${r.id}:discard`;
  const locked = regenerating || filing || discarding;
  // A filing that failed on GitHub (retry "github") keeps its draft: the sheet stays usable to confirm again or to revise it.
  const editable = r.status === "preview" || (r.status === "failed" && r.retry === "github");
  const canConfirm = !!d && editable && !locked && p.login === "signed-in";
  const canRevise = !!d && editable && !locked && feedback.trim().length > 0;
  const sendFeedback = () => {
    if (!canRevise) return;
    const text = feedback.trim();
    setFeedback("");
    setFieldKey((k) => k + 1);
    void p.onRevise(r, text);
  };
  const extraLabels = d ? d.labels.filter((l) => l !== d.state) : [];
  const stateTone = d ? cachedTone(c, stateFamily(d.state)) : null;
  const hasTags = !!d && (!!d.type || !!d.state || extraLabels.length > 0);
  return (
    <View style={{ gap: space[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[2], flexWrap: "wrap" }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{r.repo}</Text>
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("requests.preview.notFiled")}</Text>
      </View>
      {p.login === "signed-out" ? <GhBanner toast={p.toast} /> : null}
      {r.error ? <InlineError text={r.error} /> : null}
      {d ? (
        <View style={{ borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, padding: space[3], gap: space[2] + optical, opacity: regenerating ? 0.6 : 1 }}>
          <Text style={{ fontSize: type.section.fontSize, fontWeight: "600", color: c.foreground }}>{d.title}</Text>
          {hasTags ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] + optical }}>
              {d.type ? (
                <View accessibilityLabel={t("requests.issueType", { type: d.type })} style={{ borderRadius: radius.control, paddingHorizontal: space[1] + optical, paddingVertical: optical, backgroundColor: c.surface2 }}>
                  <Text style={{ fontSize: type.caption.fontSize, fontWeight: "500", color: c.foreground }}>{d.type}</Text>
                </View>
              ) : null}
              {d.state ? (
                <View accessibilityLabel={t("requests.preview.startState", { state: d.state })} style={{ borderRadius: radius.control, paddingHorizontal: space[1] + optical, paddingVertical: optical, backgroundColor: stateTone?.chip ?? c.surface2 }}>
                  <Text style={{ fontSize: type.caption.fontSize, fontWeight: "500", color: stateTone?.muted ?? c.foregroundMuted }}>{d.state}</Text>
                </View>
              ) : null}
              {extraLabels.map((l, i) => (
                <View key={`${i}:${l}`} accessibilityLabel={t("requests.preview.label", { label: l })} style={{ borderRadius: radius.control, paddingHorizontal: space[1] + optical, paddingVertical: optical, backgroundColor: c.surface2 }}>
                  <Text style={{ fontSize: type.caption.fontSize, fontWeight: "500", color: c.foreground }}>{l}</Text>
                </View>
              ))}
            </View>
          ) : null}
          <View style={{ borderTopWidth: 1, borderColor: c.border, paddingTop: space[2] + optical }}>
            <Markdown>{d.body || t("requests.preview.noDescription")}</Markdown>
          </View>
        </View>
      ) : null}
      {regenerating ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          {reduceMotion ? <Icon name="LoaderCircle" size={14} color={c.foregroundMuted} /> : <ActivityIndicator size="small" color={c.foregroundMuted} />}
          <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("requests.preview.regenerating")}</Text>
        </View>
      ) : null}
      <View style={{ gap: space[1] + optical }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t("requests.preview.requestChanges")}</Text>
        <View style={{ borderRadius: radius.card, borderWidth: 1, borderColor: focused ? c.foregroundMuted : c.border, backgroundColor: c.surface0, padding: space[2] + optical, gap: space[2] }}>
          <TextInput key={`${r.id}:${fieldKey}`} multiline defaultValue="" onChangeText={setFeedback} accessibilityLabel={t("requests.preview.feedbackA11y")} textAlignVertical="top"
            editable={!locked} placeholder={t("requests.preview.feedbackPlaceholder")} placeholderTextColor={c.foregroundMuted}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            onKeyPress={(e) => {
              const k = e.nativeEvent as unknown as { key: string; metaKey?: boolean; ctrlKey?: boolean };
              if (!compact && k.key === "Enter" && (k.metaKey || k.ctrlKey)) sendFeedback();
            }}
            style={{ minHeight: compact ? 64 : 56, fontSize: compact ? INPUT_FONT_COMPACT : type.body.fontSize, lineHeight: compact ? type.title.lineHeight : type.body.lineHeight, color: c.foreground, padding: 0,
              ...(Platform.OS === "web" ? { outlineStyle: "none" } as object : {}) }} />
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Btn kind="secondary" icon="RefreshCw" label={regenerating ? t("requests.preview.regenerating") : t("requests.preview.regenerate")} a11y={t("requests.preview.regenerateA11y")}
              disabled={!canRevise} onPress={sendFeedback} />
          </View>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[2], paddingTop: space[1] }}>
        <Btn kind="quiet" label={discarding ? t("requests.discarding") : t("requests.discard")} a11y={t("requests.preview.discardA11y")} disabled={locked} onPress={() => void p.onDiscard(r)} />
        <Btn kind="accent" icon="Check" state={p.done ? "done" : filing ? "busy" : undefined} label={p.done ? t("requests.preview.filed") : filing ? t("requests.preview.filing") : t("requests.preview.confirm")}
          a11y={p.done ? t("requests.preview.filedA11y") : filing ? t("requests.preview.filingA11y") : t("requests.preview.confirmA11y")} disabled={!canConfirm && !p.done} onPress={() => { if (!p.done) void p.onConfirm(r); }} />
      </View>
    </View>
  );
}

/* ---------- Toasts with real buttons (6.7) ---------- */

type ToastProps = {
  toast: Toast; visible: boolean; busy: string | null; canChange: boolean; onDismiss(): void;
  onPreview(r: RequestRow): void; onDiscard(r: RequestRow): void;
  onChange(r: RequestRow): void; onUndo(r: RequestRow): void; onReopen(r: RequestRow): void;
  onEdit(w: Words): void; onOpenList(): void;
};
type ToastParts = { icon: ReactNode; title: string; sub?: string | null; actions?: ReactNode[] };
type ToastEnv = { c: C; reduceMotion: boolean; t: ReturnType<typeof useT>; button(label: string, a11y: string, onPress: () => void, busy?: boolean): ReactNode; p: ToastProps };
const spinnerIcon = ({ c, reduceMotion }: ToastEnv) => reduceMotion ? <Icon name="LoaderCircle" size={16} color={c.foregroundMuted} /> : <ActivityIndicator size="small" color={c.foregroundMuted} />;
// One helper for each toast kind: what the toast shows and which buttons it offers.
const TOAST_PARTS: { [K in Toast["kind"]]: (k: Extract<Toast, { kind: K }>, x: ToastEnv) => ToastParts } = {
  drafting: (k, x) => ({ icon: spinnerIcon(x), title: x.t("requests.toast.drafting"), sub: x.t("requests.toast.inRepo", { repo: k.repo }) }),
  preview: ({ row: r }, { c, t, button, p }) => ({
    icon: <Icon name="FileText" size={16} color={c.accent} />,
    title: t("requests.toast.preview"),
    sub: r.draft?.title ?? r.title ?? firstLineOf(r.text),
    actions: [
      button(t("requests.discard"), t("requests.toast.discardA11y"), () => p.onDiscard(r), p.busy === `${r.id}:discard`),
      button(t("requests.previewButton"), t("requests.previewA11y"), () => p.onPreview(r)),
    ],
  }),
  filing: (k, x) => ({ icon: spinnerIcon(x), title: x.t("requests.toast.filing"), sub: x.t("requests.toast.inRepo", { repo: k.repo }) }),
  filed: ({ row: r }, { c, t, button, p }) => ({
    icon: <Icon name={r.typeDiscrepancy ? "AlertCircle" : "CircleCheck"} size={16} color={r.typeDiscrepancy ? c.statusDanger : c.statusSuccess} />,
    title: t("requests.toast.filed", { number: r.number ?? "", state: r.state ?? TRIAGE }),
    sub: r.typeDiscrepancy
      ? `${r.title ? `${r.title} · ` : ""}${t("requests.typeMismatch", { requested: r.typeDiscrepancy.requested, observed: r.typeDiscrepancy.observed ?? t("requests.none") })}`
      : r.title,
    actions: [
      r.url ? button(t("requests.open"), t("requests.openA11y", { number: r.number ?? "" }), () => open(r.url!)) : null,
      p.canChange && r.agentId ? button(t("requests.change"), t("requests.changeA11y", { number: r.number ?? "" }), () => p.onChange(r)) : null,
      button(t("requests.toast.undo"), t("requests.toast.undoA11y", { number: r.number ?? "" }), () => p.onUndo(r), p.busy === `${r.id}:close`),
    ],
  }),
  closed: ({ row: r }, { c, t, button, p }) => ({
    icon: <Icon name="CircleCheck" size={16} color={c.foregroundMuted} />,
    title: r.number ? t("requests.closedNotPlanned", { number: r.number }) : t("requests.draftDiscarded"),
    actions: r.number ? [button(t("requests.toast.reopen"), t("requests.toast.reopenA11y", { number: r.number }), () => p.onReopen(r), p.busy === `${r.id}:reopen`)] : [],
  }),
  failed: (k, { c, t, button, p }) => ({
    icon: <Icon name="AlertCircle" size={16} color={c.statusDanger} />,
    title: k.text,
    actions: [
      k.words ? button(t("requests.edit"), t("requests.editA11y"), () => p.onEdit(k.words!)) : null,
      k.row ? button(t("requests.toast.requests"), t("requests.toast.requestsA11y"), p.onOpenList) : null,
    ],
  }),
};

function RequestToast(p: ToastProps) {
  const t = useT();
  const { c, compact, reduceMotion } = useUi();
  // Glides in from below (the Requests indicator side) and back out; the toast takes no touches once it leaves.
  const enter = useEnter(p.visible, { feel: "glide", distance: 16, reduceMotion });
  const button = (label: string, a11y: string, onPress: () => void, busy?: boolean) => (
    <Btn key={label} kind="secondary" label={busy ? "…" : label} a11y={a11y} disabled={busy} onPress={onPress} />
  );
  const { icon, title, sub = null, actions = [] } = (TOAST_PARTS[p.toast.kind] as (k: Toast, x: ToastEnv) => ToastParts)(p.toast, { c, reduceMotion, t, button, p });
  if (!enter.mounted) return null;
  return (
    <Animated.View pointerEvents={p.visible ? "box-none" : "none"}
      style={[enter.style, { position: "absolute", left: compact ? space[3] : undefined, right: compact ? space[3] : space[4], bottom: compact ? 84 : space[4], width: compact ? undefined : 400 }]}>
      <View accessibilityRole="alert" accessibilityLiveRegion="polite"
        style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: radius.panel, padding: space[3], gap: space[3], ...lift(c.surface0) }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[3] }}>
          <View style={{ paddingTop: optical }}>{icon}</View>
          <View style={{ flex: 1, gap: optical }}>
            <Text style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{title}</Text>
            {sub ? <Text numberOfLines={2} style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{sub}</Text> : null}
          </View>
          <IconButton icon="X" label={t("requests.toast.dismiss")} onPress={p.onDismiss} />
        </View>
        {actions.some(Boolean) ? <View style={{ flexDirection: "row", gap: space[2], justifyContent: "flex-end", flexWrap: "wrap" }}>{actions}</View> : null}
      </View>
    </Animated.View>
  );
}

/* ---------- Requests indicator and list ---------- */

const counts = (rows: RequestRow[]) => ({
  drafting: rows.filter((r) => r.status === "drafting").length,
  preview: rows.filter((r) => r.status === "preview").length,
  filing: rows.filter((r) => r.status === "filing").length,
  failed: rows.filter((r) => r.status === "failed").length,
});

// Wide: a chip "1 to review" / "Drafting 1" / "Filing 1" / "1 failed", or a quiet "Requests" otherwise. It always shows: its sheet holds New request.
export function RequestsIndicator() {
  const t = useT();
  const ctl = useRequests();
  const { c, compact } = useUi();
  if (!ctl) return null;
  const { drafting, preview, filing, failed } = counts(ctl.rows);
  const words = failed ? t("requests.indicator.failed", { count: failed }) : preview ? t("requests.indicator.review", { count: preview }) : filing ? t("requests.indicator.filing", { count: filing }) : drafting ? t("requests.indicator.drafting", { count: drafting }) : t("requests.indicator.idle");
  if (compact) {
    const n = failed || preview || filing || drafting;
    const label = failed ? t("requests.indicator.failedA11y", { count: failed }) : preview ? t("requests.indicator.reviewA11y", { count: preview }) : filing ? t("requests.indicator.filingA11y", { count: filing }) : drafting ? t("requests.indicator.draftingA11y", { count: drafting }) : t("requests.indicator.idle");
    // A failure shows in words, not only as a red number: "N failed" in a red pill (no icon, so the repository name keeps its room).
    if (failed) {
      return (
        <Press accessibilityRole="button" accessibilityLabel={label} onPress={ctl.openList} hitSlop={2}
          style={{ minHeight: 44, minWidth: 44, justifyContent: "center" }}>
          <View style={{ height: 32, paddingHorizontal: space[2], borderRadius: radius.pill, borderWidth: 1, borderColor: c.statusDanger, flexDirection: "row", alignItems: "center" }}>
            <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.statusDanger, fontVariant: TABULAR }}>{words}</Text>
          </View>
        </Press>
      );
    }
    return (
      <Press accessibilityRole="button" accessibilityLabel={label} onPress={ctl.openList} hitSlop={2}
        style={{ width: 40, height: 40, borderRadius: radius.control, alignItems: "center", justifyContent: "center" }}>
        <Icon name={failed ? "AlertCircle" : preview ? "FileText" : "Inbox"} size={16} color={failed ? c.statusDanger : preview ? c.accent : c.foregroundMuted} />
        {n ? (
          <View style={{ position: "absolute", top: 4, right: 4, minWidth: 16, height: 16, borderRadius: radius.card, paddingHorizontal: space[1], alignItems: "center", justifyContent: "center", backgroundColor: failed ? c.statusDanger : c.accent }}>
            <Text style={{ fontSize: type.caption.fontSize, fontWeight: "700", color: failed ? c.surface0 : c.accentForeground, fontVariant: TABULAR }}>{n}</Text>
          </View>
        ) : null}
      </Press>
    );
  }
  return (
    <Press accessibilityRole="button" accessibilityLabel={t("requests.indicator.a11y", { words })} onPress={ctl.openList}
      style={{ height: 32, paddingHorizontal: space[2] + optical, borderRadius: radius.pill, borderWidth: 1, borderColor: preview ? c.accent : c.border, flexDirection: "row", alignItems: "center", gap: space[1] + optical,
}}>
      {failed ? <Icon name="AlertCircle" size={14} color={c.statusDanger} />
        : preview ? <Icon name="FileText" size={14} color={c.accent} />
        : filing || drafting ? <Spinner color={c.foregroundMuted} />
        : <Icon name="Inbox" size={14} color={c.foregroundMuted} />}
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: failed ? c.statusDanger : preview ? c.accent : c.foreground, fontVariant: TABULAR }}>{words}</Text>
    </Press>
  );
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

type RequestsListProps = {
  open: boolean; rows: RequestRow[]; feed: FeedGateState; busy: string | null; refreshing: boolean; canChange: boolean; onClose(): void; onRefresh(): void; onNew(): void;
  onPreview(r: RequestRow): void; onDiscard(r: RequestRow): void;
  onChange(r: RequestRow): void; onCloseIssue(r: RequestRow): void; onRetry(r: RequestRow): void; onClear(r: RequestRow): void; onEdit(r: RequestRow): void; onSetType(r: RequestRow): void;
};

// Every time the sheet opens, unfinished items (drafting, preview, filing, failed) show first and submitted items start
// collapsed on page 1: the body mounts only while the sheet is open, so its state starts fresh.
function RequestsList(p: RequestsListProps) {
  return p.open ? <RequestsListOpen {...p} /> : null;
}

function RequestsListOpen(p: RequestsListProps) {
  const t = useT();
  const [submittedOpen, setSubmittedOpen] = useState(false);
  const [page, setPage] = useState(1);
  const ticking = p.rows.some((r) => r.status === "drafting" || r.status === "filing");
  const now = useNow(ticking ? 1000 : null);
  return (
    <Sheet title={t("requests.list.title")} open onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: space[4], gap: space[3] }}>
      <View style={{ alignItems: "flex-start" }}>
        <Btn kind="secondary" icon="Plus" label={t("requests.compose.title")} a11y={t("requests.compose.title")} onPress={p.onNew} />
      </View>
      <RequestsListBody {...p} now={now} submittedOpen={submittedOpen} onToggleSubmitted={() => setSubmittedOpen((v) => !v)} page={page} onPage={setPage} />
    </Sheet>
  );
}

function RequestChipBadge({ chip }: { chip: RequestChip }) {
  const t = useT();
  const { c } = useUi();
  if (chip.kind === "apm") {
    const tone = cachedTone(c, stateFamily(chip.label));
    return (
      <View accessibilityLabel={t("requests.chip.apm", { label: chip.label })}
        style={{ backgroundColor: tone?.chip ?? c.surface2, borderRadius: radius.control, paddingHorizontal: space[1] + optical }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", lineHeight: type.title.lineHeight, color: tone?.muted ?? c.foregroundMuted }}>{chip.label}</Text>
      </View>
    );
  }
  if (chip.kind === "github") {
    const openState = chip.label === "Open";
    return (
      <View accessibilityLabel={t("requests.chip.github", { label: chip.label })}
        style={{ flexDirection: "row", alignItems: "center", gap: space[1], backgroundColor: c.surface2, borderRadius: radius.control, paddingHorizontal: space[1] + optical }}>
        <Icon name={openState ? "CircleDot" : "CircleCheck"} size={12} color={openState ? c.statusSuccess : c.foregroundMuted} />
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", lineHeight: type.title.lineHeight, color: openState ? c.foreground : c.foregroundMuted }}>{chip.label}</Text>
      </View>
    );
  }
  return (
    <View accessibilityLabel={t("requests.issueType", { type: chip.label })}
      style={{ backgroundColor: c.surface2, borderRadius: radius.control, paddingHorizontal: space[1] + optical }}>
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", lineHeight: type.title.lineHeight, color: c.foreground }}>{chip.label}</Text>
    </View>
  );
}

type RowProps = {
  row: RequestRow; busy: string | null; canChange: boolean; now: number;
  onPreview(r: RequestRow): void; onDiscard(r: RequestRow): void;
  onChange(r: RequestRow): void; onCloseIssue(r: RequestRow): void; onRetry(r: RequestRow): void; onClear(r: RequestRow): void; onEdit(r: RequestRow): void; onSetType(r: RequestRow): void;
};

function RequestRowCard(p: RowProps) {
  const t = useT();
  const { c, multi } = useUi();
  const r = p.row;
  const chips = requestChips(r);
  const { line, actions } = ROW_PARTS[r.status](r, { c, t, where: multi ? ` · ${r.repo}` : "", p });
  return (
    <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: radius.card, padding: space[3], gap: space[1] + optical, backgroundColor: c.surface1 }}>
      <Text numberOfLines={2} style={{ fontSize: type.title.fontSize, fontWeight: "500", color: c.foreground }}>{r.draft?.title ?? r.title ?? firstLineOf(r.text)}</Text>
      {chips.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] + optical }}>
          {chips.map((chip) => <RequestChipBadge key={`${chip.kind}:${chip.label}`} chip={chip} />)}
        </View>
      ) : null}
      {line}
      {actions.some(Boolean) ? <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2], flexWrap: "wrap" }}>{actions}</View> : null}
    </View>
  );
}

// The line and buttons of each status come from the tables below. They stay after RequestRowCard: the feature map
// (scripts/feature-map) names a control by the last component before it.
type RowEnv = { c: C; t: ReturnType<typeof useT>; where: string; p: RowProps };
type RowParts = { line: ReactNode; actions: ReactNode[] };
const timer = (r: RequestRow, now: number) => clock(now - Date.parse(r.startedAt));
// The buttons of a filed request: Open and Set type lead, Change and Close follow, none once the issue is closed or archived.
function filedActions(t: RowEnv["t"], r: RequestRow, p: RowProps): ReactNode[] {
  const open_ = r.githubState !== "closed";
  const actions: ReactNode[] = [];
  const number = r.number ?? "";
  if (r.url) actions.push(<Btn key="open" kind="quiet" label={t("requests.open")} a11y={t("requests.openA11y", { number })} onPress={() => open(r.url!)} />);
  if (r.typeDiscrepancy && open_) {
    actions.push(
      <Btn key="set-type" kind="secondary" label={p.busy === `${r.id}:set-type` ? t("requests.row.settingType") : t("requests.row.setType")}
        a11y={t("requests.row.setTypeA11y", { number, type: r.typeDiscrepancy.requested })} disabled={p.busy === `${r.id}:set-type`} onPress={() => p.onSetType(r)} />,
    );
  }
  if (!r.archived && open_) actions.push(
    p.canChange && r.agentId ? <Btn key="change" kind="secondary" label={t("requests.change")} a11y={t("requests.changeA11y", { number })} onPress={() => p.onChange(r)} /> : null,
    <Btn key="close" kind="secondary" label={p.busy === `${r.id}:close` ? t("requests.row.closing") : t("requests.row.close")} a11y={t("requests.row.closeA11y", { number })} disabled={p.busy === `${r.id}:close`} onPress={() => p.onCloseIssue(r)} />,
  );
  return actions;
}
// One helper for each request status: the line under the title and the buttons.
const ROW_PARTS: Record<RequestRow["status"], (r: RequestRow, x: RowEnv) => RowParts> = {
  drafting: (r, { c, t, where, p }) => ({
    line: <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{r.draft ? t("requests.row.regenerating") : t("requests.row.drafting")} · {timer(r, p.now)}{where}</Text>,
    actions: r.draft ? [<Btn key="preview" kind="secondary" label={t("requests.previewButton")} a11y={t("requests.row.previewOpenA11y")} onPress={() => p.onPreview(r)} />] : [],
  }),
  // A draft waiting for the user's confirmation is unfinished work: it sits with the pending items, never in the collapsed Submitted section.
  preview: (r, { c, t, where, p }) => ({
    line: <Text style={{ fontSize: type.meta.fontSize, color: c.accent }}>{t("requests.row.draftReady")} · {r.draft?.type ? `${r.draft.type} · ` : ""}{r.draft?.state ?? TRIAGE}{where}</Text>,
    actions: [
      <Btn key="discard" kind="quiet" label={p.busy === `${r.id}:discard` ? t("requests.discarding") : t("requests.discard")} a11y={t("requests.toast.discardA11y")} disabled={p.busy === `${r.id}:discard`} onPress={() => p.onDiscard(r)} />,
      <Btn key="preview" kind="accent" label={t("requests.previewButton")} a11y={t("requests.previewA11y")} onPress={() => p.onPreview(r)} />,
    ],
  }),
  filing: (r, { c, t, where, p }) => ({
    line: <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{t("requests.row.filing")} · {timer(r, p.now)}{where}</Text>,
    actions: [],
  }),
  filed: (r, { c, t, where, p }) => ({
    line: (
      <View style={{ gap: space[1] }}>
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>#{r.number}{r.similar.length ? ` · ${t("requests.row.similar", { numbers: r.similar.map((n) => `#${n}`).join(", ") })}` : ""}{where}</Text>
        {r.typeDiscrepancy ? (
          <InlineError text={t("requests.typeMismatchSentence", { requested: r.typeDiscrepancy.requested, observed: r.typeDiscrepancy.observed ?? t("requests.none") })} />
        ) : null}
      </View>
    ),
    actions: filedActions(t, r, p),
  }),
  closed: (r, { c, t, where }) => ({
    line: <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{r.number ? t("requests.closedNotPlanned", { number: r.number }) : t("requests.draftDiscarded")}{where}</Text>,
    actions: r.url ? [<Btn key="open" kind="quiet" label={t("requests.open")} a11y={t("requests.openA11y", { number: r.number ?? "" })} onPress={() => open(r.url!)} />] : [],
  }),
  failed: (r, { t, p }) => {
    // Clear and Retry both act on the newest attempt: while either runs, neither can start.
    const working = p.busy === `${r.id}:retry` || p.busy === `${r.id}:clear`;
    return {
      line: <InlineError text={r.error ?? t("requests.row.fileFailed")} />,
      actions: [
        <Btn key="clear" kind="quiet" label={p.busy === `${r.id}:clear` ? t("requests.row.clearing") : t("requests.row.clear")} a11y={t("requests.row.clearA11y")} disabled={working} onPress={() => p.onClear(r)} />,
        <Btn key="edit" kind="quiet" label={t("requests.edit")} a11y={t("requests.editA11y")} onPress={() => p.onEdit(r)} />,
        <Btn key="retry" kind="secondary" label={p.busy === `${r.id}:retry` ? t("requests.row.retrying") : t("common.retry")} a11y={t("requests.row.retryA11y")} disabled={working} onPress={() => p.onRetry(r)} />,
      ],
    };
  },
};

function RequestsListBody(p: {
  rows: RequestRow[]; feed: FeedGateState; busy: string | null; refreshing: boolean; canChange: boolean; now: number;
  onPreview(r: RequestRow): void; onDiscard(r: RequestRow): void;
  submittedOpen: boolean; onToggleSubmitted(): void; page: number; onPage(page: number): void; onRefresh(): void;
  onChange(r: RequestRow): void; onCloseIssue(r: RequestRow): void; onRetry(r: RequestRow): void; onClear(r: RequestRow): void; onEdit(r: RequestRow): void; onSetType(r: RequestRow): void;
}) {
  const t = useT();
  const { c, compact } = useUi();
  if (!p.rows.length && p.feed.state !== "data") return <FeedGate gate={p.feed} what={t("requests.feed.what")} skeleton={<Skeleton h={56} />} />;
  if (!p.rows.length) return <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("requests.list.empty")}</Text>;
  const { attention, submitted } = partitionRequests(p.rows);
  const paged = paginate(submitted, p.page, SUBMITTED_PAGE_SIZE);
  return (
    <View style={{ gap: space[3] }}>
      {attention.length ? (
        <View style={{ gap: space[2] }}>
          {attention.map((r) => (
            <RequestRowCard key={r.id} row={r} busy={p.busy} canChange={p.canChange} now={p.now} onPreview={p.onPreview} onDiscard={p.onDiscard}
              onChange={p.onChange} onCloseIssue={p.onCloseIssue} onRetry={p.onRetry} onClear={p.onClear} onEdit={p.onEdit} onSetType={p.onSetType} />
          ))}
        </View>
      ) : (
        <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("requests.list.nothingWaiting")}</Text>
      )}
      {submitted.length ? (
        <View style={{ gap: space[2], ...(attention.length ? { borderTopWidth: 1, borderTopColor: c.border, paddingTop: space[2] + optical } : {}) }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
            <Press accessibilityRole="button" accessibilityState={{ expanded: p.submittedOpen }} aria-expanded={p.submittedOpen}
              accessibilityLabel={t("requests.list.submittedA11y", { count: submitted.length })} onPress={p.onToggleSubmitted}
              style={{
                flex: 1, flexDirection: "row", alignItems: "center", gap: space[1] + optical, minHeight: compact ? 44 : 32, paddingHorizontal: space[2], borderRadius: radius.control,
              }}>
              <Icon name={p.submittedOpen ? "ChevronDown" : "ChevronRight"} size={14} color={c.foregroundMuted} />
              <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{t("requests.list.submitted")}</Text>
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{submitted.length}</Text>
            </Press>
            <IconButton icon="RefreshCw" label={t("requests.list.refresh")} busy={p.refreshing} onPress={p.onRefresh} />
          </View>
          {p.submittedOpen ? (
            <View style={{ gap: space[2] }}>
              {paged.items.map((r) => (
                <RequestRowCard key={r.id} row={r} busy={p.busy} canChange={p.canChange} now={p.now} onPreview={p.onPreview} onDiscard={p.onDiscard}
                  onChange={p.onChange} onCloseIssue={p.onCloseIssue} onRetry={p.onRetry} onClear={p.onClear} onEdit={p.onEdit} onSetType={p.onSetType} />
              ))}
              {paged.totalPages > 1 ? (
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingTop: space[1] }}>
                  <Btn kind="quiet" icon="ChevronLeft" label={t("requests.list.previous")} a11y={t("requests.list.previousA11y")}
                    disabled={!paged.hasPrev} onPress={() => p.onPage(paged.page - 1)} />
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>
                    {paged.page} / {paged.totalPages}
                  </Text>
                  <Btn kind="quiet" iconRight="ChevronRight" label={t("requests.list.next")} a11y={t("requests.list.nextA11y")}
                    disabled={!paged.hasNext} onPress={() => p.onPage(paged.page + 1)} />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
