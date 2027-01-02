// Pure state and formatting helpers for InfoTip and IssueLink (client/kit.tsx).
import type { Translate } from "./i18n/index.ts";

export type InfoTipContent = {
  title: string;
  counts: string;
  source: string;
  window: string;
  denominator: string;
};

export type GenericInfoTipContent = {
  title: string;
  rows: readonly (readonly [term: string, value: string])[];
};

export type InfoTipData = InfoTipContent | GenericInfoTipContent;

export function infoTipRows(content: InfoTipData, t: Translate): readonly (readonly [string, string])[] {
  if ("rows" in content) return content.rows;
  return [
    [t("kit.tipCounts"), content.counts],
    [t("kit.tipSource"), content.source],
    [t("kit.tipWindow"), content.window],
    [t("kit.tipDenominator"), content.denominator],
  ];
}

type TipStore = {
  current(): string | null;
  open(id: string): void;
  close(id?: string): void;
  toggle(id: string): void;
  subscribe(listener: () => void): () => void;
};

// Holds at most one active info tip ID at a time so opening a second tip closes the first.
export function createTipStore(): TipStore {
  let active: string | null = null;
  const listeners = new Set<() => void>();
  const set = (next: string | null) => {
    if (active === next) return;
    active = next;
    for (const fn of [...listeners]) fn();
  };
  return {
    current: () => active,
    open: (id) => set(id),
    close: (id) => {
      if (id === undefined || active === id) set(null);
    },
    toggle: (id) => set(active === id ? null : id),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const tipStore = createTipStore();

const TIP_MAX_WIDTH = 280;
export const TIP_MARGIN = 12;

export function tipPanelWidth(windowWidth: number): number {
  return Math.min(TIP_MAX_WIDTH, Math.max(0, windowWidth - TIP_MARGIN * 2));
}

export function issueUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/issues/${number}`;
}

export function issueLinkLabel(number: number, title: string | null | undefined, t: Translate): string {
  const text = title?.trim() || t("kit.titleNotLoaded");
  return t("kit.issueLinkA11y", { number, title: text });
}
