// The follow-up actions of the board: each runs `apm-flow follow-up` in the repository's checkout. The board keeps no follow-up
// record of its own. `add`, `schedule`, `edit` and `report` pass `--json` and return concise messages so raw CLI text never leaves
// the server. A refusal of the command (for example an older kit with no `follow-up edit`) rejects, and the view shows it.
import { followUpId, followUpRecordSchema, type FollowUpEditInput } from "../shared/follow-up-panel.ts";
import { followUpMissingGet, followUpMissingAnswer, missingAnswer, type MissingAnswer } from "../shared/follow-up-missing-rpc.ts";

export function followUpMissingArgs(input: MissingAnswer) {
  const answer = missingAnswer.parse(input);
  const flags = "allow" in answer ? answer.allow.flatMap((key) => ["--allow", key]) : ["--ignore", answer.ignore];
  return ["follow-up", "missing", answer.id, ...flags, "--json"];
}

// The argument list of `follow-up edit`: every field of the sheet, so an empty one clears the stored value (the CLI keeps a field
// that no flag names).
export function followUpEditArgs(id: string, f: FollowUpEditInput): string[] {
  return [
    "follow-up", "edit", id,
    "--title", f.title.trim(),
    "--question", f.question.trim(),
    ...(f.subject !== null ? ["--subject", String(f.subject)] : ["--no-subject"]),
    ...(f.hints.length ? f.hints.flatMap((h) => ["--hint", h.trim()]) : ["--clear-hints"]),
    ...(f.until !== null ? ["--until", f.until] : ["--no-until"]),
    "--json",
  ];
}

// What a kit with no `follow-up edit` prints for the edit args: the usage line (exit 2 keeps only its first line), or an unknown
// flag error for a clear flag that its table lacks.
const oldKitRefusal = (e: unknown): boolean => /^Usage:|unknown flag .*--(no-subject|clear-hints|no-until)/.test(e instanceof Error ? e.message : String(e));

type Io = {
  missing?(repo: string, args: string[]): Promise<unknown>;
  // `follow-up show <id> --json`, read only.
  show(repo: string, id: string): Promise<unknown>;
  // One write command in the repository's checkout; resolves with its stdout.
  run(repo: string, args: string[]): Promise<string>;
};

export function followUpActions(io: Io) {
  return {
    async followUpMissingGet(repo: string, id: string) {
      const result = followUpMissingGet.output.parse(await io.missing?.(repo, ["follow-up", "missing", followUpId.parse(id), "--json"]));
      if (result.followUp !== id) throw new Error("Wrong follow-up ID.");
      return result;
    },
    async followUpMissingAnswer(input: MissingAnswer) {
      const result = followUpMissingAnswer.output.parse(JSON.parse(await io.run(input.repo, followUpMissingArgs(input))));
      if (result.followUp !== input.id) throw new Error("Wrong follow-up ID.");
      return result;
    },
    // With `try`, one trial run is queued after the add; a refusal (a pause, no quota) keeps the record and says why in `trial`.
    async followUpAdd(repo: string, input: { title: string; question: string; subject?: number; at?: string; days?: string; try?: boolean }) {
      const args = [
        "follow-up", "add",
        "--title", input.title.trim(),
        "--question", input.question.trim(),
        ...(input.subject !== undefined ? ["--subject", String(input.subject)] : []),
        ...(input.at !== undefined ? ["--at", input.at] : []),
        ...(input.days !== undefined ? ["--days", input.days] : []),
        ...(input.try ? ["--try"] : []),
        "--json",
      ];
      const out = await io.run(repo, args);
      const parsed = JSON.parse(out) as { id?: unknown; trial?: { queued?: unknown; why?: unknown } };
      if (typeof parsed?.id !== "string" || !/^fu-\d+$/.test(parsed.id)) throw new Error("apm-flow follow-up add returned no follow-up id.");
      if (!input.try) return { ok: true as const, id: parsed.id, message: `Added ${parsed.id}.` };
      const queued = parsed.trial?.queued === true;
      const why = typeof parsed.trial?.why === "string" ? parsed.trial.why : undefined;
      return { ok: true as const, id: parsed.id, message: queued ? `Added ${parsed.id} and queued a report run.` : `Added ${parsed.id}. Queued nothing: ${why ?? "no reason given"}`, trial: { queued, ...(why ? { why } : {}) } };
    },
    async followUpSchedule(repo: string, id: string, change: { at: string; days: string } | { on: boolean }) {
      const args = "on" in change
        ? ["follow-up", "schedule", id, change.on ? "--on" : "--off", "--json"]
        : ["follow-up", "schedule", id, "--at", change.at, "--days", change.days, "--json"];
      const out = await io.run(repo, args);
      JSON.parse(out);
      const message = "on" in change
        ? `Turned schedule ${change.on ? "on" : "off"} for ${id}.`
        : `Updated schedule for ${id}.`;
      return { ok: true as const, message };
    },
    async followUpGet(repo: string, id: string) {
      return followUpRecordSchema.parse(await io.show(repo, id));
    },
    async followUpEdit(repo: string, id: string, input: FollowUpEditInput) {
      try {
        JSON.parse(await io.run(repo, followUpEditArgs(id, input)));
      } catch (e) {
        throw oldKitRefusal(e) ? new Error("This apm-flow has no follow-up edit. Update apm-flow.") : e;
      }
      return { ok: true as const, message: `Updated ${id}.` };
    },
    // `report` queues one run. A refusal of the engine (a job or a live run for the item exists) is no error: `queued` is false.
    // With `tryNow` (an item with no report yet) it runs `follow-up try`, which also applies the quota rules of a scheduled run.
    async followUpReport(repo: string, id: string, tryNow?: boolean) {
      const out = await io.run(repo, ["follow-up", tryNow ? "try" : "report", id, "--json"]);
      const parsed = JSON.parse(out) as { queued: boolean; why?: string };
      // The JSON is pretty-printed over several lines, so the message comes from the parsed answer, not the last line.
      const message = parsed.queued ? `Queued a report run for ${id}.` : (parsed.why ?? `Queued nothing for ${id}.`);
      return { ok: true as const, message, queued: parsed.queued, ...(parsed.why ? { why: parsed.why } : {}) };
    },
  };
}
