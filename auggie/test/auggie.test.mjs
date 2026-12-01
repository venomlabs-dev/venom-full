import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import venom from "../extensions/venom.js";

const root = new URL("..", import.meta.url).pathname;
const shared = JSON.parse(readFileSync(join(root, "../shared/guidance.json"), "utf8"));
const json = (f) => JSON.parse(readFileSync(join(root, f), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "venom-auggie-"));

// A PostToolUse payload in the shape Auggie documents (docs.augmentcode.com/cli/hooks).
const payload = (command, id = "conv-1", tool = "bash") =>
  JSON.stringify({
    hook_event_name: "PostToolUse",
    hook_type: "PostToolUse",
    cwd: "/work/app",
    conversation_id: id,
    workspace_roots: ["/work/app"],
    tool_name: tool,
    tool_input: { command },
    is_mcp_tool: false,
    tool_output: "ok",
    tool_result: [{ type: "text", text: "ok" }],
    tool_is_error: false,
  });
const run = (input) =>
  spawnSync("sh", [join(root, "hooks/post-tool.sh")], {
    input,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmp, VENOM_HOOK_CONFIG: join(tmp, "conf") },
  });
const note = (what) => shared.milestone.replace("{what}", what);
const out = (text) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } }) + "\n";

test("the plugin registers one PostToolUse hook on bash, file edits and Venom tools, command type, plugin-root path", () => {
  const hooks = json("hooks/hooks.json").hooks;
  assert.deepEqual(Object.keys(hooks), ["PostToolUse"]);
  const [group] = hooks.PostToolUse;
  for (const tool of ["bash", "edit", "write", "read_task_venom", "append_task_log_venom"]) {
    assert.match(tool, new RegExp(`^(?:${group.matcher})$`), tool);
  }
  assert.doesNotMatch("view", new RegExp(`^(?:${group.matcher})$`));
  assert.equal(group.hooks.length, 1);
  assert.equal(group.hooks[0].type, "command");
  assert.deepEqual(group.hooks[0].args, ["${AUGMENT_PLUGIN_ROOT}/hooks/post-tool.sh"]);
  assert.ok(statSync(join(root, "hooks/post-tool.sh")).mode & 0o100);
});

// Auggie 1.2.2's plugin loader reads .augment-plugin/plugin.json, .mcp.json,
// skills/, rules/ and hooks/hooks.json from one plugin folder, so Venom Full
// is one plugin: `/mcp` lists venom-full@venom-full/venom and get_commands
// lists skill:venom from it.
test("Venom Full for Auggie is one plugin: server, skill, rule and hooks", () => {
  assert.equal(json(".augment-plugin/plugin.json").name, "venom-full");
  for (const [file, source] of [[".augment-plugin/marketplace.json", "./"], ["../.augment-plugin/marketplace.json", "./auggie"]]) {
    const { name, plugins } = json(file);
    assert.equal(name, "venom-full", file);
    assert.deepEqual(plugins.map((p) => [p.name, p.source]), [["venom-full", source]], file);
  }
  assert.deepEqual(json(".mcp.json"), { mcpServers: { venom: { type: "http", url: "https://mcp.venomlabs.dev" } } });
  // The skill is the one every package ships (scripts/sync-skill.mjs).
  const skill = (dir) => readFileSync(join(root, dir, "skills/venom/SKILL.md"), "utf8");
  assert.equal(skill("."), skill("../copilot"));
  // Auggie's rule types are always_apply, agent_requested and manual.
  const rule = readFileSync(join(root, "rules/venom.md"), "utf8");
  assert.match(rule, /^---\ntype: always_apply\ndescription: .+\n---\n\n# Venom\n/);
  // `auggie install` of this folder loads the extension only, not the skill a second time.
  assert.deepEqual(json("package.json").pi, { extensions: ["./extensions/venom.js"] });
});

test("guidance.json is the shared one", () => {
  assert.deepEqual(json("guidance.json"), shared);
});

test("a milestone becomes additionalContext, once per five minutes", () => {
  const first = run(payload("git commit -m 'add login'", "m1"));
  assert.equal(first.status, 0);
  assert.equal(first.stdout, out(note("you committed")));
  assert.doesNotThrow(() => JSON.parse(first.stdout));
  assert.equal(run(payload("git commit -m again", "m1")).stdout, "");
  assert.equal(run(payload("gh pr create --fill", "m1")).stdout, out(note("you opened a pull request")));
});

test("a non-milestone prints nothing and exits 0", () => {
  for (const command of ["git status", "npm test", "echo git push", 'git log --grep="git push"']) {
    const r = run(payload(command, "n1"));
    assert.equal(r.status, 0, command);
    assert.equal(r.stdout, "", command);
  }
  assert.equal(run("").status, 0);
  assert.equal(run("not json").stdout, "");
});

test("the unused stop and log-clearing paths stay silent", () => {
  // Auggie cannot show a Stop hook's output to the model, so none is wired.
  assert.equal(run(payload("gh pr merge 3 --squash", "s1")).stdout, out(note("you merged a pull request")));
  const clear = run(payload("echo append_task_log", "s1"));
  assert.equal(clear.status, 0);
  assert.equal(clear.stdout, "");
});

// The extension: session start, subagent, compaction.
function setup(signedIn = async () => "") {
  const handlers = {};
  const sent = [];
  venom({ on: (n, f) => (handlers[n] = f), sendMessage: (m, o) => sent.push([m, o]) }, signedIn);
  return { h: handlers, sent };
}

test("extension: session start said once, on the first prompt", () => {
  const { h } = setup();
  h.session_start({ reason: "startup" });
  assert.deepEqual(h.before_agent_start({}, { role: "parent" }), {
    message: { customType: "venom", content: shared.session_start, display: false },
  });
  assert.equal(h.before_agent_start({}, { role: "parent" }), undefined);
  h.session_start({ reason: "resume" });
  assert.equal(h.before_agent_start({}, { role: "parent" }), undefined);
});

test("extension: a subagent gets the subagent text", () => {
  const { h } = setup();
  h.session_start({ reason: "startup" });
  assert.equal(h.before_agent_start({}, { role: "subagent" }).message.content, shared.subagent);
});

test("extension: compaction queues the re-read note for the next prompt", () => {
  const { h, sent } = setup();
  h.session_compact({});
  assert.deepEqual(sent, [
    [{ customType: "venom", content: shared.compacted, display: false }, { deliverAs: "nextTurn" }],
  ]);
});

test("extension: signed in, the server's text with projects and mentions replaces the fixed text", async () => {
  const asked = [];
  const { h } = setup(async (session) => (asked.push(session), "Venom projects in Acme you can find work in:\n- Web (web)"));
  h.session_start({ reason: "startup", sessionId: "a1" });
  await new Promise((r) => setImmediate(r));
  const out = h.before_agent_start({ messageType: "user" }, {});
  assert.equal(out.message.content, "Venom projects in Acme you can find work in:\n- Web (web)");
  assert.deepEqual(asked, ["a1"]);
  assert.equal(h.before_agent_start({ messageType: "user" }, {}), undefined);
});

test("extension: a late answer comes with the next prompt; subagents get none", async () => {
  let answer;
  const { h } = setup(() => new Promise((r) => (answer = r)));
  h.session_start({ reason: "startup" });
  assert.equal(h.before_agent_start({ messageType: "user" }, {}).message.content, shared.session_start);
  answer("Late projects");
  await new Promise((r) => setImmediate(r));
  assert.equal(h.before_agent_start({ messageType: "user" }, {}).message.content, "Late projects");
  // Signed out and late: the fixed text isn't said twice, only the sign-in note.
  const out = setup(() => new Promise((r) => (answer = r)));
  out.h.session_start({ reason: "startup" });
  assert.equal(out.h.before_agent_start({ messageType: "user" }, {}).message.content, shared.session_start);
  answer(`${shared.session_start}\n\nHow to sign in`);
  await new Promise((r) => setImmediate(r));
  assert.equal(out.h.before_agent_start({ messageType: "user" }, {}).message.content, "How to sign in");
  const sub = setup(async () => "Projects");
  sub.h.session_start({ reason: "startup" });
  await new Promise((r) => setImmediate(r));
  assert.equal(sub.h.before_agent_start({ messageType: "user" }, { role: "subagent" }).message.content, shared.subagent);
});
