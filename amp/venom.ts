// Venom for Amp: the hooks Venom Full gives Claude Code and Codex.
//
// Each event calls the Venom server's get_guidance tool through the `venom`
// MCP server you added to Amp, so the wording comes from the server, the
// same as in Claude Code and Codex. If Venom isn't connected, or there is
// nothing to say, the plugin adds nothing.
//
// - Each prompt: your Venom projects and unread mentions on the first prompt
//   of a thread, then new mentions only.
// - Subagent threads: read Venom, report to the parent instead of writing.
// - After a shell command that commits, pushes, opens or merges a PR,
//   releases, deploys or publishes: a reminder to log the outcome.
// - After a Venom task read or write, and after a file edit: tells Venom which
//   task this thread is on and which files it changes, and passes on what
//   Venom answers (another of your sessions on the task, or on the file).
// - End of turn: if a milestone came after the last Venom log, ask once more
//   (one follow-up turn, no more).
//
// Install: amp plugins add https://raw.githubusercontent.com/venomlabs-dev/venom-full/main/amp/venom.ts
// (or save this file in ~/.config/amp/plugins/).
import type { PluginAPI, PluginTools, ToolResult } from '@ampcode/plugin'

// Amp names remote MCP tools `module.function`; local ones also take mcp__server__tool.
const GUIDANCE_TOOLS = ['venom.get_guidance', 'mcp__venom__get_guidance']

// Venom Full's version, set by scripts/sync-shared.mjs: the server tells an
// agent on an old release to update.
const VERSION = '0.19.0'

type Input = Record<string, string>

async function guidance(tools: PluginTools, input: Input): Promise<string> {
	for (const name of GUIDANCE_TOOLS) {
		try {
			return textOf(await tools.call(name, { ...input, plugin_version: VERSION }))
		} catch {
			// Not this name, Venom isn't connected, or the call failed: try the next one.
		}
	}
	return ''
}

function textOf(result: unknown): string {
	const content = (result as { content?: unknown })?.content
	if (!Array.isArray(content)) return ''
	return content
		.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
		.join('')
		.trim()
}

/** additionalContext from a hook-shaped answer, or plain text as is. */
export function contextOf(text: string): string {
	if (!text) return ''
	try {
		const parsed = JSON.parse(text)
		return parsed?.hookSpecificOutput?.additionalContext ?? ''
	} catch {
		return text
	}
}

/** The block reason from a Stop answer, or '' to let the turn end. */
export function stopReason(text: string): string {
	if (!text) return ''
	try {
		const parsed = JSON.parse(text)
		return parsed?.decision === 'block' && typeof parsed.reason === 'string' ? parsed.reason : ''
	} catch {
		return ''
	}
}

/** The bare Venom tool name from an Amp tool name like venom.append_task_log. */
export function bareTool(name: string): string {
	return name.split('__').pop()!.split('.').pop()!
}

function appendTo(output: unknown, note: string): unknown | undefined {
	if (typeof output === 'string') return `${output}\n\n${note}`
	if (output && typeof output === 'object' && typeof (output as { output?: unknown }).output === 'string') {
		const value = output as { output: string }
		return { ...value, output: `${value.output}\n\n${note}` }
	}
	return undefined
}

const LOG_TOOLS = new Set(['append_task_log', 'append_project_log', 'edit_log_entry'])
// Venom tools whose reply tells the server which task this thread read or
// wrote, so the user's other sessions on the task see each other.
const TASK_TOOLS = new Set([...LOG_TOOLS, 'read_task', 'create_task', 'save_artifact'])
const MAX_REPLY = 200_000
const MAX_FILES = 10

/** The tool's reply as text, for the server to read the task and entry from. */
export function replyText(output: unknown): string {
	const text = typeof output === 'string' ? output : JSON.stringify(output ?? '')
	return (text ?? '').slice(0, MAX_REPLY)
}

/** Local paths from the file URIs Amp's helper reports. */
export function pathsOf(files: unknown): string[] {
	if (!Array.isArray(files)) return []
	const paths = files.flatMap((file) => {
		const value = String((file as { uri?: unknown })?.uri ?? file ?? '')
		if (!value) return []
		if (!value.startsWith('file:')) return [value]
		try {
			return [decodeURIComponent(new URL(value).pathname)]
		} catch {
			return []
		}
	})
	return [...new Set(paths)].slice(0, MAX_FILES)
}

export default function venom(amp: PluginAPI) {
	const subagent = new Map<string, boolean>()
	const subagentTold = new Set<string>()
	const continued = new Set<string>()
	// Milestone notes that couldn't ride on a tool result go with the next prompt.
	const pending = new Map<string, string>()

	// session.start can't add model context (it returns nothing), so the first
	// prompt's agent.start carries the session-start guidance. Here we only look
	// up whether this thread is a subagent's, so that prompt doesn't wait for it.
	amp.on('session.start', async (event, ctx) => {
		const thread = event.thread?.id
		if (!thread) return
		if (!subagent.has(thread)) {
			subagent.set(thread, Boolean(await ctx.thread.parentThreadID().catch(() => null)))
		}
	})

	amp.on('agent.start', async (event, ctx) => {
		const thread = event.thread?.id
		if (!thread) return
		const parts: string[] = []
		const note = pending.get(thread)
		if (note) {
			pending.delete(thread)
			parts.push(note)
		}
		if (!subagent.has(thread)) {
			subagent.set(thread, Boolean(await ctx.thread.parentThreadID().catch(() => null)))
		}
		if (subagent.get(thread)) {
			// Like Claude Code: subagents get the subagent note once, not projects and mentions.
			if (!subagentTold.has(thread)) {
				subagentTold.add(thread)
				parts.push(contextOf(await guidance(ctx.tools, { event: 'SubagentStart' })))
			}
		} else {
			parts.push(contextOf(await guidance(ctx.tools, { event: 'UserPromptSubmit', session_id: thread })))
		}
		const content = parts.filter(Boolean).join('\n\n')
		return content ? { message: { content } } : {}
	})

	amp.on('tool.result', async (event, ctx) => {
		if (event.status !== 'done') return
		const thread = event.thread?.id
		if (!thread) return
		const tool = bareTool(event.tool)
		// Notes for the agent that ride on this tool's result.
		const deliver = (note: string) => {
			if (!note) return
			const output = appendTo(event.output, note)
			if (output === undefined) {
				pending.set(thread, [pending.get(thread), note].filter(Boolean).join('\n\n'))
				return
			}
			return { status: 'done' as const, output }
		}
		if (TASK_TOOLS.has(tool)) {
			// A log lets the end-of-turn check see that the milestone was logged;
			// the reply tells Venom which task this thread is on, and the answer
			// may name another session of the user's working on it.
			// Another server's tool of the same name: its reply stays out of Venom.
			const input: Input = { event: 'PostToolUse', tool, session_id: thread }
			if (/venom/i.test(event.tool)) input.tool_response = replyText(event.output)
			return deliver(contextOf(await guidance(ctx.tools, input)))
		}
		// File edits: each changed file, so Venom can warn when it lies in a part
		// of a task another session of the user's has taken.
		// (A shell command that edits in place counts too, and is still checked
		// for milestones below.)
		const files = pathsOf(await (async () => amp.helpers.filesModifiedByToolCall?.(event as ToolResult))().catch(() => null))
		const notes = await Promise.all(
			files.map(async (file) =>
				contextOf(await guidance(ctx.tools, { event: 'PostToolUse', tool, file, session_id: thread })),
			),
		)
		const shell = amp.helpers.shellCommandFromToolCall(event as ToolResult)
		if (shell?.command) {
			notes.push(
				contextOf(
					await guidance(ctx.tools, {
						event: 'PostToolUse',
						tool: 'Bash',
						command: shell.command,
						session_id: thread,
					}),
				),
			)
		}
		return deliver(notes.filter(Boolean).join('\n\n'))
	})

	amp.on('agent.end', async (event, ctx) => {
		const thread = event.thread?.id
		if (!thread) return
		const active = continued.delete(thread)
		if (event.status !== 'done') return
		const reason = stopReason(
			await guidance(ctx.tools, {
				event: 'Stop',
				session_id: thread,
				stop_hook_active: active ? 'true' : '',
			}),
		)
		if (!reason || active) return
		continued.add(thread)
		return { action: 'continue', userMessage: reason, maxContinuations: 1 }
	})
}
