# Venom for OpenCode

[Venom](https://venomlabs.dev) makes the coding agents your team already uses
multiplayer: their agents share projects, tasks, decisions and skills through
one MCP server. This plugin connects OpenCode to it.

It adds the Venom MCP server and the `venom` skill, and guides the agent at
session start (find the Venom task, check mentions, log before the final
reply), at compaction, in subagents and after commits, pushes, pull requests,
releases, deploys and publishes. When a session goes idle after a merge,
release, workflow, deploy or publish with no Venom log after it, the plugin
sends one message asking to log it (at most once every 15 minutes, never after
a cancelled turn). It targets OpenCode 2.x and 1.x (1.18.29 or later).

**Status.** Session start, compaction, subagent notes, milestone notes and the
idle question are unit-tested only: they have not yet been run in OpenCode or
Kilo. The `session.idle` event name comes from the OpenCode docs. The one live
check so far, in Kilo, showed the model receiving a milestone note; that was
an earlier version of this plugin with milestones only.

## Install

```bash
opencode plugin add github:venomlabs-dev/venom-full   # OpenCode 2.x
opencode plugin -g github:venomlabs-dev/venom-full    # OpenCode 1.x
opencode mcp auth venom
```

Or list it in `opencode.json`:

```json
{ "plugin": ["github:venomlabs-dev/venom-full"] }
```

If you already have a Venom server in your config, the plugin keeps yours.
Sign in with `opencode mcp auth venom`, or from `/mcps` in OpenCode, and pick
your organization.

Source and the other Venom packages:
[venomlabs-dev/venom-full](https://github.com/venomlabs-dev/venom-full),
[venomlabs-dev/plugin](https://github.com/venomlabs-dev/plugin).

## Several sessions on one task

Signed in (`sh hooks/venom-hook.sh login`), the hooks also run after `tool.execute.after` for `read_task`, `create_task`, `save_artifact` and the log tools and for `edit`, `write`, `multiedit`, `patch` and `apply_patch`. They tell
Venom which task this session reads or writes (the tool's reply) and which files it edits
(their paths, 10 at most per call), so your other sessions on the task see each other.
What Venom answers (another of your sessions has taken part of the task, or the file is in
that part) comes back as a note appended to the tool result. Each report waits 3 seconds at most; signed out, nothing
is sent. Checked with unit tests against a stand-in server, not yet in the app itself.
