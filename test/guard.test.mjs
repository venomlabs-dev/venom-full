// Claude Code and Codex keep their mcp_tool hooks, which call Venom's server
// for projects and mentions. Nothing the other agents' packages add may reach
// them: Claude Code and Codex load a plugin's manifest hooks, hooks/hooks.json,
// and root skills/, commands/, agents/ and .mcp.json.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const json = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));

function hookTypes(file) {
  const types = [];
  for (const groups of Object.values(json(file).hooks)) {
    for (const group of groups) for (const hook of group.hooks) types.push(hook.type);
  }
  return types;
}

test("Claude Code and Codex manifests point at their own mcp_tool hooks only", () => {
  assert.equal(json(".claude-plugin/plugin.json").hooks, "./hooks/claude-hooks.json");
  assert.equal(json(".codex-plugin/plugin.json").hooks, "./hooks/codex-hooks.json");
  for (const file of ["hooks/claude-hooks.json", "hooks/codex-hooks.json"]) {
    const types = hookTypes(file);
    assert.ok(types.length > 0, file);
    assert.deepEqual([...new Set(types)], ["mcp_tool"], `${file} must hold only mcp_tool hooks`);
  }
});

test("nothing at the plugin root that Claude Code or Codex would load", () => {
  for (const path of ["hooks/hooks.json", ".mcp.json", "skills", "commands", "agents", "gemini-extension.json"]) {
    assert.equal(existsSync(join(root, path)), false, `${path} at the repository root reaches Claude Code or Codex`);
  }
});

test("Claude Code's one skill comes from claude/skills, which Codex never loads", () => {
  // venom-organizations: tying a folder to one Venom organization (Claude Code only).
  assert.equal(json(".claude-plugin/plugin.json").skills, "./claude/skills/");
  assert.equal(json(".codex-plugin/plugin.json").skills, undefined);
  assert.ok(existsSync(join(root, "claude/skills/venom-organizations/SKILL.md")));
});

test("every package manifest carries the same version as Claude Code's", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const want = json(".claude-plugin/plugin.json").version;
  const names = /^(plugin\.(json|ya?ml)|package\.json|.*-extension\.json|kimi\.plugin\.json|openclaw\.plugin\.json|extension\.json)$/;
  const seen = [];
  const walk = (dir, depth) => {
    for (const entry of readdirSync(join(root, dir))) {
      if (entry === "node_modules" || entry === ".git") continue;
      const rel = dir ? `${dir}/${entry}` : entry;
      if (statSync(join(root, rel)).isDirectory()) {
        if (depth < 3) walk(rel, depth + 1);
      } else if (names.test(entry) && !entry.endsWith("marketplace.json")) {
        if (/\.ya?ml$/.test(entry)) {
          const match = readFileSync(join(root, rel), "utf8").match(/^version:\s*["']?([^"'\s#]+)["']?/m);
          seen.push([rel, match?.[1]]);
        } else {
          const version = json(rel).version;
          if (version !== undefined) seen.push([rel, version]);
        }
      }
    }
  };
  walk("", 0);
  assert.ok(seen.length > 10, `found only ${seen.length} manifests`);
  assert.ok(seen.some(([file]) => file === "hermes/plugin.yaml"), "hermes/plugin.yaml must be checked");
  for (const [file, version] of seen) assert.equal(version, want, file);
});

test("Claude Code reports Venom task reads and writes, and file edits, with the session", () => {
  const post = json("hooks/claude-hooks.json").hooks.PostToolUse;
  const groupFor = (tool) => post.filter((g) => new RegExp(g.matcher).test(tool));
  // The plugin, the claude.ai connector, and a Venom server added by hand.
  for (const prefix of ["mcp__plugin_venom_venom__", "mcp__claude_ai_Venom__", "mcp__venom__", "mcp__venom-prod__"]) {
    for (const name of ["append_task_log", "append_project_log", "edit_log_entry", "read_task", "create_task", "save_artifact"]) {
      const groups = groupFor(prefix + name);
      assert.equal(groups.length, 1, prefix + name);
      const input = groups[0].hooks[0].input;
      assert.equal(input.session_id, "${session_id}");
      assert.equal(input.tool_response, "${tool_response}");
    }
    assert.equal(groupFor(prefix + "list_tasks").length, 0, "reads other than read_task stay quiet");
  }
  // Another server's tools of the same names never send their replies to Venom.
  for (const tool of ["mcp__jira__read_task", "mcp__linear__create_task", "mcp__notes__append_task_log"]) {
    assert.equal(groupFor(tool).length, 0, tool);
  }
  for (const tool of ["Write", "Edit", "MultiEdit"]) {
    const groups = groupFor(tool);
    assert.equal(groups.length, 1, tool);
    assert.equal(groups[0].hooks[0].input.file, "${tool_input.file_path}");
    assert.equal(groups[0].hooks[0].input.session_id, "${session_id}");
    // Every edit waits on it: 3 seconds at most when Venom is slow.
    assert.ok(groups[0].hooks[0].timeout <= 3, tool);
  }
  assert.equal(groupFor("NotebookEdit").length, 0);
});

test("Codex reports apply_patch edits with the reply that lists the files, never as a command", () => {
  const post = json("hooks/codex-hooks.json").hooks.PostToolUse;
  const groups = post.filter((g) => new RegExp(g.matcher).test("apply_patch"));
  assert.equal(groups.length, 1);
  const { input, timeout } = groups[0].hooks[0];
  assert.equal(input.tool, "${tool_name}");
  assert.equal(input.tool_response, "${tool_response}");
  assert.equal(input.session_id, "${session_id}");
  // A patch's text as a command could read as a milestone ("git push" in a script).
  assert.equal(input.command, undefined);
  assert.ok(timeout <= 3);
});

// Each app's hooks fire after the Venom task tools and after its own file edits.
test("every app's hook matchers cover Venom task reads and writes and its file edits", () => {
  const venomTools = ["read_task", "create_task", "save_artifact", "append_task_log", "append_project_log", "edit_log_entry"];
  const cases = {
    "cursor/hooks/hooks.json": [(d) => d.hooks.postToolUse.map((g) => g.matcher), "MCP:", ["Write"]],
    "gemini/hooks/hooks.json": [(d) => d.hooks.AfterTool.map((g) => g.matcher), "mcp_venom_", ["write_file", "replace"]],
    "copilot/com.github.copilot/hooks/hooks.json": [(d) => d.hooks.PostToolUse.map((g) => `^(?:${g.matcher})$`), "venom-", ["edit", "create", "apply_patch", "replace_string_in_file"]],
    "devin/hooks.json": [(d) => d.hooks.PostToolUse.map((g) => g.matcher), "mcp__venom__", ["edit", "write", "apply_patch"]],
    "devin/hooks.v1.json": [(d) => d.PostToolUse.map((g) => g.matcher), "mcp__venom__", ["edit", "write", "apply_patch"]],
    "droid/hooks/hooks.json": [(d) => d.PostToolUse.map((g) => g.matcher), "mcp__venom__", ["Edit", "Create", "ApplyPatch"]],
    "junie/hooks/hooks.json": [(d) => d.hooks.PostToolUse.map((g) => g.matcher), "mcp__venom__", ["Write", "Edit", "apply_patch"]],
    "qwen/hooks/qwen-hooks.json": [(d) => d.hooks.PostToolUse.map((g) => g.matcher), "mcp__venom__", ["write_file", "edit"]],
    "kimi/kimi.plugin.json": [(d) => d.hooks.filter((h) => h.event === "PostToolUse").map((h) => h.matcher), "mcp__venom__", ["WriteFile", "StrReplaceFile"]],
    "kiro/hooks/venom-user.json": [(d) => d.hooks.filter((h) => h.trigger === "PostToolUse").map((h) => h.matcher), "mcp_venom_", ["write"]],
    "kiro/hooks/venom-workspace.json": [(d) => d.hooks.filter((h) => h.trigger === "PostToolUse").map((h) => h.matcher), "mcp_venom_", ["write"]],
    "auggie/hooks/hooks.json": [(d) => d.hooks.PostToolUse.map((g) => g.matcher), "", ["edit", "write"]],
  };
  for (const [file, [matchers, prefix, edits]] of Object.entries(cases)) {
    const patterns = matchers(json(file)).map((m) => new RegExp(m));
    const fires = (tool) => patterns.some((p) => p.test(tool));
    for (const tool of venomTools) assert.ok(fires(prefix + tool), `${file}: ${prefix + tool}`);
    for (const tool of edits) assert.ok(fires(tool), `${file}: ${tool}`);
    // Other tools whose names merely contain an edit tool's don't spawn the
    // hook (Kiro's "write" is a category of its own tools, not a pattern).
    if (file.startsWith("kiro/")) continue;
    for (const tool of ["TodoWrite", "notebook_edit_cell", "replace_all_text", "overwrite"]) {
      assert.ok(!fires(tool), `${file}: ${tool}`);
    }
  }
  const vibe = readFileSync(join(root, "vibe/ai.mistral.vibe/hooks.toml"), "utf8").match(/match = "re:(\(\.\*\[\._\]\)\?\([^"]*bash[^"]*\))"/)[1];
  for (const tool of [...venomTools.map((t) => `mcp_venom.${t}`), "write_file", "search_replace"]) {
    assert.ok(new RegExp(`^(?:${vibe})$`).test(tool), `vibe: ${tool}`);
  }
  const crush = readFileSync(join(root, "crush/install.sh"), "utf8").match(/--name venom-milestones --matcher '([^']*)'/)[1].replace("\\$", "$");
  for (const tool of [...venomTools.map((t) => `mcp__venom__${t}`), "edit", "multiedit", "write"]) {
    assert.ok(new RegExp(crush).test(tool), `crush: ${tool}`);
  }
});

// hooks-changed.json: the server asks an app's users to update only when that
// app's hooks changed. Its keys are the slugs the hooks send as `agent`.
test("hooks-changed.json names every app, by the slug its hooks send, at a released version", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const apps = json("hooks-changed.json").apps;
  const want = json(".claude-plugin/plugin.json").version.split(".").map(Number);
  const parts = (v) => v.split(".").map(Number);
  const notAbove = (v) => {
    const [a, b, c] = parts(v);
    return a < want[0] || (a === want[0] && (b < want[1] || (b === want[1] && c <= want[2])));
  };
  for (const [app, version] of Object.entries(apps)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, app);
    assert.ok(notAbove(version), `${app}: ${version} is above the package version`);
  }
  // Claude Code, Cowork (same hooks) and Codex: the server names them itself.
  for (const app of ["claude-code", "cowork", "codex"]) assert.ok(apps[app], app);
  // Every other app folder, by the agent its hooks send.
  const skip = new Set(["shared", "scripts", "test", "hooks", "assets", "node_modules", "claude"]); // claude/: Claude Code's skill, no hooks
  const folders = readdirSync(root).filter((d) => !d.startsWith(".") && !skip.has(d) && statSync(join(root, d)).isDirectory());
  assert.ok(folders.length >= 20, folders.join(" "));
  const agents = new Set();
  for (const folder of folders) {
    const script = join(root, folder, "hooks/venom-hook.sh");
    if (existsSync(script)) agents.add(readFileSync(script, "utf8").match(/^AGENT="([^"]*)"$/m)[1]);
  }
  // Code plugins name their agent themselves.
  for (const [file, agent] of [["pi/extensions/venom.js", "pi"], ["openclaw/venom.js", "openclaw"], ["opencode/index.js", "opencode"], ["hermes/__init__.py", "hermes"]]) {
    assert.match(readFileSync(join(root, file), "utf8"), new RegExp(`VENOM_HOOK_AGENT(: |=)["']?${agent}|"${agent}"`), file);
    agents.add(agent);
  }
  agents.add("amp"); // Amp calls get_guidance: the server names it.
  for (const folder of folders) assert.ok(agents.has(folder), `${folder} sends agent ${folder}`);
  for (const agent of agents) assert.ok(apps[agent], `${agent} has an entry in hooks-changed.json`);
  assert.deepEqual(Object.keys(apps).sort(), [...agents, "claude-code", "codex", "cowork"].sort());
});
