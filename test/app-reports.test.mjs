// Each app's own hook wrapper, signed in: after a Venom task read and after a
// file edit (in that app's payload format), Venom gets the report with the
// app's agent slug, and its answer reaches the agent in the app's reply
// format. A local fake server stands in for Venom.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TASK = "a".repeat(32);
const NOTICE = "Another session of yours took the API part of web-3.";
const WARNING = "That file is in the part of web-3 another session of yours took.";
const reply = JSON.stringify({ task: { id: TASK, ref: "web-3", title: "API", status: "in_progress", version: 7 }, active_work: [] });
// Edit content that quotes a "path" key must not count as a second path.
const content = 'config = {"path": "/elsewhere"}';

function sh(args, input, env) {
  return new Promise((done) => {
    const child = spawn("sh", args, { env: { PATH: process.env.PATH, ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out: out.trim() }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

// What each app's wrapper is run with, its payloads, and where the text lands.
const additional = (out) => JSON.parse(out).hookSpecificOutput.additionalContext;
const APPS = {
  cursor: {
    run: ["cursor/hooks/cursor-hook.sh", "post-tool"],
    read: { conversation_id: "c1", tool_name: "MCP:read_task", tool_input: { task: "web-3" }, tool_output: reply },
    edit: { conversation_id: "c1", tool_name: "Write", tool_input: { file_path: "/repo/src/api.ts", content }, tool_output: "ok" },
    text: (out) => JSON.parse(out).additional_context,
  },
  gemini: {
    run: ["gemini/hooks/gemini-hook.sh", "post-tool"],
    read: { session_id: "g1", hook_event_name: "AfterTool", tool_name: "mcp_venom_read_task", tool_input: {}, tool_response: { llmContent: reply, returnDisplay: reply } },
    edit: { session_id: "g1", hook_event_name: "AfterTool", tool_name: "replace", tool_input: { file_path: "/repo/src/api.ts", new_string: content }, tool_response: { llmContent: "ok" } },
    text: additional,
  },
  copilot: {
    run: ["copilot/hooks/venom-copilot.sh", "post-tool"],
    read: { sessionId: "p1", timestamp: 1, toolName: "venom-read_task", toolArgs: "{}", toolResult: { resultType: "success", textResultForLlm: reply } },
    // Copilot passes the arguments as a JSON string.
    edit: { sessionId: "p1", timestamp: 2, toolName: "edit", toolArgs: JSON.stringify({ path: "/repo/src/api.ts", new_str: content }), toolResult: { resultType: "success", textResultForLlm: "ok" } },
    text: (out) => JSON.parse(out).additionalContext,
  },
  devin: {
    run: ["devin/hooks/devin-hook.sh", "post-tool"],
    read: { session_id: "d1", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: { success: true, output: reply } },
    edit: { session_id: "d1", tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Update File: /repo/src/api.ts\n@@\n-a\n+b\n*** End Patch" }, tool_response: { success: true, output: "ok" } },
    text: additional,
  },
  droid: {
    run: ["droid/hooks/context.sh", "PostToolUse"],
    read: { session_id: "f1", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: reply },
    edit: { session_id: "f1", tool_name: "Create", tool_input: { file_path: "/repo/src/api.ts", content }, tool_response: "ok" },
    text: additional,
  },
  grok: {
    run: ["grok/hooks/venom-grok.sh", "tool"],
    read: { sessionId: "x1", toolName: "venom__read_task", toolInput: {}, toolResult: reply },
    edit: { sessionId: "x1", toolName: "write_file", toolInput: { path: "/repo/src/api.ts", content }, toolResult: { type: "WriteFile" } },
    text: additional,
  },
  junie: {
    run: ["junie/hooks/junie-hook.sh", "post-tool"],
    read: { hook_event_name: "PostToolUse", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: { output: reply } },
    edit: { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "/repo/src/api.ts", new_string: content }, tool_response: { output: "ok", filePath: "/repo/src/api.ts" } },
    text: additional,
  },
  qwen: {
    run: ["qwen/hooks/venom-qwen.sh", "post-tool", "context", "PostToolUse"],
    read: { session_id: "q1", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: reply },
    edit: { session_id: "q1", tool_name: "write_file", tool_input: { file_path: "/repo/src/api.ts", content }, tool_response: "ok" },
    text: additional,
  },
  vibe: {
    run: ["vibe/hooks/vibe-context.sh", "post-tool"],
    read: { session_id: "v1", tool_name: "mcp_venom.read_task", tool_input: {}, tool_status: "success", tool_output: { text: reply } },
    edit: { session_id: "v1", tool_name: "search_replace", tool_input: { file_path: "/repo/src/api.ts", content }, tool_status: "success", tool_output: { ok: true } },
    text: (out) => JSON.parse(out).hook_specific_output.additional_context,
  },
  muse: {
    run: ["muse/hooks/post-tool.sh"],
    read: { session_id: "m1", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: reply },
    edit: { session_id: "m1", tool_name: "Write", tool_input: { file_path: "/repo/src/api.ts", content }, tool_response: "ok" },
    text: additional,
  },
  openhands: {
    run: ["openhands/hooks/venom-openhands.sh", "post-tool"],
    read: { event_type: "PostToolUse", session_id: "o1", tool_name: "read_task", tool_input: {}, tool_response: { content: reply } },
    edit: { event_type: "PostToolUse", session_id: "o1", tool_name: "file_editor", tool_input: { command: "create", path: "/repo/src/api.ts", file_text: content }, tool_response: { content: "ok" } },
    // OpenHands never shows PostToolUse output: the reports run in the background.
    background: true,
    text: (out) => JSON.parse(out).additionalContext,
  },
  auggie: {
    run: ["auggie/hooks/post-tool.sh"],
    read: { conversation_id: "a1", tool_name: "read_task_venom", tool_input: {}, tool_output: reply, is_mcp_tool: true },
    edit: { conversation_id: "a1", tool_name: "edit", tool_input: { path: "/repo/src/api.ts", new_str: content }, tool_output: "ok" },
    text: additional,
  },
  crush: {
    run: ["crush/hooks/crush-hook.sh", "post-tool"],
    read: { session_id: "r1", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: reply },
    edit: { session_id: "r1", tool_name: "edit", tool_input: { file_path: "/repo/src/api.ts", new_string: content }, tool_response: "ok" },
    text: (out) => JSON.parse(out).context,
  },
  cline: {
    run: ["cline/hooks/PostToolUse"],
    // The VS Code extension calls MCP tools through use_mcp_tool.
    read: { taskId: "l1", postToolUse: { toolName: "use_mcp_tool", parameters: { server_name: "venom", tool_name: "read_task", arguments: "{}" }, result: reply, success: true } },
    edit: { taskId: "l1", postToolUse: { toolName: "write_to_file", parameters: { path: "/repo/src/api.ts", content }, result: "ok", success: true } },
    text: (out) => JSON.parse(out).contextModification,
  },
  kiro: {
    run: ["kiro/hooks/venom-hook.sh", "post-tool"],
    env: { VENOM_HOOK_FORMAT: "text" },
    read: { session_id: "k1", tool_name: "@venom/read_task", tool_input: {}, tool_response: reply },
    // The file-edit hook runs only on Kiro's write tools, and says so.
    edit: { session_id: "k1", tool_name: "fs_write", tool_input: { path: "/repo/src/api.ts", content }, tool_response: "ok" },
    editEnv: { VENOM_HOOK_EDIT: "1" },
    text: (out) => out,
  },
};

async function withVenom(fn) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const form = Object.fromEntries(new URLSearchParams(body));
      // Reports only (Grok's first tool call also starts the session).
      if (form.event === "PostToolUse") requests.push(form);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(form.file ? WARNING : form.task_id ? NOTICE : "");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const tmp = mkdtempSync(join(tmpdir(), "venom-app-reports-"));
  const conf = join(tmp, "conf");
  mkdirSync(conf, { recursive: true, mode: 0o700 });
  writeFileSync(join(conf, "hooks-token"), `token=vhk_t\nserver=http://127.0.0.1:${server.address().port}\n`, { mode: 0o600 });
  try {
    await fn({ requests, tmp, env: { TMPDIR: tmp, VENOM_HOOK_CONFIG: conf } });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
}

const until = async (check) => {
  for (let i = 0; i < 60 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
};

for (const [app, spec] of Object.entries(APPS)) {
  test(`${app}: a task read and a file edit reach Venom, and its answers reach the agent`, () =>
    withVenom(async ({ requests, env }) => {
      const args = [join(root, spec.run[0]), ...spec.run.slice(1)];
      const read = await sh(args, spec.read, { ...env, ...spec.env });
      assert.equal(read.code, 0);
      if (spec.background) {
        assert.equal(read.out, "");
        await until(() => requests.length >= 1);
        assert.equal(requests[0].agent, app);
        assert.equal(requests[0].task_id, TASK);
        const edit = await sh(args, spec.edit, env);
        assert.equal(edit.out, "");
        await until(() => requests.length >= 2);
        assert.equal(requests[1].file, "/repo/src/api.ts");
        return;
      }
      assert.ok(spec.text(read.out).includes(NOTICE), read.out);
      assert.equal(requests.length, 1, "one report for the read");
      assert.equal(requests[0].agent, app);
      assert.equal(requests[0].task_id, TASK);
      assert.match(requests[0].tool, /read_task/);

      const edit = await sh(args, spec.edit, { ...env, ...spec.env, ...spec.editEnv });
      assert.equal(edit.code, 0);
      assert.ok(spec.text(edit.out).includes(WARNING), edit.out);
      assert.deepEqual(requests.slice(1).map((f) => f.file), ["/repo/src/api.ts"]);
      assert.equal(requests[1].agent, app);
    }));
}

test("cline: another MCP server's read_task reports nothing", () =>
  withVenom(async ({ requests, env }) => {
    const payload = { taskId: "l2", postToolUse: { toolName: "use_mcp_tool", parameters: { server_name: "jira", tool_name: "read_task", arguments: "{}" }, result: reply, success: true } };
    const out = await sh([join(root, "cline/hooks/PostToolUse")], payload, env);
    assert.equal(out.out, JSON.stringify({ cancel: false }));
    assert.equal(requests.length, 0);
  }));

test("kimi: the answers wait for the next prompt", () =>
  withVenom(async ({ requests, env }) => {
    const hook = join(root, "kimi/hooks/kimi-hook.sh");
    await sh([hook, "PostToolUse"], { session_id: "k2", tool_name: "mcp__venom__read_task", tool_input: {}, tool_output: reply }, env);
    await sh([hook, "PostToolUse"], { session_id: "k2", tool_name: "StrReplaceFile", tool_input: { file_path: "/repo/src/api.ts" }, tool_output: "ok" }, env);
    // In the background: the tool doesn't wait; the answers queue for the next prompt.
    await until(() => requests.length >= 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(requests.map((f) => [f.agent, f.task_id ?? f.file]).sort(), [["kimi", "/repo/src/api.ts"], ["kimi", TASK]]);
    const prompt = await sh([hook, "UserPromptSubmit"], { session_id: "k2" }, env);
    assert.ok(prompt.out.includes(NOTICE) && prompt.out.includes(WARNING), prompt.out);
  }));

test("antigravity: an edit's answer comes before the next model call; reads have no result to report", () =>
  withVenom(async ({ requests, env }) => {
    const hook = join(root, "antigravity/hooks/antigravity-hook.sh");
    const call = (name, args) => ({ conversationId: "ag1", toolCall: { id: "t1", name, args }, hookEventName: "PostToolUse" });
    await sh([hook, "post-tool"], call("write_to_file", { TargetFile: "/repo/src/api.ts", CodeContent: content }), env);
    await sh([hook, "post-tool"], call("replace_file_content", { TargetFile: "/repo/src/b.ts" }), env);
    assert.deepEqual(requests.map((f) => [f.agent, f.file]), [["antigravity", "/repo/src/api.ts"], ["antigravity", "/repo/src/b.ts"]]);
    const next = await sh([hook, "pre-invocation"], { conversationId: "ag1" }, env);
    assert.equal(JSON.parse(next.out).injectSteps[0].ephemeralMessage, `${WARNING}\n\n${WARNING}`);
  }));

test("every shell package's script names its own app as the agent", () => {
  const changed = JSON.parse(readFileSync(join(root, "hooks-changed.json"), "utf8")).apps;
  for (const app of [...Object.keys(APPS), "kimi", "antigravity"]) {
    const script = readFileSync(join(root, app, "hooks/venom-hook.sh"), "utf8");
    assert.match(script, new RegExp(`^AGENT="${app}"$`, "m"), app);
    assert.ok(changed[app], `${app} in hooks-changed.json`);
  }
});
