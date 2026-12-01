# Venom Hooks for Gemini CLI

Hooks that make Gemini CLI use [Venom](https://venomlabs.dev): a reminder at
session start to find the Venom project and task, a reminder to log after a
commit, push, pull request, merge, release, deploy or publish, and one
follow-up question at the end of a turn if an outcome was never logged. It is a
second Gemini CLI extension, `venom-hooks`, that holds hooks only. Venom Full
for Gemini CLI is both extensions: `venom` provides the MCP server and skill.

## Install Venom Full

```bash
# 1. The Venom server and skill
gemini extensions install https://github.com/venomlabs-dev/plugin --ref main

# 2. The hooks
git clone https://github.com/venomlabs-dev/venom-full
gemini extensions install ./venom-full/gemini
```

`gemini extensions install <github url>` clones the whole repository and
expects `gemini-extension.json` at its root, so it can't take the `gemini/`
subfolder (and the repository root must not carry one: it would load in
Claude Code and Codex). Use the local clone as above. While editing, use
`gemini extensions link ./venom-full/gemini` instead of install. Update with
`git pull` and `gemini extensions update venom-hooks` (or re-install).
Gemini asks once to trust the extension folder; project hooks from extensions
need that trust.

## What it adds

| Gemini CLI event | Venom core event | What reaches the model |
| --- | --- | --- |
| `SessionStart` (startup, resume, clear) | `session-start` | `hookSpecificOutput.additionalContext`: find the project and task, check mentions |
| `AfterTool` on `run_shell_command` | `post-tool` | `additionalContext`, appended to the tool result, after commit, push, PR, merge, release, closed issue, workflow run, deploy, publish (once per 5 minutes) |
| `AfterTool` on Venom log tools (`append_task_log`, `append_project_log`, `edit_log_entry`) | `post-tool` | nothing printed; clears the pending stop question |
| `AfterAgent` | `stop` | `{"decision":"deny","reason":...}`: Gemini sends the reason as a new prompt, so the agent gets one more turn to log. Asked once after merge, release, workflow, deploy or publish, only if no Venom log call followed. |

Skipped:

- `PreCompress`: Gemini fires it without reading hook output and there is no
  "after compaction" event, so nothing can reach the model or the summary.
- Subagents: Gemini has no subagent start event.
- `BeforeAgent`, `BeforeModel`, `Notification`, `SessionEnd`: not needed.

## Limits

- Your projects and unread mentions at session start come with the sign-in (`sh hooks/venom-hook.sh login` in this folder's installed copy; see [Sign in](../README.md#sign-in-for-your-projects-and-mentions)). Built and unit-tested; not yet seen in a live session of this agent.
- Hooks only run when `hooksConfig.enabled` is true (the default).
- The `AfterAgent` question makes Gemini run one extra model turn.

## Files

`gemini-extension.json`, `hooks/hooks.json` (extension hooks, read from this
path by Gemini CLI), `hooks/gemini-hook.sh` (wrapper), `hooks/venom-hook.sh`
(shared core, synced by `node scripts/sync-shared.mjs gemini`), `test/`.

## Verified

Gemini CLI 0.68.0 (npm `@google/gemini-cli`, isolated home, no sign-in):
`gemini extensions install <local path> --consent` reached the folder trust
prompt (not completed). Event names, `hookSpecificOutput.additionalContext`,
the `hooks/hooks.json` loader (`{"hooks":{...}}`, with `${extensionPath}` and
`${/}` substituted) and PreCompress behavior were read from the 0.68.0 bundle
and the docs. `node --test gemini/test/gemini.test.mjs` runs the wrapper
against payloads shaped like the docs. A live turn was not run.

## Several sessions on one task

Signed in (`sh hooks/venom-hook.sh login`), the hooks also run after `AfterTool` on `read_task`, `create_task`, `save_artifact` and the log tools and on `write_file` and `replace`. They tell
Venom which task this session reads or writes (the tool's reply) and which files it edits
(their paths, 10 at most per call), so your other sessions on the task see each other.
What Venom answers (another of your sessions has taken part of the task, or the file is in
that part) comes back as `additionalContext`. Each report waits 3 seconds at most; signed out, nothing
is sent. Checked with unit tests against a stand-in server, not yet in the app itself.
