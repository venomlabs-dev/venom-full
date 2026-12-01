#!/usr/bin/env node
// Copies the hook texts from the Venom server's source into shared/guidance.json,
// so the shell-hook apps say what Claude Code and Codex hear from get_guidance:
//
//   node scripts/from-server.mjs [path-to-venom-checkout]           update guidance.json
//   node scripts/from-server.mjs [path-to-venom-checkout] --check   fail if it differs
//
// The path defaults to ../venom next to this repository. It reads
// services/mcp/src/guidance.py with Python's parser (python3, no imports of
// Venom's code). After an update, run node scripts/sync-shared.mjs.
//
// Which server text each key carries:
//   session_start  the INSTRUCTIONS lines that find the task before the first
//                  reply, create one for new work and log before the final
//                  reply (picked by their words), printed only when the
//                  server's own session-start text didn't come (signed out,
//                  offline)
//   pre_compact    PRE_COMPACT
//   compacted      COMPACTED
//   subagent       SUBAGENT
//   milestone      the code milestone text in Guidance.milestone
//   stop           the code stop text in Guidance.stop
//   milestones     _MILESTONE_TEXT
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const check = args.includes("--check");
const venom = resolve(args.find((a) => !a.startsWith("--")) ?? join(root, "../venom"));
const source = join(venom, "services/mcp/src/guidance.py");
if (!existsSync(source)) {
  console.error(`No ${source}: pass the path to a Venom monorepo checkout.`);
  process.exit(1);
}

const PY = String.raw`
import ast, json, sys
tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())
consts = {}
for node in tree.body:
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        try:
            consts[node.targets[0].id] = ast.literal_eval(node.value)
        except ValueError:
            pass
# The signed-out session start: the INSTRUCTIONS lines that find the task,
# create one for new work and log before the final reply, picked by their
# words so a reorder can't drop one.
def start_lines(instructions):
    lines = instructions.split("\n")
    want = ("Before your first reply", "create a task first", "Before your final reply")
    picked = [next((l for l in lines if w in l), None) for w in want]
    if None in picked:
        sys.exit("guidance.py: INSTRUCTIONS lacks a session-start line: " + want[picked.index(None)])
    return " ".join(picked)
def text(node):
    return "".join(p.value if isinstance(p, ast.Constant) else "{what}" for p in node.values)
fstrings = [text(n) for n in ast.walk(tree) if isinstance(n, ast.JoinedStr)]
def one(test, name):
    found = [t for t in fstrings if test(t)]
    if len(found) != 1:
        sys.exit(f"guidance.py: expected one {name} text, found {len(found)}")
    return found[0]
print(json.dumps({
    "session_start": start_lines(consts["INSTRUCTIONS"]),
    "pre_compact": consts["PRE_COMPACT"],
    "compacted": consts["COMPACTED"],
    "subagent": consts["SUBAGENT"],
    "milestone": one(lambda t: t.startswith("Venom milestone: {what}."), "milestone"),
    "stop": one(lambda t: t.startswith("Venom: {what} this turn") and "If it produced" in t, "stop"),
    "milestones": consts["_MILESTONE_TEXT"],
}))
`;
const server = JSON.parse(execFileSync("python3", ["-I", "-c", PY, source], { encoding: "utf8" }));

const file = join(root, "shared/guidance.json");
const guidance = JSON.parse(readFileSync(file, "utf8"));
const stale = Object.keys(server).filter((k) => JSON.stringify(guidance[k]) !== JSON.stringify(server[k]));
if (check) {
  for (const key of stale) console.error(`shared/guidance.json ${key} differs from ${source}`);
  process.exit(stale.length ? 1 : 0);
}
if (stale.length) {
  const kinds = `"stop_kinds": ${JSON.stringify(guidance.stop_kinds).replaceAll(",", ", ")}`;
  writeFileSync(file, JSON.stringify({ ...guidance, ...server }, null, 2).replace(/"stop_kinds": \[[^\]]*\]/, kinds) + "\n");
  console.log(`updated: ${stale.join(", ")}. Now run node scripts/sync-shared.mjs`);
}
