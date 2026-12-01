# Venom Hooks for Antigravity

Hooks for Google Antigravity (CLI `agy`, IDE and app) that remind the agent to
use Venom: at session start, and after a milestone (commit, push, pull request,
merge, release, closed issue, workflow run, deploy, publish) to log the
outcome. If a turn ends after a merge, release, workflow, deploy or publish
with nothing logged to Venom, Venom asks once more. This package has hooks
only. Venom Full for Antigravity is two installs: the `venom` plugin for the
MCP server and skill, then this package.

## Install Venom Full

```bash
agy plugin install https://github.com/venomlabs-dev/plugin     # Venom Full, step 1: server and skill
agy plugin install https://github.com/venomlabs-dev/venom-full/tree/main/antigravity   # Venom Full, step 2: hooks (untested)
```

From a local clone: `agy plugin install /path/to/venom-full/antigravity`.
Check with `agy plugin list` (venom-hooks shows "1 hook") or `/hooks` in the TUI.

## What it adds

| Antigravity event | Venom event | Output |
|---|---|---|
| `SessionStart` | session-start | `injectSteps` `systemMessage` |
| `PostToolUse` (`run_command`, Venom log tools) | post-tool | cannot add text: remembers the reminder |
| `PreInvocation` (next model call) | post-tool, delivered | `injectSteps` `ephemeralMessage` |
| `Stop` | stop | `decision: continue` + `reason` |

Skipped: compaction and subagent start (Antigravity has no such hook events).
`PostToolUse` output is ignored by Antigravity (tested), so the milestone text
is saved by `PostToolUse` and injected by the next `PreInvocation`, which
always follows a tool result.

## Limits

- Your projects and unread mentions at session start come with the sign-in (`sh hooks/venom-hook.sh login` in this folder's installed copy; see [Sign in](../README.md#sign-in-for-your-projects-and-mentions)). Built and unit-tested; not yet seen in a live session of this agent.
- No subagent or compaction guidance.
- Venom log tools are recognised by name containing `append_task_log`,
  `append_project_log` or `edit_log_entry`; the exact MCP tool name Antigravity
  uses was not checked (Venom MCP not signed in there).
- The wrapper relies on hooks running with the plugin root as working
  directory (verified on 1.5.11) and uses relative paths.
- Not verified: that `{"decision":"continue","reason":...}` from `Stop` makes
  Antigravity continue the turn (only the shape was written from the docs; the
  Stop path is covered by wrapper tests only).

## Verified

Antigravity CLI 1.5.11, isolated home, `gemini-3.8-flash-low`: `agy plugin
validate` and `install` from the local folder pass; hooks run with cwd and
`PLUGIN_ROOT` set to the installed plugin; SessionStart text and the commit
milestone text both reached the model (the model quoted them back). Stop and
log-tool clearing are covered by `node --test antigravity/test/antigravity.test.mjs`
only: the CLI was not run again after a keychain check (the binary references
the macOS keychain). Not tested: GitHub subfolder install, IDE and app.

## Several sessions on one task

Signed in (`sh hooks/venom-hook.sh login`), the hooks also run after `PostToolUse` on `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `write_file` and `edit_file`. Antigravity's payload carries no tool results, so task reads can't be reported. They tell
Venom which task this session reads or writes (the tool's reply) and which files it edits
(their paths, 10 at most per call), so your other sessions on the task see each other.
What Venom answers (another of your sessions has taken part of the task, or the file is in
that part) comes back as an ephemeral message before the next model call. Each report waits 3 seconds at most; signed out, nothing
is sent. Checked with unit tests against a stand-in server, not yet in the app itself.
