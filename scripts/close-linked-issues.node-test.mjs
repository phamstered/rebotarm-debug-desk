import assert from "node:assert/strict";
import test from "node:test";
import { reconcile } from "./close-linked-issues.mjs";

const before = "2026-12-16T16:59:00Z";
const after = "2026-12-16T17:01:00Z";

function issue(number, overrides = {}) {
  return {
    id: `I_${number}`, number, state: "OPEN", repository: { id: "R_1" },
    timelineItems: { nodes: [] }, ...overrides,
  };
}

function fixture(nodes = [issue(432)], overrides = {}, onClose) {
  const pullRequest = {
    mergedAt: "2026-12-16T17:00:00Z", baseRefName: "trunk", lastEditedAt: null,
    closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes },
    ...overrides,
  };
  const closed = [];
  function graphql(query, variables) {
    if (query.includes("userContentEdits")) {
      return { repository: { pullRequest: { userContentEdits: pullRequest.userContentEdits } } };
    }
    if (!query.includes("mutation")) {
      assert.deepEqual(variables, { owner: "owner", repo: "repo", number: 434 });
      assert.match(query, /closingIssuesReferences/);
      assert.match(query, /excludeUserLinked: true/);
      assert.match(query, /REOPENED_EVENT/);
      return { repository: { id: "R_1", defaultBranchRef: { name: "trunk" }, pullRequest } };
    }
    assert.match(query, /closeIssue/);
    assert.match(query, /stateReason:\s*COMPLETED/);
    closed.push(variables.id);
    if (onClose) return onClose();
    nodes.find(node => node.id === variables.id).state = "CLOSED";
    return { closeIssue: { issue: { state: "CLOSED" } } };
  }
  return { closed, pullRequest, run: () => reconcile("owner/repo", "434", graphql) };
}

test("only open local closing references are closed, once across reruns", () => {
  const { run, closed } = fixture([
    issue(430), issue(431, { state: "CLOSED" }), issue(432, { repository: { id: "R_2" } }),
    issue(433, { timelineItems: { nodes: [{ createdAt: before }] } }),
    issue(435, { timelineItems: { nodes: [{ createdAt: after }] } }),
  ], { lastEditedAt: before });
  run();
  assert.deepEqual(closed, ["I_430", "I_433"]);
  run();
  assert.deepEqual(closed, ["I_430", "I_433"]);
});

for (const [reason, overrides] of [
  ["unmerged PR", { mergedAt: null }],
  ["non-default base", { baseRefName: "main" }],
  ["PR edited after merge without available history", { lastEditedAt: after }],
]) {
  test(`no mutation for ${reason}`, () => {
    const { run, closed } = fixture([issue(432)], overrides);
    run();
    assert.deepEqual(closed, []);
  });
}

test("after edits, only links verified in the last pre-merge version qualify", () => {
  const { run, closed } = fixture([issue(430), issue(432), issue(433)], {
    lastEditedAt: after,
    userContentEdits: { nodes: [
      { editedAt: after, diff: "Closes #430\nFixes #432\nCloses #433" },
      { editedAt: before, diff: "Closes #430\n\nSee #432\nCloses #4330" },
      { editedAt: "2026-12-16T16:58:00Z", diff: "Closes #433" },
    ] },
  });
  run();
  assert.deepEqual(closed, ["I_430"]);
});

test("ordinary mentions without closing links are ignored", () => {
  const { run, closed } = fixture([], { body: "See #432" });
  run();
  assert.deepEqual(closed, []);
});

test("incomplete closing references fail before any mutation", () => {
  const { pullRequest, run, closed } = fixture();
  pullRequest.closingIssuesReferences.pageInfo.hasNextPage = true;
  assert.throws(run);
  assert.deepEqual(closed, []);
});

test("invalid PR numbers fail before calling GitHub", () => {
  let requests = 0;
  for (const number of ["", "0", "-1", "3.14", "434&other=123", "9007199254740992"]) {
    assert.throws(() => reconcile("owner/repo", number, () => { requests++; }));
  }
  assert.equal(requests, 0);
});

test("API failures and unconfirmed closure fail the run", () => {
  for (const close of [
    () => { throw new Error("permission denied"); },
    () => ({ closeIssue: { issue: { state: "OPEN" } } }),
  ]) {
    const { run, closed } = fixture([issue(432)], {}, close);
    assert.throws(run);
    assert.deepEqual(closed, ["I_432"]);
  }
});
