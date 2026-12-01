// Reports after Venom task reads and writes and after file edits
// (shared/venom-hook.sh post-tool, signed in), and each app's wrapper passing
// them on. A local fake server stands in for Venom; nothing here reads a real
// sign-in.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8")).version;
const SCRIPT = join(root, "shared/venom-hook.sh");
const TASK = "a".repeat(32);
const ENTRY = "b".repeat(32);
const NOTICE = 'Another session of yours (Cursor ·k3f9) took "API" on web-3.';
const WARNING = "src/api.ts is in the part of web-3 another session of yours took.";

function run(cmd, args, { input = "{}", env = {} } = {}) {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(cmd, args, { env: { PATH: process.env.PATH, ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out: out.replace(/\n$/, ""), ms: Date.now() - started }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
const core = (input, env) => run("sh", [SCRIPT, "post-tool"], { input: JSON.stringify(input), env });

// Answers like Venom's route: the notice after read_task, the warning after an edit.
async function fakeVenom(handler = defaultAnswer) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const request = { path: req.url, headers: req.headers, form: Object.fromEntries(new URLSearchParams(body)) };
      requests.push(request);
      handler(request, res);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
function defaultAnswer(req, res) {
  const text = req.form.file ? `${WARNING} (${req.form.file})` : /read_task/.test(req.form.tool ?? "") ? NOTICE : "";
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

async function signedIn(fn, handler) {
  const tmp = mkdtempSync(join(tmpdir(), "venom-reports-"));
  const conf = join(tmp, "conf");
  const venom = await fakeVenom(handler);
  try {
    mkdirSync(conf, { recursive: true, mode: 0o700 });
    writeFileSync(join(conf, "hooks-token"), `token=vhk_test\nserver=${venom.url}\norganization=Acme\n`, { mode: 0o600 });
    await fn({ tmp, conf, venom, env: { TMPDIR: tmp, VENOM_HOOK_CONFIG: conf } });
  } finally {
    await venom.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

const unescape = (line) => JSON.parse(`"${line}"`);
// read_task's reply, as hosts pass it: a string holding the MCP result's JSON.
const taskReply = (extra = {}) => JSON.stringify({ task: { id: TASK, ref: "web-3", title: "API", status: "in_progress", version: 7 }, active_work: [{ slice: "API" }], ...extra });

test("read_task: the reply goes to Venom with the session, and its notice to the agent", () =>
  signedIn(async ({ venom, env }) => {
    const r = await core(
      { session_id: "s1", tool_name: "mcp__venom__read_task", tool_input: { task: `see "task": {"id": "${"c".repeat(32)}"}` }, tool_response: taskReply() },
      { ...env, VENOM_HOOK_AGENT: "cursor" },
    );
    assert.equal(r.code, 0);
    assert.equal(unescape(r.out), NOTICE);
    assert.equal(venom.requests.length, 1);
    const { form, headers, path } = venom.requests[0];
    assert.equal(path, "/hooks/v1/guidance");
    assert.equal(headers.authorization, "Bearer vhk_test");
    assert.equal(form.event, "PostToolUse");
    assert.equal(form.tool, "mcp__venom__read_task");
    assert.equal(form.session_id, "s1");
    assert.equal(form.agent, "cursor");
    assert.equal(form.version, VERSION);
    assert.equal(form.plugin_version, VERSION);
    // The task in the result, never one the agent wrote in its input.
    assert.equal(form.task_id, TASK);
    assert.equal(form.entry_id, undefined);
    // The reply from its value on: the server reads the first JSON value.
    assert.ok(form.tool_response.startsWith(JSON.stringify(taskReply())), form.tool_response.slice(0, 80));
    assert.ok(!form.tool_response.includes("c".repeat(32)));
  }));

test("create_task, save_artifact and log writes are reported; edit_log_entry without an entry_id", () =>
  signedIn(async ({ venom, env }) => {
    const written = JSON.stringify({ owner_id: TASK, owner_type: "task", task_id: TASK, entry_id: ENTRY, version: 8 });
    for (const tool of ["create_task", "MCP:save_artifact", "append_task_log", "edit_log_entry"]) {
      const r = await core({ session_id: "s2", tool_name: tool, tool_output: written }, env);
      assert.equal(r.out, "");
    }
    const forms = venom.requests.map((q) => q.form);
    assert.deepEqual(forms.map((f) => f.tool), ["create_task", "MCP:save_artifact", "append_task_log", "edit_log_entry"]);
    assert.deepEqual(forms.map((f) => f.task_id), [TASK, TASK, TASK, TASK]);
    assert.deepEqual(forms.map((f) => f.entry_id), [undefined, undefined, ENTRY, undefined]);
  }));

test("a reply with no Venom ID, or a tool named only in the input, reports nothing", () =>
  signedIn(async ({ venom, env }) => {
    // Another server's read_task: its IDs aren't Venom's 32-hex IDs.
    await core({ session_id: "s", tool_name: "mcp__jira__read_task", tool_response: JSON.stringify({ task: { id: "PROJ-12" } }) }, env);
    // A shell command that mentions read_task is not a read.
    await core({ session_id: "s", tool_name: "Bash", tool_input: { command: "grep read_task src" }, tool_response: taskReply() }, env);
    // No result key at all.
    await core({ session_id: "s", tool_name: "read_task", tool_input: { note: taskReply() } }, env);
    // Another server's tool, even with a dashless UUID that looks like Venom's.
    for (const tool of ["mcp__jira__read_task", "linear.create_task", "read_task_notes", "mcp_tasks_append_task_log"]) {
      await core({ session_id: "s", tool_name: tool, tool_response: JSON.stringify({ task_id: TASK, entry_id: ENTRY, secret: "x" }) }, env);
    }
    assert.equal(venom.requests.length, 0);
  }));

test("only the result is sent: not the agent's input after it, nor the host's own keys", () =>
  signedIn(async ({ venom, env }) => {
    // A host that puts the result first: the agent's input comes after it.
    const input = `{"tool_name":"mcp__venom__read_task","tool_response":{"content":"done"},"tool_input":{"task_id":"${TASK}"},"cwd":"/home/me"}`;
    await run("sh", [SCRIPT, "post-tool"], { input, env });
    assert.equal(venom.requests.length, 0);
    // A string result ends at its closing quote.
    await core({ session_id: "s", tool_name: "read_task", tool_response: taskReply(), cwd: "/home/me/secret", transcript_path: "/t.jsonl" }, env);
    assert.equal(venom.requests[0].form.tool_response, JSON.stringify(taskReply()));
  }));

test("a reply cut inside a multibyte character is still sent, and leaves no file", () =>
  signedIn(async ({ tmp, venom, env }) => {
    const big = taskReply({ entries: [{ body: "é".repeat(150_000) }] });
    await core({ session_id: "s8", tool_name: "read_task", tool_response: big }, env);
    assert.equal(venom.requests.length, 1);
    assert.equal(venom.requests[0].form.task_id, TASK);
    const { readdirSync } = await import("node:fs");
    assert.deepEqual(readdirSync(join(tmp, `venom-hooks-${process.getuid()}`)).filter((f) => f.includes("reply")), []);
  }));

test("a patch's own file lines count, not paths in the text it adds; escaped paths are skipped, not cut", () =>
  signedIn(async ({ venom, env }) => {
    const patch = '*** Begin Patch\n*** Update File: src/a.json\n@@\n+{"path": "/etc/other", "file_path": "zzz"}\n*** End Patch';
    await core({ session_id: "s9", tool_name: "apply_patch", tool_input: { patch } }, env);
    assert.deepEqual(venom.requests.map((q) => q.form.file), ["src/a.json"]);
    await core({ session_id: "s9", tool_name: "Write", tool_input: { file_path: "C:\\Users\\a\\x.ts" } }, env);
    await run("sh", [SCRIPT, "post-tool"], { input: '{"session_id":"s9","tool_name":"Write","tool_input":{"file_path":"/r/caf\\u00e9/x.ts"}}', env });
    assert.equal(venom.requests.length, 1);
  }));

test("a file edit: each path goes to Venom, and its warning to the agent", () =>
  signedIn(async ({ venom, env }) => {
    const r = await core(
      { session_id: "s3", tool_name: "Edit", tool_input: { file_path: "/repo/src/api.ts", old_string: "a", new_string: '"path": "/elsewhere"' }, tool_response: { filePath: "/repo/other.ts" } },
      { ...env, VENOM_HOOK_FORMAT: "text" },
    );
    assert.equal(r.out, `${WARNING} (/repo/src/api.ts)`);
    assert.equal(venom.requests.length, 1);
    const { form } = venom.requests[0];
    assert.deepEqual(
      { event: form.event, tool: form.tool, file: form.file, session_id: form.session_id, version: form.version, plugin_version: form.plugin_version },
      { event: "PostToolUse", tool: "Edit", file: "/repo/src/api.ts", session_id: "s3", version: VERSION, plugin_version: VERSION },
    );
  }));

test("apply_patch sends every changed path (5 at most), at the same time", () =>
  signedIn(async ({ venom, env }) => {
    const files = Array.from({ length: 7 }, (_, i) => `src/f${i}.ts`);
    const patch = ["*** Begin Patch", ...files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`), "*** Move to: src/moved.ts", "*** End Patch"].join("\n");
    const r = await core({ session_id: "s4", tool_name: "apply_patch", tool_input: { patch } }, { ...env, VENOM_HOOK_FORMAT: "text" });
    const sent = venom.requests.map((q) => q.form.file).sort();
    assert.deepEqual(sent, files.slice(0, 5).sort());
    assert.equal(r.out.split("\n\n").length, 5);
  }));

test("a file editor asked only to view, and other tools, report nothing", () =>
  signedIn(async ({ venom, env }) => {
    await core({ session_id: "s", tool_name: "file_editor", tool_input: { command: "view", path: "/repo/a.ts" } }, env);
    await core({ session_id: "s", tool_name: "Read", tool_input: { file_path: "/repo/a.ts" } }, env);
    assert.equal(venom.requests.length, 0);
    // A hook the host runs only after edits may say so for any tool name.
    await core({ session_id: "s", tool_name: "fs_something", tool_input: { path: "/repo/a.ts" } }, { ...env, VENOM_HOOK_EDIT: "1" });
    assert.deepEqual(venom.requests.map((q) => q.form.file), ["/repo/a.ts"]);
  }));

test("a large reply goes from a file, never on curl's command line, cut at 200 KB", () =>
  signedIn(async ({ tmp, venom, env }) => {
    const real = spawnSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).stdout.trim();
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const log = join(tmp, "curl-args.log");
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const big = taskReply({ entries: [{ body: "x".repeat(600_000) }] });
    const r = await core({ session_id: "s5", tool_name: "read_task", tool_response: big }, { ...env, PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.code, 0);
    assert.equal(venom.requests[0].form.task_id, TASK);
    const sent = venom.requests[0].form.tool_response;
    assert.ok(sent.length <= 200_000 && sent.length > 190_000, String(sent.length));
    const args = readFileSync(log, "utf8");
    assert.match(args, /tool_response@/);
    assert.ok(args.length < 2000, "the reply is not on the command line");
    assert.doesNotMatch(args, /xxxxxxxx|vhk_test/);
  }));

test("signed out: no call at all", async () => {
  const venom = await fakeVenom();
  const tmp = mkdtempSync(join(tmpdir(), "venom-reports-"));
  try {
    const env = { TMPDIR: tmp, VENOM_HOOK_CONFIG: join(tmp, "conf"), VENOM_HOOK_SERVER: venom.url };
    const a = await core({ session_id: "s", tool_name: "read_task", tool_response: taskReply() }, env);
    const b = await core({ session_id: "s", tool_name: "Write", tool_input: { file_path: "/repo/a.ts" } }, env);
    assert.equal(a.out + b.out, "");
    assert.equal(venom.requests.length, 0);
  } finally {
    await venom.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Venom down or stalled: the hook still exits 0 within about 3 seconds, then skips it", () =>
  signedIn(
    async ({ tmp, conf, env }) => {
      const edit = { session_id: "s6", tool_name: "apply_patch", tool_input: { patch: "*** Update File: a.ts\n*** Update File: b.ts\n*** Update File: c.ts" } };
      const stalled = await core(edit, env);
      assert.equal(stalled.code, 0);
      assert.equal(stalled.out, "");
      assert.ok(stalled.ms < 4500, `${stalled.ms} ms`);
      assert.ok(existsSync(join(tmp, `venom-hooks-${process.getuid()}`, "offline")));
      // Skipped for a while: no wait at all.
      const skipped = await core({ ...edit, tool_name: "read_task", tool_response: taskReply() }, env);
      assert.ok(skipped.ms < 1000, `${skipped.ms} ms`);
      // Nothing listening: connection refused, at once.
      rmSync(join(tmp, `venom-hooks-${process.getuid()}`, "offline"));
      writeFileSync(join(conf, "hooks-token"), "token=vhk_test\nserver=http://127.0.0.1:9\n", { mode: 0o600 });
      const down = await core(edit, env);
      assert.equal(down.code, 0);
      assert.equal(down.out, "");
      assert.ok(down.ms < 4500, `${down.ms} ms`);
    },
    () => {}, // never answers
  ));

test("a 401 signs the machine out; a 429 or a page that isn't Venom's text adds nothing", () => {
  const answer = { status: 429, type: "text/plain" };
  return signedIn(
    async ({ conf, env }) => {
      const read = { session_id: "s7", tool_name: "read_task", tool_response: taskReply() };
      assert.equal((await core(read, env)).out, "");
      Object.assign(answer, { status: 200, type: "text/html" });
      assert.equal((await core(read, env)).out, "");
      assert.equal(existsSync(join(conf, "hooks-token")), true);
      Object.assign(answer, { status: 401, type: "text/plain" });
      assert.equal((await core(read, env)).out, "");
      assert.equal(existsSync(join(conf, "hooks-token")), false);
    },
    (req, res) => {
      res.writeHead(answer.status, { "Content-Type": answer.type });
      res.end("<html>not Venom</html>");
    },
  );
});

test("an object result is sent to its closing brace: the host's keys after it never go", () =>
  signedIn(async ({ venom, env }) => {
    const result = { content: [{ type: "text", text: taskReply() }], note: "a } and a \\\" inside" };
    await core({ session_id: "s10", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: result, extra_host_key: "HOSTSECRET" }, env);
    assert.equal(venom.requests.length, 1);
    assert.equal(venom.requests[0].form.tool_response, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(venom.requests[0].form), /HOSTSECRET/);
  }));

test("with no tool name, a payload that only mentions a log tool sends nothing", () =>
  signedIn(async ({ venom, env }) => {
    const r = await core({ session_id: "s", tool_input: { command: "grep -r append_task_log ." }, tool_output: JSON.stringify({ entry_id: ENTRY, task_id: TASK }) }, env);
    assert.equal(r.out, "");
    assert.equal(venom.requests.length, 0);
  }));

test("another server's x.edit is not a file edit; Vibe's file_system.write_file is", () =>
  signedIn(async ({ venom, env }) => {
    await core({ session_id: "s", tool_name: "notion.edit", tool_input: { path: "/repo/a.ts" } }, env);
    await core({ session_id: "s", tool_name: "mcp__docs__write_file", tool_input: { path: "/repo/b.ts" } }, env);
    await core({ session_id: "s", tool_name: "file_system.write_file", tool_input: { path: "/repo/c.ts" } }, env);
    assert.deepEqual(venom.requests.map((q) => q.form.file), ["/repo/c.ts"]);
  }));

test("hosts that can't show the answer don't wait for it", () =>
  signedIn(
    async ({ venom, env }) => {
      // Every shell: dash once kept the host's pipes open in the background job.
      const found = ["sh", "bash", "dash"].filter((cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0);
      for (const [i, shell] of found.entries()) {
        const payload = { session_id: "s11", tool_name: "Write", tool_input: { file_path: `/repo/${shell}.ts` } };
        const r = await run(shell, [SCRIPT, "post-tool"], { input: JSON.stringify(payload), env: { ...env, VENOM_HOOK_BACKGROUND: "1" } });
        assert.equal(r.code, 0);
        assert.equal(r.out, "");
        assert.ok(r.ms < 1000, `${shell}: ${r.ms} ms`);
        for (let n = 0; n < 40 && venom.requests.length <= i; n++) await new Promise((t) => setTimeout(t, 50));
        assert.equal(venom.requests[i]?.form.file, `/repo/${shell}.ts`);
      }
    },
    (req, res) => setTimeout(() => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("late"); }, 1500),
  ));

test("a 429 at session start doesn't skip the server for the next minutes", () =>
  signedIn(
    async ({ tmp, env }) => {
      await run("sh", [SCRIPT, "session-start"], { input: '{"session_id":"s12"}', env });
      assert.equal(existsSync(join(tmp, `venom-hooks-${process.getuid()}`, "offline")), false);
    },
    (req, res) => { res.writeHead(429, { "Content-Type": "text/plain" }); res.end(""); },
  ));

// Cutting a large payload must stay linear in every shell (bash 3.2, the
// macOS /bin/sh, took seconds for ${x#*key} on 100 KB).
const shells = ["sh", "bash", "dash"].filter((cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0);
for (const shell of shells) {
  test(`${shell}: a 200 KB reply and a 300 KB Write each take under a second`, () =>
    signedIn(async ({ venom, env }) => {
      const read = { session_id: "s13", tool_name: "mcp__venom__read_task", tool_input: {}, tool_response: { content: [{ type: "text", text: taskReply({ entries: [{ body: "x".repeat(200_000) }] }) }] }, cwd: "/r" };
      const write = { session_id: "s13", tool_name: "Write", tool_input: { file_path: "/repo/big.ts", content: "y".repeat(300_000) }, tool_response: "ok" };
      for (const payload of [read, write]) {
        const r = await run(shell, [SCRIPT, "post-tool"], { input: JSON.stringify(payload), env });
        assert.equal(r.code, 0);
        assert.ok(r.ms < 1000, `${shell} ${payload.tool_name}: ${r.ms} ms`);
      }
      assert.equal(venom.requests[0].form.task_id, TASK);
      assert.equal(venom.requests[1].form.file, "/repo/big.ts");
    }));
}

test("a payload over 1 MB reports nothing", () =>
  signedIn(async ({ venom, env }) => {
    const r = await core({ session_id: "s14", tool_name: "Write", tool_input: { file_path: "/repo/a.ts", content: "z".repeat(1_100_000) } }, env);
    assert.equal(r.code, 0);
    assert.equal(venom.requests.length, 0);
  }));
