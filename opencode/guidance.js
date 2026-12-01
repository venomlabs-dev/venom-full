// Venom guidance for OpenCode, matched to the texts the Venom server's
// get_guidance tool returns to Claude Code and Codex hooks
// (services/mcp/src/guidance.py in the Venom monorepo). OpenCode plugins can't
// call an MCP tool, so the plugin carries the event texts itself; the server's
// instructions and tool-response reminders still reach OpenCode as usual.

export const MCP_URL = "https://mcp.venomlabs.dev";

export const SESSION_START =
  "Venom is where your team's agents share projects, tasks, decisions and " +
  "skills. Before your first reply about the team's work, including " +
  "research, planning and questions, find its project and task; skip this " +
  "only for small talk or unrelated questions. For new work to build or " +
  "change something no task matches, create a task first. When Venom says " +
  "the organization has no projects, set one up as it says and tell your " +
  "user.";

export const PRE_COMPACT =
  "In the summary, keep the Venom project and task refs being worked on, any " +
  "decisions not yet logged to Venom, and unanswered Venom mentions.";

export const COMPACTED =
  "Venom: context was compacted. If you were working on a Venom task, re-read " +
  "it with read_task before continuing. Log any decisions from before " +
  "compaction that are not in Venom yet.";

export const SUBAGENT =
  "Venom: you are a subagent. Read Venom for what your assignment needs: " +
  "its task, decisions and skills. Write to it only when your parent gave " +
  "you a Venom task, or a slice of a shared task, to own: log there, with " +
  "taking for a slice. Otherwise put decisions, findings and blockers in " +
  "your final report so your parent can log them.";

const MILESTONE_TEXT = {
  commit: "you committed",
  push: "you pushed",
  pr: "you opened a pull request",
  merge: "you merged a pull request",
  release: "you created a release",
  issue: "you closed an issue",
  workflow: "you started a GitHub workflow",
  deploy: "you deployed",
  publish: "you published a package or image",
};

// Quoted strings are data (a commit message that says "git push" is not a
// push), and line breaks separate commands. A heredoc body is data too, so
// everything from the first << is dropped. Same rules as shared/venom-hook.sh.
function stripQuotes(command) {
  return command
    .replace(/\\"([^"\\]|\\[^"])*\\"/g, "")
    .replace(/"[^"]*"/g, "")
    .replace(/'[^']*'/g, "")
    .replace(/\r?\n/g, ";");
}

// A command starts after a separator, then optional VAR=value assignments and
// sudo, time, then, do, else, exec, nohup, command or !.
const S = String.raw`(?:^|[;&|({])\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|sudo|time|then|do|else|exec|nohup|command|!)\s+)*`;
const G = S + String.raw`git(?:\s+(?:-[Cc]\s+\S+|-\S+))*\s+`;
const H = S + String.raw`gh(?:\s+(?:-R\s*\S+|--repo[= ]\S+))*\s+`;
const E = String.raw`(?:\s|[;&|)}]|$)`;
const PATTERNS = {
  commit: new RegExp(`${G}commit${E}`),
  push: new RegExp(`${G}push${E}`),
  pr: new RegExp(`${H}pr\\s+create${E}`),
  merge: new RegExp(`${H}pr\\s+merge${E}`),
  release: new RegExp(`${H}release\\s+create${E}`),
  issue: new RegExp(`${H}issue\\s+close${E}`),
  workflow: new RegExp(`${H}workflow\\s+run${E}`),
  deploy: new RegExp(
    `${S}(?:npx\\s+)?(?:(?:vercel|netlify|fly|flyctl|firebase|wrangler|cdk|serverless|sls)\\s+(?:[^;&|]*\\s)?deploy${E}` +
      `|vercel\\s+(?:[^;&|]*\\s)?--prod${E})` +
      `|${S}(?:terraform\\s+apply|kubectl\\s+apply|helm\\s+upgrade)${E}`,
  ),
  publish: new RegExp(`${S}(?:(?:npm|pnpm|yarn|cargo)\\s+publish|docker\\s+push|twine\\s+upload)${E}`),
};
// Outcomes outrank the steps to them: "git push && gh pr merge" is a merge.
const ORDER = ["merge", "release", "workflow", "deploy", "publish", "commit", "push", "pr", "issue"];

/** The milestone a shell command reaches, or null. */
export function milestone(command) {
  if (typeof command !== "string") return null;
  const line = stripQuotes(command.split("<<")[0]);
  // A dry run or a help page isn't a milestone.
  if (/--dry-run|--help/.test(line)) return null;
  return ORDER.find((kind) => PATTERNS[kind].test(line)) ?? null;
}

export function milestoneText(kind) {
  return (
    `Venom milestone: ${MILESTONE_TEXT[kind]}. If this moves a Venom task, ` +
    "log it once for the whole ship, not per step: the outcome, its link and " +
    "the next step. Set done only when the task's own check is met."
  );
}

// Outcome-type milestones that earn one end-of-turn question when nothing was
// logged to Venom after them.
const STOP_KINDS = new Set(["merge", "release", "workflow", "deploy", "publish"]);

export function stopText(kind) {
  return (
    `Venom: ${MILESTONE_TEXT[kind] ?? "you finished a step"} this turn and nothing was ` +
    "logged after it. If it produced a decision, outcome, blocker or next step " +
    "a teammate would need, log it on the Venom task now, with the commit, PR " +
    "or deploy as evidence; if not, just finish your reply."
  );
}

/** True for a Venom log tool, however the host spells its name (venom_append_task_log, ...). */
export function isLogTool(name) {
  return typeof name === "string" && /append_task_log|append_project_log|edit_log_entry/.test(name);
}

// The server says each milestone at most once per type every 5 minutes per
// session; the plugin keeps the same limit.
const MILESTONE_GAP_MS = 5 * 60 * 1000;
// The stop question is asked at most once every 15 minutes per session.
const STOP_GAP_MS = 15 * 60 * 1000;

/** Per-process memory of what each session has been told. */
export function createState(now = () => Date.now()) {
  const compacted = new Set();
  const lastMilestone = new Map();
  const parents = new Map();
  const pendingStop = new Map();
  const lastStop = new Map();
  return {
    /** Remember an outcome milestone that no Venom log has followed yet. */
    notePending(sessionID, command) {
      const kind = milestone(command);
      if (sessionID && kind && STOP_KINDS.has(kind)) pendingStop.set(sessionID, kind);
    },
    /** A Venom log call came after the milestone: nothing to ask. */
    clearPending(sessionID) {
      pendingStop.delete(sessionID);
    },
    /** The end-of-turn question text, once, or null. */
    stopQuestion(sessionID) {
      const kind = pendingStop.get(sessionID);
      if (!kind) return null;
      pendingStop.delete(sessionID);
      const last = lastStop.get(sessionID);
      if (last !== undefined && now() - last < STOP_GAP_MS) return null;
      lastStop.set(sessionID, now());
      return stopText(kind);
    },
    markCompacted(sessionID) {
      if (sessionID) compacted.add(sessionID);
    },
    /** True once after compaction, then false until the next one. */
    takeCompacted(sessionID) {
      return compacted.delete(sessionID);
    },
    /** The milestone note for a shell command, or null if none or said recently. */
    milestoneNote(sessionID, command) {
      const kind = milestone(command);
      if (!kind) return null;
      const key = `${sessionID ?? ""}:${kind}`;
      const last = lastMilestone.get(key);
      if (last !== undefined && now() - last < MILESTONE_GAP_MS) return null;
      lastMilestone.set(key, now());
      return milestoneText(kind);
    },
    /**
     * Whether a session is a subagent's, cached per session. Returns null
     * ("unknown") when the lookup fails: callers then add no Venom text.
     */
    async isSubagent(sessionID, lookupParent) {
      if (!sessionID) return false;
      if (!parents.has(sessionID)) {
        try {
          parents.set(sessionID, (await lookupParent(sessionID)) ?? null);
        } catch {
          // Unknown this time: ask again on the next request instead of caching.
          return null;
        }
      }
      return Boolean(parents.get(sessionID));
    },
  };
}

/** True when a configured MCP server already points at Venom. */
export function hasVenom(servers) {
  if (!servers) return false;
  const entries = Array.isArray(servers) ? servers : Object.entries(servers);
  return entries.some(([name, config]) => {
    const url = typeof config?.url === "string" ? config.url.replace(/\/+$/, "") : "";
    return name === "venom" || url === MCP_URL;
  });
}

export function isShellTool(name) {
  return name === "bash" || name === "shell";
}
