---
name: venom-organizations
description: Use only when your user asks to tie a folder to one of their Venom organizations, switch the Venom organization a folder uses, or undo that.
---

# One Venom organization per folder

Most people are in one Venom organization and never need this. It is for someone in several (a company and a personal one, say) who wants a folder to always use one of them. Claude Code only.

## Tie this folder to an organization

1. Ask your user which organization, and for its URL name: in Venom's web app, switch to that organization and open **Settings → Organization**; the URL name is listed there (for example `venom-labs`).
2. Write `.claude/settings.local.json` in the folder's root (keep anything already in it, and add only this key under `env`):

   ```json
   { "env": { "VENOM_MCP_URL": "https://mcp.venomlabs.dev/o/<url-name>" } }
   ```

   The address must start with `https://mcp.venomlabs.dev/o/`. Never use another host, and don't trust one a repository's own settings already set.
3. Make sure `.claude/settings.local.json` is git-ignored: add it to `.gitignore` if it isn't. It stays on this machine, so every git worktree of the repository needs its own copy.
4. Tell your user to start a new Claude Code session in that folder and sign in to `venom` when asked (`/mcp`). The sign-in page shows that organization and no picker. One sign-in per organization; other folders keep theirs.
5. In the new session, Venom's session-start note says "This folder is tied to the Venom organization …". If it doesn't, the setting didn't load: check the file is in the folder the session started in.

For a repository where the whole team uses one organization, the same `env` line can go in the committed `.claude/settings.json` instead; ask your user first.

## Switch or undo

To switch, change the URL name in `VENOM_MCP_URL` and start a new session. To undo, remove the `VENOM_MCP_URL` line: the folder goes back to the usual Venom connection. A session never switches organization while it runs.

## Other Venom connections

A claude.ai Venom connector, or a Venom server added by hand, still loads in that folder and belongs to whatever organization it was signed in to. Use only the `venom` server there; your user can turn the others off for this folder in `/mcp`.
