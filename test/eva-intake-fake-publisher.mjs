// A scripted fake publisher for the intake journal tests. It keeps its issues in memory and makes no call of any kind.
// Each call takes the next fault of its plan, or "ok" when the plan is empty.
//   create faults: "ok", "timeout" (nothing lands, the call rejects), "lost-reply" (the issue lands, the call rejects),
//                  "late-land" (the call rejects, and the issue lands after the next findByKey answered: a broken contract),
//                  "crash" (nothing lands, onCrash runs, the call rejects), "crash-landed" (the issue lands, then the same).
//   find faults:   "ok", "fail" (the call rejects).
export function createFakePublisher({ create = [], find = [], onCrash = () => {}, onCreate = () => {} } = {}) {
  const issues = [];
  let late = null;
  const calls = { create: 0, find: 0 };
  const plans = { create: [...create], find: [...find] };
  const land = (draft) => {
    const issue = { number: issues.length + 1, key: draft.key };
    issues.push(issue);
    return issue;
  };
  return {
    issues,
    calls,
    count: (key) => issues.filter((i) => i.key === key).length,
    async findByKey(key) {
      calls.find++;
      if ((plans.find.shift() ?? "ok") === "fail") throw new Error("find failed");
      const hit = issues.find((i) => i.key === key);
      const answer = hit ? { issue: hit.number } : null;
      // A late-land issue shows up only after this lookup answered: it breaks the publisher contract on purpose.
      if (late) {
        land(late);
        late = null;
      }
      return answer;
    },
    async create(draft) {
      calls.create++;
      onCreate(draft);
      const fault = plans.create.shift() ?? "ok";
      if (fault === "timeout") throw new Error("timeout");
      if (fault === "late-land") {
        late = draft;
        throw new Error("timeout");
      }
      if (fault === "crash") {
        onCrash();
        throw new Error("crash");
      }
      const issue = land(draft);
      if (fault === "lost-reply") throw new Error("lost reply");
      if (fault === "crash-landed") {
        onCrash();
        throw new Error("crash");
      }
      return { issue: issue.number };
    },
  };
}
