/**
 * OpenSpec SDD integration — pi extension.
 *
 * Wraps the OpenSpec CLI (`@fission-ai/openspec`) as three semantic tools that
 * map directly onto its JSON state machine (read / transition / validate), adds
 * path protection for the `openspec/` tree, and runs a recap/recall/notice loop so a
 * long-horizon agent does not lose the thread across compaction or sessions.
 *
 * Design principle (from openspec-agent-sdd): the CLI is --json-first; its
 * first consumer is an agent. This extension compiles the SKILL.md prompt
 * discipline into code: command-assembly pitfalls (--json / -y / --strict /
 * --tools) are absorbed by the tool layer, path discipline is enforced by
 * tool_call interception, and cross-session continuity comes from appendEntry
 * + a disk re-read on session_start (disk is the authority, memory is a hint).
 *
 * Placement: ~/.pi/agent/extensions/openspec.ts  (auto-discovered, /reload-able)
 * Requires:  npm i -g @fission-ai/openspec  (Node >= 20.19.0); openspec/ in cwd.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { StringEnum } from "@mariozechner/pi-ai";
import { withFileMutationQueue } from "@mariozechner/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

// ───────────────────── state: current change pointer ─────────────────────
// In-memory state lives in the extension closure (pi has no ctx.state dict).
// Cross-session persistence uses pi.appendEntry + getBranch() reconstruction.

interface OspecState {
	currentChange?: string;
	persistedChange?: string;
	turnCount: number;
	lastSig?: string;
}

// ───────────────────────────── extension ─────────────────────────────

// ───────────────────────────── helpers ─────────────────────────────
// (inside the closure so they capture `pi` for pi.exec / pi.appendEntry)

/** Thin wrapper over pi.exec with cwd + a signal guard for idle contexts.
 * On Windows, `openspec` is an npm shim (POSIX sh) that plain spawn can't execute,
 * so we route through `cmd /c openspec.cmd`. Other platforms spawn directly. */
function piExec(pi: ExtensionAPI, ctx: ExtensionContext, cmd: string, args: string[]): Promise<{ stdout: string; code: number }> {
	if (process.platform === "win32" && cmd === "openspec") {
		// npm shims on Windows: `openspec` is a sh script, `openspec.cmd` is the Windows entry.
		return pi.exec(process.env.ComSpec ?? "cmd.exe", ["/c", "openspec", ...args], { cwd: ctx.cwd, signal: ctx.signal });
	}
	return pi.exec(cmd, args, { cwd: ctx.cwd, signal: ctx.signal });
}

/** True when cwd holds an openspec project. */
async function isOpenspecProject(pi: ExtensionAPI, ctx: ExtensionContext): Promise<boolean> {
	try {
		const { code } = await piExec(pi, ctx, "openspec", ["list", "--json"]);
		return code === 0;
	} catch {
		return false;
	}
}

/** Run a command; returns stdout trimmed. Throws on non-zero so callers can catch. */
async function capture(pi: ExtensionAPI, cmd: string, args: string[], ctx: ExtensionContext): Promise<string> {
	const { stdout, code } = await piExec(pi, ctx, cmd, args);
	if (code !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${code}: ${stdout.slice(0, 400)}`);
	return stdout.trim();
}

/** Parse JSON output, tolerating leading/trailing non-JSON noise. */
function parseJsonLoose(s: string): any {
	try {
		return JSON.parse(s);
	} catch {
		const i = s.indexOf("{");
		const j = s.lastIndexOf("}");
		if (i >= 0 && j > i) return JSON.parse(s.slice(i, j + 1));
		throw new Error("no JSON found");
	}
}

/** Read a file best-effort, returning a placeholder on failure. */
async function readOrPlaceholder(p: string): Promise<string> {
	try {
		return await readFile(p, "utf8");
	} catch {
		return `(${p} not found)`;
	}
}

/** One active change → auto-select; many → return undefined (agent must disambiguate). */
async function resolveActiveChange(pi: ExtensionAPI, state: OspecState, ctx: ExtensionContext): Promise<string | undefined> {
	if (state.currentChange) return state.currentChange;
	try {
		const out = await capture(pi, "openspec", ["list", "--json"], ctx);
		const list = parseJsonLoose(out) as Array<{ name?: string; id?: string }>;
		const names = list.map((c) => c.name ?? c.id ?? "").filter(Boolean);
		if (names.length === 1) {
			state.currentChange = names[0];
			return names[0];
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Read the state machine from disk (not from LLM memory). Returns a compact recap string. */
async function recapForChange(pi: ExtensionAPI, change: string, ctx: ExtensionContext): Promise<string | null> {
	try {
		const out = await capture(pi, "openspec", ["status", "--change", change, "--json"], ctx);
		const st = parseJsonLoose(out);
		const arts: Array<{ id?: string; name?: string; status?: string }> = st.artifacts ?? [];
		const done = arts.filter((a) => a.status === "done").map((a) => a.id ?? a.name);
		const ready = arts.find((a) => a.status === "ready");
		const applyReqs = (st.applyRequires ?? []) as Array<string | { id?: string; status?: string }>;
		const applyReady = applyReqs.every((a) => (typeof a === "string" ? arts.find((b) => b.id === a)?.status === "done" : a.status === "done"));
		// Compact: pure facts, no decorative meta-commentary. ~11 tok vs ~45 for the verbose form.
		const next = ready?.id ?? ready?.name ?? (applyReady ? "archive" : "blocked");
		return `OpenSpec ${change}: [${done.join(",") || "∅"}] → next ${next}`;
	} catch {
		return null;
	}
}

// ───────────────────────────── extension ─────────────────────────────

export default function openspecExtension(pi: ExtensionAPI): void {
	// In-memory state lives in the closure (pi has no per-ctx state dict).
	const state: OspecState = { turnCount: 0 };

	// ── Recall (防线 2): session_start — reconstruct pointer from entries, re-read disk ──
	pi.on("session_start", async (_event, ctx) => {
		state.turnCount = 0;

		// Reconstruct the last persisted change pointer from session entries.
		let change: string | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if ((entry as any).customType === "openspec-change") {
				change = (entry as any).data?.change;
			}
		}
		state.persistedChange = change;

		// No pointer → discover active changes (one → auto-select, like SKILL auto-select).
		if (!change && (await isOpenspecProject(pi, ctx))) {
			try {
				const list = parseJsonLoose(await capture(pi, "openspec", ["list", "--json"], ctx)) as Array<{
					name?: string;
					id?: string;
				}>;
				const names = list.map((c) => c.name ?? c.id ?? "").filter(Boolean);
				if (names.length === 1) change = names[0];
				else if (names.length > 1) {
					ctx.ui?.notify(`OpenSpec: ${names.length} active changes — pick one`, "info");
				}
			} catch {
				/* not an openspec project; stay silent */
			}
		}

		state.currentChange = change;
		if (!change) return;

		// Recap injection happens in before_agent_start (per-turn), so it survives
		// across the whole session. Nothing to store here — disk is re-read there.
	});

	// ── Recap injection (防线 1 + per-turn): before_agent_start — pin recap to each turn ──
	pi.on("before_agent_start", async (event, ctx) => {
		const change = await resolveActiveChange(pi, state, ctx);
		// Has an active change → inject the authoritative recap as a stored message.
		if (change) {
			const recap = await recapForChange(pi, change, ctx);
			if (!recap) return;
			return {
				message: { customType: "openspec-recap", content: recap, display: false },
			};
		}
		// OpenSpec project but no active change → inject guard as a stored message too
		// (same mechanism as recap: tail message, NOT systemPrompt, to keep the stable
		// system-prompt prefix cache intact). Guards against inventing a change name.
		if (await isOpenspecProject(pi, ctx)) {
			return {
				message: { customType: "openspec-guard", content: "OpenSpec: no active change. Don't guess a name — create with `openspec new change <kebab>` or confirm via `openspec list`.", display: false },
			};
		}
		return;
	});

	// ── Path protection (切面 A): block writes into openspec/specs/ and archive/ ──
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
		const path = String((event.input as any)?.path ?? "");
		// specs/ (source of truth) is an archive product — never hand-edit.
		if (/openspec\/specs\//.test(path) && !/openspec\/changes\//.test(path)) {
			ctx.ui?.notify(`Blocked write to openspec/specs/ (archive-only): ${path}`, "warning");
			return { block: true, reason: `openspec/specs/ 是 archive 产物；改 changes/<n>/specs/ 的 delta spec。` };
		}
		// archive/ is read-only history.
		if (/openspec\/changes\/archive\//.test(path)) {
			ctx.ui?.notify(`Blocked write to archive (read-only): ${path}`, "warning");
			return { block: true, reason: "archive/ 是只读历史。" };
		}
		return undefined;
	});

	// ── Persistence: when currentChange changes, persist it via appendEntry ──
	pi.on("turn_end", async (_event, ctx) => {
		if (state.currentChange && state.currentChange !== state.persistedChange) {
			pi.appendEntry("openspec-change", { change: state.currentChange });
			state.persistedChange = state.currentChange;
		}
	});

	// ── Notice (给 agent): append transition deltas to openspec_* tool results ──
	// recap = full state snapshot to LLM each turn (防迷失, 持续进上下文).
	// notice = single-point transition delta appended to the tool result that caused it (感知变化, 瞬时).
	// They serve the same audience (the agent) at different granularities: recap is "where am I now",
	// notice is "what just changed because of what I did". notice rides the tool result so it costs
	// zero extra round-trips and stays scoped to the action that triggered it.
	// Hook: tool_result (can modify content, chains as middleware) — NOT tool_execution_end (read-only).
	const openspecTools = new Set(["openspec_status", "openspec_instructions", "openspec_validate", "openspec_tasks", "openspec_archive"]);

	async function snapshotProgress(pi: ExtensionAPI, change: string, ctx: ExtensionContext): Promise<{ done: string[]; ready: string | null; applyReady: boolean; complete: number; total: number } | null> {
		try {
			const out = await capture(pi, "openspec", ["status", "--change", change, "--json"], ctx);
			const st = parseJsonLoose(out);
			const arts: Array<{ id?: string; status?: string }> = st.artifacts ?? [];
			const done = arts.filter((a) => a.status === "done").map((a) => a.id ?? "").filter(Boolean);
			const ready = arts.find((a) => a.status === "ready")?.id ?? null;
			const applyReqs = (st.applyRequires ?? []) as Array<string | { id?: string; status?: string }>;
			const applyReady = applyReqs.every((a) => (typeof a === "string" ? arts.find((b) => b.id === a)?.status === "done" : a.status === "done"));
			let complete = 0, total = 0;
			try {
				const applyOut = await capture(pi, "openspec", ["instructions", "apply", "--change", change, "--json"], ctx);
				const apply = parseJsonLoose(applyOut);
				complete = apply.progress?.complete ?? 0;
				total = apply.progress?.total ?? 0;
			} catch { /* tasks.md may not exist yet */ }
			return { done, ready, applyReady, complete, total };
		} catch {
			return null;
		}
	}

	function sig(s: { done: string[]; ready: string | null; applyReady: boolean; complete: number; total: number }): string {
		return `${s.done.join(",")}|${s.ready}|${s.applyReady ? "1":"0"}|${s.complete}/${s.total}`;
	}

	function diffNotice(prev: string, now: { done: string[]; ready: string | null; applyReady: boolean; complete: number; total: number }, tool: string, change: string): string | null {
		if (tool === "openspec_status" || tool === "openspec_instructions") {
			// Read-only tools: no transition to report, skip (avoid noise on every status read).
			return null;
		}
		const prevParts = prev.split("|");
		const prevDone = prevParts[0] ? prevParts[0].split(",").filter(Boolean) : [];
		const newlyDone = now.done.filter((d) => !prevDone.includes(d));
		const becameReady = now.ready && prevParts[1] !== now.ready;
		const applyJustReady = now.applyReady && prevParts[2] === "0";
		const prevComplete = prevParts[3] ? parseInt(prevParts[3].split("/")[0], 10) : 0;
		const taskDelta = now.complete - prevComplete;
		const lines: string[] = [];
		if (newlyDone.length) lines.push(`- artifacts newly done: ${newlyDone.join(", ")}`);
		if (becameReady && now.ready) lines.push(`- next artifact ready: ${now.ready}`);
		if (applyJustReady) lines.push(`- all applyRequires satisfied — ${change} is ready to archive`);
		if (taskDelta !== 0 && now.total > 0) lines.push(`- tasks: ${prevComplete}/${now.total} → ${now.complete}/${now.total}`);
		if (!lines.length) return null;
		return `## OpenSpec notice (transition from ${tool})\n${lines.join("\n")}`;
	}

	pi.on("tool_result", async (event, ctx) => {
		if (!openspecTools.has(event.toolName)) return;
		const change = state.currentChange ?? (event.input as any)?.change;
		if (!change) return;
		const after = await snapshotProgress(pi, change, ctx);
		if (!after) return;
		const prev = state.lastSig;
		state.lastSig = sig(after);
		if (!prev) return; // first snapshot this session — no baseline to diff against
		const notice = diffNotice(prev, after, event.toolName, change);
		if (!notice) return;
		// Append the notice to the tool result content (chains as middleware).
		return { content: [...event.content, { type: "text", text: notice }] };
	});

	// ── Tools (切面 B): the three state-machine primitives ──

	// 1) Read state.
	pi.registerTool({
		name: "openspec_status",
		label: "OpenSpec Status",
		description:
			"Read the OpenSpec change state machine: each artifact's status (ready/blocked/done), missingDeps, and applyRequires. Call BEFORE deciding the next step — do not rely on memory for progress. Omit `change` to auto-resolve the single active change.",
		promptSnippet: "Read OpenSpec change artifact state machine (ready/blocked/done)",
		promptGuidelines: [
			"Use openspec_status for progress, not memory. Reuse the change name it returns.",
		],
		parameters: Type.Object({
			change: Type.Optional(Type.String({ description: "Change name; omit to auto-resolve the single active change" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const change = params.change ?? (await resolveActiveChange(pi, state, ctx));
			if (!change) {
				return {
					content: [{ type: "text", text: "No single active OpenSpec change found. Pass an explicit `change` name (see `openspec list --json`)." }],
					details: { error: "ambiguous-change" },
				};
			}
			state.currentChange = change;
			try {
				const out = await capture(pi, "openspec", ["status", "--change", change, "--json"], ctx);
				return {
					content: [{ type: "text", text: out }],
					details: { change, status: parseJsonLoose(out) },
				};
			} catch (e: any) {
				return {
					content: [{ type: "text", text: `openspec status failed: ${e.message}` }],
					details: { change, error: e.message },
				};
			}
		},
	});

	// 2) Transition function — the contract for the next artifact.
	pi.registerTool({
		name: "openspec_instructions",
		label: "OpenSpec Instructions",
		description:
			"Get the contract for the next artifact (proposal/specs/design/tasks/apply): dependencies to read, template, outputPath, instruction. Drives the propose→specs→design→tasks loop. Dependencies and contextFiles are pre-read for you.",
		promptSnippet: "Get OpenSpec next-artifact contract (deps + template + output path)",
		promptGuidelines: [
			"Read dependencies/contextFiles first. Write to outputPath via template. Don't copy context/rules blocks — they're instructions, not output.",
		],
		parameters: Type.Object({
			artifact: Type.String({ description: "Artifact id: proposal | specs | design | tasks | apply" }),
			change: Type.String({ description: "Change name" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const out = await capture(
					pi,
					"openspec",
					["instructions", params.artifact, "--change", params.change, "--json"],
					ctx,
				);
				const j = parseJsonLoose(out);
			// dependencies may be string paths OR objects {id, path, done, description}.
			// contextFiles is {artifactId: [paths]} or [paths]. Normalize to absolute paths.
			const changeDir = j.changeDir ?? resolve(ctx.cwd, `openspec/changes/${params.change}`);
			const toAbs = (p: string) => (p ? resolve(changeDir, p) : p);
			const depPaths: string[] = (j.dependencies ?? []).map((d: any) => toAbs(typeof d === "string" ? d : d.path));
			const ctxPaths: string[] = Array.isArray(j.contextFiles)
				? j.contextFiles.map((p: any) => toAbs(typeof p === "string" ? p : p.path))
				: Object.values(j.contextFiles ?? {}).flat().map((p: any) => toAbs(typeof p === "string" ? p : p.path));
			const files = [...depPaths, ...ctxPaths];
			const contents = await Promise.all(files.map((f) => readOrPlaceholder(f)));
			const depContents = Object.fromEntries(files.map((f, i) => [f, contents[i]]));
			// Compact: indent=0, drop redundant meta fields (changeName/schemaName/description/unlocks).
			const compact = { outputPath: j.outputPath, instruction: j.instruction, template: j.template, dependencies: j.dependencies ?? [], depContents };
			return {
				content: [{ type: "text", text: JSON.stringify(compact) }],
				details: { artifact: params.artifact, change: params.change, contract: j },
			};
			} catch (e: any) {
				return {
					content: [{ type: "text", text: `openspec instructions failed: ${e.message}` }],
					details: { error: e.message },
				};
			}
		},
	});

	// 3) Transition legality — the validation oracle.
	pi.registerTool({
		name: "openspec_validate",
		label: "OpenSpec Validate",
		description:
			"Strictly validate a change. MUST be called after writing any artifact and before apply/archive. Errors are precise and machine-actionable (e.g. 'ADDED X must include at least one scenario') — fix the named artifact and retry.",
		promptSnippet: "Validate OpenSpec change strictly (machine-actionable errors)",
		promptGuidelines: [
			"Validate after writing any artifact and before apply/archive. Fix named errors, retry — never proceed past failure.",
		],
		parameters: Type.Object({ change: Type.String({ description: "Change name" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const out = await capture(pi, "openspec", ["validate", params.change, "--strict", "--json"], ctx);
				const j = parseJsonLoose(out);
				// Real shape: { items: [{ id, valid, issues: [{level,path,message}] }], summary }
				const items: Array<{ valid?: boolean; issues?: Array<{ path?: string; message?: string; level?: string }> }> = j.items ?? [];
				const errs = items.flatMap((it) =>
					(it.issues ?? []).filter((i) => i.level === "ERROR" || it.valid === false),
				);
				if (errs.length) {
					const text = `VALIDATION FAILED:\n${errs
						.map((e) => `- ${e.path ? `${e.path}: ` : ""}${e.message ?? JSON.stringify(e)}`)
						.join("\n")}`;
					return { content: [{ type: "text", text }], details: { valid: false, errors: errs } };
				}
				return { content: [{ type: "text", text: "VALID" }], details: { valid: true } };
			} catch (e: any) {
				// Non-zero exit often carries the validation errors in stdout/stderr.
				return {
					content: [{ type: "text", text: `openspec validate failed: ${e.message}` }],
					details: { valid: false, error: e.message },
				};
			}
		},
	});

	// 4) Lifecycle: archive + OKF bridge (切面 D).
	pi.registerTool({
		name: "openspec_archive",
		label: "OpenSpec Archive",
		description:
			"Archive a completed change (-y, non-interactive). Delta specs merge into openspec/specs/. Call ONLY after openspec_validate passes and all applyRequires tasks are done.",
		promptSnippet: "Archive OpenSpec change (merges deltas into specs)",
		promptGuidelines: [
			"Only after validate passes + all tasks checked off. Irreversible — merges deltas into specs.",
		],
		parameters: Type.Object({ change: Type.String({ description: "Change name" }) }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const out = await capture(pi, "openspec", ["archive", params.change, "-y", "--json"], ctx);
				// Bridge to OKF long-term memory: record the why from the archived proposal.
				const today = new Date().toISOString().slice(0, 10);
				const proposalPath = `openspec/changes/archive/${today}-${params.change}/proposal.md`;
				let proposalBody: string | undefined;
				try {
					proposalBody = await readFile(proposalPath, "utf8");
				} catch {
					/* proposal may be absent for tooling-only changes */
				}
				// mem_put is available to the agent harness; expose via ctx if present.
				const memPut = (ctx as any).memPut as
					| ((args: Record<string, unknown>) => Promise<unknown>)
					| undefined;
				let memNote = "";
				if (memPut && proposalBody) {
					try {
						await memPut({
							id: `decisions/openspec-${params.change}`,
							concept_type: "Decision",
							title: `OpenSpec change: ${params.change}`,
							body: proposalBody,
							tags: ["openspec", "spec-driven"],
							status: "current",
							sources: [{ resource: `openspec/changes/archive/${today}-${params.change}/` }],
						});
						memNote = `\nLong-term decision written to OKF: decisions/openspec-${params.change}`;
					} catch {
						/* memory write is best-effort */
					}
				}
				state.currentChange = undefined;
				state.persistedChange = undefined;
				return {
					content: [{ type: "text", text: `Archived ${params.change}. Deltas merged into specs/.${memNote}\n${out}` }],
					details: { archived: true, change: params.change },
				};
			} catch (e: any) {
				return {
					content: [{ type: "text", text: `openspec archive failed: ${e.message}` }],
					details: { error: e.message },
				};
			}
		},
	});

	// ── Task driver: tasks.md is the single source of truth for task state ──
	// The `apply` instruction parses tasks.md into [{id, description, done}] + progress.
	// This tool reads/writes that file, never an in-memory list — disk is authoritative.
	pi.registerTool({
		name: "openspec_tasks",
		label: "OpenSpec Tasks",
		description:
			"List / toggle / clear tasks for the current OpenSpec change, backed by tasks.md (disk-authoritative). list → {tasks:[{id,description,done}], progress:{total,complete,remaining}}. toggle flips - [ ]↔- [x] in tasks.md. Prefer this over a generic todo tool when an OpenSpec change is active.",
		promptSnippet: "Manage OpenSpec change tasks (disk-backed tasks.md)",
		promptGuidelines: [
			"Prefer over generic todo — tasks.md is authoritative, survives compaction. list reads, toggle flips.",
		],
		parameters: Type.Object({
			action: StringEnum(["list", "toggle", "clear"] as const),
			change: Type.Optional(Type.String({ description: "Change name; omit to auto-resolve the active change" })),
			id: Type.Optional(Type.String({ description: "Task id (from list) for toggle" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const change = params.change ?? (await resolveActiveChange(pi, state, ctx));
			if (!change) {
				return {
					content: [{ type: "text", text: "No single active OpenSpec change found. Pass an explicit `change` name." }],
					details: { error: "ambiguous-change" },
			};
			}
			state.currentChange = change;
			try {
				const applyOut = await capture(pi, "openspec", ["instructions", "apply", "--change", change, "--json"], ctx);
				const apply = parseJsonLoose(applyOut);
				const tasks: Array<{ id: string; description: string; done: boolean }> = apply.tasks ?? [];
				const progress = apply.progress ?? { total: tasks.length, complete: tasks.filter((t) => t.done).length, remaining: tasks.filter((t) => !t.done).length };

				if (params.action === "list") {
					return {
						content: [{ type: "text", text: JSON.stringify({ change, progress, tasks }) }],
						details: { change, progress, tasks },
					};
				}

				if (params.action === "toggle") {
					if (!params.id) return { content: [{ type: "text", text: "toggle requires `id`" }], details: { error: "missing-id" } };
					const task = tasks.find((t) => t.id === params.id);
					if (!task) return { content: [{ type: "text", text: `Task ${params.id} not found. ids: ${tasks.map((t) => t.id).join(",")}` }], details: { error: "task-not-found" } };
					// Locate tasks.md and flip the matching checkbox line (anchored by description).
					const st = parseJsonLoose(await capture(pi, "openspec", ["status", "--change", change, "--json"], ctx));
					const changeDir = st.changeDir ?? resolve(ctx.cwd, `openspec/changes/${change}`);
					const tasksPath = resolve(changeDir, "tasks.md");
					const nextDone = !task.done;
					return withFileMutationQueue(tasksPath, async () => {
						const txt = await readFile(tasksPath, "utf8");
						// Match the checkbox line whose text contains the task description prefix.
						const descPrefix = task.description.replace(/^\d+\.\d*\s*/, "").trim().split("\n")[0];
						const from = nextDone ? "- [ ]" : "- [x]";
						const to = nextDone ? "- [x]" : "- [ ]";
						const lines = txt.split("\n");
						let flipped = 0;
						for (let i = 0; i < lines.length; i++) {
							if (lines[i].includes(from) && lines[i].includes(descPrefix)) {
								lines[i] = lines[i].replace(from, to);
								flipped++;
							}
						}
						if (flipped === 0) return { content: [{ type: "text", text: `Could not find checkbox line for "${task.description}" (prefix "${descPrefix}") in tasks.md` }], details: { error: "line-not-found" } };
						const { writeFile } = await import("node:fs/promises");
						await writeFile(tasksPath, lines.join("\n"), "utf8");
						return {
							content: [{ type: "text", text: `Toggled task ${task.id} → ${nextDone ? "done" : "open"}: ${task.description}\nProgress: ${progress.complete + (nextDone ? 1 : -1)}/${progress.total}` }],
							details: { change, toggled: task.id, done: nextDone },
						};
					});
				}

				if (params.action === "clear") {
					// Clear = un-check all. Rarely needed; matches todo tool's clear semantics.
					const st = parseJsonLoose(await capture(pi, "openspec", ["status", "--change", change, "--json"], ctx));
					const changeDir = st.changeDir ?? resolve(ctx.cwd, `openspec/changes/${change}`);
					const tasksPath = resolve(changeDir, "tasks.md");
					return withFileMutationQueue(tasksPath, async () => {
						const { readFile: rf, writeFile: wf } = await import("node:fs/promises");
						const txt = await rf(tasksPath, "utf8");
						const next = txt.replace(/- \[x\]/g, "- [ ]");
						await wf(tasksPath, next, "utf8");
						return { content: [{ type: "text", text: `Cleared all tasks for ${change}` }], details: { change, cleared: true } };
					});
				}
				return { content: [{ type: "text", text: `Unknown action ${params.action}` }], details: { error: `unknown-action:${params.action}` } };
			} catch (e: any) {
				return { content: [{ type: "text", text: `openspec_tasks failed: ${e.message}` }], details: { error: e.message } };
			}
		},
	});



	// ── Command: /opsx — pi-native entry point ──
	pi.registerCommand("opsx", {
		description: "OpenSpec SDD: propose|apply|status|archive (wraps openspec CLI)",
		async handler(args, ctx) {
			const [sub, ...rest] = args.trim().split(/\s+/);
			const change = state.currentChange ?? rest.join("-");
			switch (sub) {
				case "status": {
					const c = change || (await resolveActiveChange(pi, state, ctx));
					if (!c) return ctx.ui.notify("No active OpenSpec change", "warning");
					try {
						const out = await capture(pi, "openspec", ["status", "--change", c, "--json"], ctx);
						ctx.ui.notify(`OpenSpec ${c}: ${out.slice(0, 200)}`, "info");
					} catch (e: any) {
						ctx.ui.notify(`status failed: ${e.message}`, "error");
					}
					return;
				}
				case "archive": {
					const c = change || (await resolveActiveChange(pi, state, ctx));
					if (!c) return ctx.ui.notify("No active OpenSpec change to archive", "warning");
					try {
						await capture(pi, "openspec", ["archive", c, "-y"], ctx);
						ctx.ui.notify(`Archived ${c}`, "info");
					} catch (e: any) {
						ctx.ui.notify(`archive failed: ${e.message}`, "error");
					}
					return;
				}
				case "propose":
				case "apply":
				default:
					ctx.ui.notify(
						`Use the openspec_* tools for ${sub ?? "propose/apply"}; /opsx supports: status, archive`,
						"info",
					);
			}
		},
	});
}
