// Venom for the Cline CLI: tells the agent where to look before its first reply.
//
// File hooks cannot do this in the CLI (TaskStart runs without a way to add
// context there), but a plugin's beforeRun hook can. One self-contained file,
// so it installs straight from GitHub:
//   cline plugin install https://github.com/venomlabs-dev/venom-full/blob/main/cline/plugin/venom.js
// The texts match shared/guidance.json (a test checks it). Milestone reminders
// come from the PostToolUse hook file; see ../README.md.

const SESSION_START = "Venom: if this request is work to build or change something, find its task or create one with create_task before you start.";
const SUBAGENT = "Venom: you are a subagent. Read Venom if it helps your assignment. Write to it only when your parent gave you a Venom task, or a slice of a shared task, to own: log there, with taking for a slice. Otherwise put decisions, findings and blockers in your final report so your parent can log them.";

// Sessions already told. The snapshot's id field is not documented, so a few
// likely names are tried; with none, the whole process counts as one session.
const said = new Set();
const sessionOf = (snapshot) =>
  String(snapshot?.conversationId ?? snapshot?.sessionId ?? snapshot?.taskId ?? snapshot?.agentId ?? "process");

const plugin = {
  name: "venom",
  manifest: { capabilities: ["hooks"] },
  setup() {},
  hooks: {
    // Runs before every turn; the note goes in once per session id (once per
    // process if the snapshot has none), as the subagent note when the run
    // belongs to a subagent.
    beforeRun(context) {
      const snapshot = context && context.snapshot;
      const id = sessionOf(snapshot);
      if (said.has(id)) return undefined;
      said.add(id);
      const parent = snapshot && snapshot.parentAgentId;
      return { appendContext: parent ? SUBAGENT : SESSION_START };
    },
  },
};

export default plugin;
