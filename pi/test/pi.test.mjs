import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import venom, { milestone, reportTool, signedInText } from "../extensions/venom.js";

const g = JSON.parse(readFileSync(new URL("../guidance.json", import.meta.url), "utf8"));
const shared = JSON.parse(readFileSync(new URL("../../shared/guidance.json", import.meta.url), "utf8"));
const ctx = { sessionManager: { getSessionId: () => "s1" } };
const milestoneNote = (what) => `\n\n${shared.milestone.replace("{what}", what)}`;

function setup(signedIn = async () => "", report = async () => "") {
  const handlers = {};
  const sent = [];
  const reported = [];
  let now = 0;
  venom(
    { on: (n, f) => (handlers[n] = f), sendMessage: (m, o) => sent.push([m, o]) },
    () => now,
    signedIn,
    async (...args) => (reported.push(args), report(...args)),
  );
  return { h: handlers, sent, reported, tick: (ms) => (now += ms) };
}
const bash = (command, extra = {}) => ({
  toolName: "bash", input: { command }, content: [{ type: "text", text: "out" }], isError: false, ...extra,
});

test("guidance.json is the shared one", () => assert.deepEqual(g, shared));

test("milestones", () => {
  assert.equal(milestone("npm test && git push origin main"), "push");
  assert.equal(milestone("git push && gh pr merge 3 --squash"), "merge");
  assert.equal(milestone('git commit -m "then git push"'), "commit");
  assert.equal(milestone("git status"), null);
  assert.equal(milestone("echo git commit"), null);
  assert.equal(milestone("npx vercel --prod"), "deploy");
});

test("milestone rules: prefixes, gh -R, dry run, help, heredoc", () => {
  assert.equal(milestone("CI=1 git push"), "push");
  assert.equal(milestone("sudo git commit -m x"), "commit");
  assert.equal(milestone("if true; then git push; fi"), "push");
  assert.equal(milestone("{ git commit -m x; }"), "commit");
  assert.equal(milestone("! git push"), "push");
  assert.equal(milestone("gh -R org/repo pr merge 3"), "merge");
  assert.equal(milestone("gh --repo org/repo release create v1"), "release");
  assert.equal(milestone("git push --dry-run"), null);
  assert.equal(milestone("gh pr create --help"), null);
  assert.equal(milestone("cat <<EOF\ngit push\nEOF"), null);
  assert.equal(milestone("git commit -F - <<EOF\nmsg\nEOF"), "commit");
});

test("the stop question is dropped after 60 minutes", () => {
  const { h, tick } = setup();
  h.tool_result(bash("npm publish"), ctx);
  tick(61 * 60 * 1000);
  assert.equal(h.agent_before_settle({ entries: [] }, ctx), undefined);
  h.tool_result(bash("npm publish"), ctx);
  tick(59 * 60 * 1000);
  assert.equal(h.agent_before_settle({ entries: [] }, ctx).continue, true);
});

test("session start: said once, on the first prompt only", () => {
  const { h } = setup();
  h.session_start({ reason: "startup" });
  assert.deepEqual(h.before_agent_start({ messageType: "user" }), {
    message: { customType: "venom", content: shared.session_start, display: false },
  });
  assert.equal(h.before_agent_start({ messageType: "user" }), undefined);
  h.session_start({ reason: "resume" });
  assert.equal(h.before_agent_start({ messageType: "user" }), undefined);
});

test("milestone note is appended to the shell output, once per five minutes", () => {
  const { h, tick } = setup();
  const r = h.tool_result(bash("git commit -m x"), ctx);
  assert.deepEqual(r, { content: [{ type: "text", text: "out" }, { type: "text", text: milestoneNote("you committed") }] });
  assert.equal(h.tool_result(bash("git commit -m y"), ctx), undefined);
  tick(5 * 60 * 1000);
  assert.ok(h.tool_result(bash("git commit -m z"), ctx));
});

test("non-milestones and failed commands add nothing", () => {
  const { h } = setup();
  assert.equal(h.tool_result(bash("git status"), ctx), undefined);
  assert.equal(h.tool_result(bash("git push", { isError: true }), ctx), undefined);
  assert.equal(h.tool_result({ toolName: "read", input: { command: "git push" }, content: [] }, ctx), undefined);
});

test("compaction queues the compacted note for the next prompt", () => {
  const { h, sent } = setup();
  h.session_compact({});
  assert.deepEqual(sent, [[{ customType: "venom", content: shared.compacted, display: false }, { deliverAs: "nextTurn" }]]);
});

test("stop: asked once after a merge, then not again", () => {
  const { h, tick } = setup();
  h.tool_result(bash("gh pr merge 3"), ctx);
  const r = h.agent_before_settle({ entries: [] }, ctx);
  assert.deepEqual(r, {
    entries: [{ type: "custom_message", customType: "venom", content: shared.stop.replace("{what}", "you merged a pull request"), display: false }],
    continue: true,
  });
  assert.equal(h.agent_before_settle({ entries: [] }, ctx), undefined);
  tick(60 * 1000);
  h.tool_result(bash("gh pr merge 4"), ctx);
  assert.equal(h.agent_before_settle({ entries: [] }, ctx), undefined);
});

test("stop: a commit alone does not ask; a Venom log call clears it", async () => {
  const { h } = setup();
  h.tool_result(bash("git commit -m x"), ctx);
  assert.equal(h.agent_before_settle({ entries: [] }, ctx), undefined);
  h.tool_result(bash("npm publish"), ctx);
  assert.equal(await h.tool_result({ toolName: "mcp__venom__append_task_log", input: {}, content: [] }, ctx), undefined);
  assert.equal(h.agent_before_settle({ entries: [] }, ctx), undefined);
});

test("signed in: projects and mentions follow the session-start text", async () => {
  const asked = [];
  const { h } = setup(async (session) => (asked.push(session), "Venom projects in Acme you can find work in:\n- Web (web)"));
  h.session_start({ reason: "startup" }, ctx);
  await new Promise((r) => setImmediate(r));
  const out = h.before_agent_start({ messageType: "user" }, ctx);
  assert.equal(out.message.content, `${g.session_start}\n\nVenom projects in Acme you can find work in:\n- Web (web)`);
  assert.deepEqual(asked, ["s1"]);
  assert.equal(h.before_agent_start({ messageType: "user" }, ctx), undefined);
  // A resumed session already has it.
  h.session_start({ reason: "resume" }, ctx);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.before_agent_start({ messageType: "user" }, ctx), undefined);
  assert.equal(asked.length, 1);
});

test("signedInText runs the bundled script and returns what Venom sent", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(new URLSearchParams(body));
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Venom projects in Acme you can find work in:\n- Web (web)");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = mkdtempSync(join(tmpdir(), "venom-pi-"));
  const saved = { VENOM_HOOK_CONFIG: process.env.VENOM_HOOK_CONFIG, TMPDIR: process.env.TMPDIR };
  try {
    mkdirSync(join(tmp, "conf"), { mode: 0o700 });
    const url = `http://127.0.0.1:${server.address().port}`;
    writeFileSync(join(tmp, "conf", "hooks-token"), `token=vhk_t\nserver=${url}\norganization=Acme\n`, { mode: 0o600 });
    process.env.VENOM_HOOK_CONFIG = join(tmp, "conf");
    process.env.TMPDIR = tmp;
    assert.equal(await signedInText("s1", "pi"), "Venom projects in Acme you can find work in:\n- Web (web)");
    // The same script reports a file edit, as Pi, and returns Venom's answer.
    assert.equal(await reportTool("s1", "pi", "write", { path: "src/a.ts", content: "x" }, "ok"), "Venom projects in Acme you can find work in:\n- Web (web)");
    assert.equal(seen.at(-1).get("file"), "src/a.ts");
    assert.equal(seen.at(-1).get("agent"), "pi");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a task read and a file edit go to Venom; its answer is appended to the result", async () => {
  const reply = JSON.stringify({ task: { id: "a".repeat(32) } });
  const { h, reported } = setup(async () => "", async (_s, tool) => (tool === "edit" ? "In another session's part." : ""));
  const read = { toolName: "mcp__venom__read_task", input: { task: "web-3" }, content: [{ type: "text", text: reply }], isError: false };
  assert.equal(await h.tool_result(read, ctx), undefined);
  const edit = { toolName: "edit", input: { path: "src/a.ts" }, content: [{ type: "text", text: "ok" }], isError: false };
  assert.deepEqual(await h.tool_result(edit, ctx), { content: [{ type: "text", text: "ok" }, { type: "text", text: "\n\nIn another session's part." }] });
  assert.deepEqual(reported, [["s1", "mcp__venom__read_task", { task: "web-3" }, reply], ["s1", "edit", { path: "src/a.ts" }, "ok"]]);
  // A failed edit, or another tool, reports nothing.
  await h.tool_result({ ...edit, isError: true }, ctx);
  await h.tool_result({ toolName: "read", input: { path: "a" }, content: [] }, ctx);
  assert.equal(reported.length, 2);
});
