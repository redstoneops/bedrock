// @bedrock/tui: the Mission Control view model.
//
// The view is a pure projection of the event stream. It holds no timers, no
// clients and no model state, so it can be replayed from a log and asserted in
// tests exactly as it appears on screen.

import type {
	AdvisorNote,
	BedrockEvent,
	BudgetAction,
	CheckFeedback,
	CheckRun,
	Id,
	LedgerSummary,
	MissionPhase,
	ProofOfWork,
	StrategyNode,
	ToolCallCard,
	WorkerActivity,
	WorkerStatus,
} from "@bedrock/protocol";

import { matchesKey } from "@earendil-works/pi-tui";
import type { LivePanel } from "./live-panel.ts";

export interface WorkerRow {
	id: Id<"worker">;
	status: WorkerStatus;
	turns: number;
	lastAction: string;
	costUsd: number;
}

export interface ConversationLine {
	workerId?: Id<"worker">;
	kind: "text" | "tool" | "advisor" | "notice" | "verification" | "user";
	text: string;
	/** Tool card data, for tool lines. */
	card?: ToolCallCard;
	tag?: AdvisorNote["tag"];
}

export interface SideChatMessage {
	role: "user" | "assistant" | "notice";
	text: string;
}

export interface SideChatState {
	open: boolean;
	focus: "main" | "sidechat";
	busy: boolean;
	startedAt?: number;
	unread?: "assistant" | "notice";
	messages: SideChatMessage[];
	scroll?: number;
	pageSize?: number;
}

export interface GateRow {
	name: string;
	status: CheckRun["status"];
	holdout: boolean;
	durationMs?: number;
}

export interface TodoRow {
	text: string;
	status: "pending" | "in_progress" | "completed" | "cancelled";
}

/** A returned answer and a verified pass are separate outcomes. Keep both text surfaces consistent. */
export function resultLabel(proof: ProofOfWork): string {
	if (proof.review) return proof.review.files.length ? "FOR REVIEW" : "ANSWER";
	return proof.finalState.toUpperCase();
}

export function partialDetails(proof: ProofOfWork, maxFiles = 6): string[] {
	if (!proof.partial) return [];
	const { files, branch } = proof.partial;
	if (!files.length && !branch) return ["No changes observed in the working directory."];
	const lines = [branch ? `Unfinished on ${branch}. Not applied.` : "Unfinished changes in this folder"];
	for (const file of files.slice(0, maxFiles)) {
		const path = /[\p{Cc}]/u.test(file) ? JSON.stringify(file) : file;
		lines.push(`  ${path}`);
	}
	if (files.length > maxFiles) lines.push(`  … ${files.length - maxFiles} more in the proof`);
	return lines;
}

export function reviewDetails(review: NonNullable<ProofOfWork["review"]>): string[] {
	const lines: string[] = [];
	if (review.files.length) lines.push("Changed files", ...review.files.map((file) => `  ${file}`));
	if (review.commands?.length)
		lines.push(
			"Commands run",
			...review.commands.map(
				({ command, exitCode, attempts }) =>
					`  [exit ${exitCode}] ${command}${attempts && attempts > 1 ? ` · ${attempts} runs` : ""}`,
			),
		);
	return lines;
}

type Action = Pick<ToolCallCard, "name" | "label" | "reason" | "status" | "exitCode" | "durationMs">;

type ReplyCount = { chars: number; displayed?: number };

function newProgress() {
	return {
		calls: 0,
		edits: 0,
		errors: 0,
		retries: 0,
		retryStartedAt: 0,
		reply: undefined as ReplyCount | undefined,
		updatedAt: Date.now(),
		recent: [] as Action[],
		checks: new Map<string, CheckFeedback>(),
	};
}

const editing = new Set(["code", "edit", "apply_patch", "str_replace", "write"]);

export class MissionView {
	progress = newProgress();
	/** Only public activity states and tool names belong in the status bar. */
	animate = true;
	/** Only defined while the wordmark lights up on first paint. */
	welcomeFrame?: number;
	modelActivity?: WorkerActivity;
	#runningTools = new Map<string, ToolCallCard>();
	missionId?: Id<"mission">;
	goal = "";
	workspace = "";
	phase: MissionPhase = "bootstrap";
	costUsd = 0;
	budgetUsd?: number;
	phaseStart = Date.now();
	startedAt = Date.now();
	strategy: { rootId: Id<"strategy">; nodes: Record<string, StrategyNode>; rationale?: string } = {
		rootId: "" as Id<"strategy">,
		nodes: {},
	};
	workers = new Map<string, WorkerRow>();
	#recent: ConversationLine[] = [];
	#earlier: ConversationLine[] = [];
	contextLabel?: string;
	effort?: string;
	verbose = false;
	autoImprove?: { round: number; total: number; phase: "work" | "review" };

	/** Bound live stream lookups while keeping earlier turns reachable by scrolling. */
	get conversation(): ConversationLine[] {
		return this.#recent;
	}

	set conversation(lines: ConversationLine[]) {
		this.#streams.clear();
		this.#earlier = [];
		this.#recent = lines;
		this.scroll = 0;
	}

	*newestFirst(): IterableIterator<ConversationLine> {
		for (const block of [this.#recent, this.#earlier]) {
			for (let i = block.length - 1; i >= 0; i--) yield block[i];
		}
	}

	/** Replay public cards without incrementing live progress or running tools. */
	replayTool(card: ToolCallCard): void {
		this.#push({ kind: "tool", text: card.label, card });
	}

	gate: GateRow[] = [];
	previousChecks?: GateRow[];
	awaitingChecks = false;
	emptyGate = false;
	gatePassRatio = 0;
	holdoutHidden = true;
	ledger: LedgerSummary = {
		total: 0,
		byKind: {
			fact: 0,
			hypothesis: 0,
			decision: 0,
			evidence: 0,
			risk: 0,
			question: 0,
			artifact: 0,
			checkpoint: 0,
			candidate: 0,
		},
		openHypotheses: 0,
		risks: 0,
		unsupportedRatio: 0,
	};
	budgetAction?: { action: BudgetAction; reason: string };
	proof?: ProofOfWork;
	/** The line being typed by the human. */
	steering = "";
	/** Set when the human pressed Esc. */
	interrupted = false;
	interruptHint?: string;
	/** Which extra pane is open: ledger, agents, sidebar or none. */
	expanded: "none" | "ledger" | "agents" | "sidebar" = "none";
	/** `mission` shows the mission HUD and gate panes; `chat` is the quick-mode transcript. */
	layout: "mission" | "chat" = "mission";
	/** A one-line status under the header, e.g. "waiting for your mission". */
	status = "";
	panel?: {
		title: string;
		lines: string[];
		offset: number;
		live?: LivePanel;
		toolsQuery?: string;
		toolsWidth?: number;
		toolsSecond?: number;
		progress?: boolean;
		viewport?: { pageSize: number; last: number };
	};
	/** Lines scrolled up from the bottom of the transcript; 0 follows the live end. */
	scroll = 0;
	/** Web research summary for the welcome screen, e.g. "search + fetch any host". */
	web?: string;
	/** `provider/model` of the worker role, for the header. */
	model?: string;
	/** Short access summary for the footer, e.g. "sandboxed", "NO SANDBOX", "allow-all". */
	access?: string;
	/** Optional startup permission warning displayed inside the welcome banner. */
	accessWarning?: string;
	/** True when relentless autonomous mode is enabled. */
	relentless = false;
	/** True while a mission or quick turn is running. */
	busy = false;
	/** Account input is accepted only inside a picker or an explicit prompt. */
	accountPending = false;
	pickerOpen = false;
	/** A pending question from the agent; the next submit answers it. */
	question?: string;
	/** Recent ledger entries, newest last, for the ledger pane. */
	recentLedger: string[] = [];
	/** Live task checklist reported through the `todo` tool. */
	todos: TodoRow[] = [];
	/** Short active session / fork label for footer and welcome card. */
	sessionLabel?: string;
	/** Parallel read-only side conversation about the running task. */
	sideChat: SideChatState = { open: false, focus: "main", busy: false, messages: [] };
	// Workers can stream concurrently. A notice can also arrive between any two chunks.
	readonly #streams = new Map<Id<"worker">, { line: ConversationLine; reply: ReplyCount }>();

	/** Keep prior transcripts, never an earlier turn's spinner, tool or timestamp. */
	beginWork(): void {
		if (!this.busy) {
			this.startedAt = Date.now();
			this.interrupted = false;
		}
		if (!this.accountPending) {
			this.progress = newProgress();
			if (this.layout === "chat") this.todos = [];
		}
		this.busy = true;
		this.modelActivity = undefined;
		this.#streams.clear();
		this.#runningTools.clear();
	}

	endWork(): void {
		this.busy = false;
		this.#streams.clear();
		this.#runningTools.clear();
	}

	apply(event: BedrockEvent): this {
		// Heartbeats signal liveness. Only visible work resets the quiet interval.
		switch (event.type) {
			case "mission_phase":
			case "worker_activity":
			case "worker_turn":
			case "assistant_delta":
			case "tool_call":
			case "tool_progress":
			case "verification":
			case "check_feedback":
				this.progress.updatedAt = Date.now();
		}
		switch (event.type) {
			case "mission_start":
				this.beginWork();
				this.proof = undefined;
				this.missionId = event.missionId;
				this.goal = event.goal;
				this.workspace = event.workspace;
				this.scroll = 0;
				this.#pushUserIfNew(event.goal);
				break;
			case "mission_phase":
				// An earlier candidate's result is not evidence about a new one.
				if (
					this.phase !== event.phase &&
					(event.phase === "execute" || event.phase === "verify") &&
					this.gate.length &&
					!this.awaitingChecks
				) {
					this.awaitingChecks = true;
					this.previousChecks = this.gate;
					this.gate = this.gate.map(({ name, holdout }) => ({ name, holdout, status: "not_run" }));
					this.gatePassRatio = 0;
				}
				this.phase = event.phase;
				this.modelActivity = undefined;
				this.phaseStart = Date.now();
				break;
			case "mission_finish":
				this.proof = event.proof;
				this.phase = "done";
				this.endWork();
				this.status = event.proof.review
					? `${resultLabel(event.proof)} · /proof for details · enter a new task or /quit`
					: `${resultLabel(event.proof)} · type a new mission, or /quit`;
				if (event.proof.review) {
					const summary = event.proof.review.summary;
					// Text-only workers already streamed their answer. A finish tool may carry it instead.
					const last = this.conversation.findLast((line) => line.kind === "text" || line.kind === "user");
					if (last?.kind !== "text" || last.text.trim() !== summary.trim()) this.note(summary, "text");
				}
				break;
			case "gate_compiled":
				this.awaitingChecks = event.checks > 0;
				this.previousChecks = undefined;
				this.gatePassRatio = 0;
				this.emptyGate = event.checks === 0;
				this.phase = "gate";
				this.gate = (event.checkList ?? []).map((check) => ({
					name: check.name,
					status: "not_run",
					holdout: check.holdout,
				}));
				this.holdoutHidden = !(event.checkList ?? []).some((check) => check.holdout);
				break;
			case "strategy_tree":
				this.strategy = {
					rootId: event.tree.rootId,
					nodes: { ...event.tree.nodes },
					rationale: event.tree.rationale,
				};
				break;
			case "strategy_node":
				this.strategy.nodes[event.node.id] = event.node;
				break;
			case "worker_spawned": {
				this.workers.set(event.workerId, {
					id: event.workerId,
					status: "starting",
					turns: 0,
					lastAction: "spawned",
					costUsd: 0,
				});
				if (this.emptyGate && this.workers.size === 1) break;
				const node = this.strategy.nodes[event.spec.strategyId];
				this.#push({
					kind: "notice",
					text: `worker ${short(event.workerId)} started: ${node?.title ?? "the mission"}${event.spec.branch ? ` (${event.spec.branch})` : ""}`,
				});
				break;
			}
			case "worker_status": {
				const worker = this.workers.get(event.workerId);
				if (worker) worker.status = event.status;
				break;
			}
			case "worker_activity":
				if (event.activity === "retrying") {
					this.progress.retries++;
					this.progress.retryStartedAt = this.progress.updatedAt;
				}
				if (event.activity === "responding") this.progress.reply = undefined;
				this.modelActivity = event.activity;
				break;
			case "worker_turn": {
				this.modelActivity = "waiting";
				const worker = this.workers.get(event.workerId);
				if (worker) worker.turns = event.turn;
				break;
			}
			case "scout_report":
				this.status = `scouted: ${
					event.report.languages
						.map((language) => language.name)
						.slice(0, 3)
						.join(", ") || "no source files"
				}${event.report.commands.test ? ` · tests: ${event.report.commands.test}` : ""}`;
				break;
			case "assistant_delta": {
				if (event.text) this.modelActivity = "responding";
				let stream = event.append ? this.#streams.get(event.workerId) : undefined;
				// A clear or transcript eviction detaches the original line.
				if (!stream || (this.conversation.at(-1) !== stream.line && !this.conversation.includes(stream.line))) {
					const line: ConversationLine = { kind: "text", workerId: event.workerId, text: "" };
					this.#push(line);
					stream = { line, reply: { chars: 0 } };
					this.#streams.set(event.workerId, stream);
				}
				// Count code points once per delta. A surrogate pair may span two chunks.
				if (/^[\uDC00-\uDFFF]/.test(event.text) && /[\uD800-\uDBFF]$/.test(stream.line.text)) stream.reply.chars--;
				for (const _ of event.text) stream.reply.chars++;
				stream.line.text += event.text;
				this.progress.reply = stream.reply;
				break;
			}
			case "check_feedback": {
				const key = `${event.workerId}:${event.feedback.command}`;
				this.progress.checks.delete(key);
				this.progress.checks.set(key, event.feedback);
				break;
			}
			case "tool_progress": {
				const key = `${event.workerId}:${event.toolCallId}`;
				const active = this.#runningTools.get(key);
				if (!active) break;
				const updated = { ...active, preview: event.preview };
				this.#runningTools.set(key, updated);
				const line = this.conversation.findLast((item) => item.card === active);
				if (line) line.card = updated;
				break;
			}
			case "tool_call": {
				const key = `${event.card.workerId}:${event.card.toolCallId}`;
				const previous = this.#runningTools.get(key);
				const card = previous
					? {
							...event.card,
							startedAt: previous.startedAt,
							reason: event.card.reason ?? previous.reason,
							preview: event.card.preview ?? (event.card.head ? undefined : previous.preview),
						}
					: event.card;
				if (!previous) this.progress.calls++;
				if (card.status === "running") this.#runningTools.set(key, card);
				else {
					this.#runningTools.delete(key);
					const { name, label, reason, status, exitCode, durationMs, diffStat } = card;
					const failed = status === "error" || (exitCode !== undefined && exitCode !== 0);
					if (failed) this.progress.errors++;
					else if (
						editing.has(name) &&
						card.args?.dryRun !== true &&
						(!diffStat || diffStat.additions + diffStat.deletions > 0)
					)
						this.progress.edits++;
					if (name !== "finish") {
						this.progress.recent.unshift({ name, label, reason, status, exitCode, durationMs });
						if (this.progress.recent.length > 6) this.progress.recent.pop();
					}
				}
				this.modelActivity = "waiting";
				// Call IDs are local to each worker. Update only its matching in-flight card.
				const existing = previous && this.conversation.findLast((line) => line.card === previous);
				if (existing) {
					existing.card = card;
					existing.text = card.label;
				} else this.#push({ kind: "tool", workerId: card.workerId, text: card.label, card });
				if (event.card.name === "todo") {
					const items = (event.card.args as { items?: unknown } | undefined)?.items;
					if (Array.isArray(items)) {
						this.todos = items
							.filter(
								(item): item is TodoRow =>
									Boolean(item) &&
									typeof item === "object" &&
									typeof (item as TodoRow).text === "string" &&
									["pending", "in_progress", "completed", "cancelled"].includes(
										String((item as TodoRow).status),
									),
							)
							.map((item) => ({ text: item.text, status: item.status }));
					}
				}
				this.#streams.delete(event.card.workerId);
				break;
			}
			case "advisor_note":
				this.#push({ kind: "advisor", workerId: event.note.workerId, text: event.note.text, tag: event.note.tag });
				break;
			case "ledger_entry": {
				this.ledger.total += 1;
				this.ledger.byKind[event.entry.kind] += 1;
				if (event.entry.kind === "risk") this.ledger.risks += 1;
				if (event.entry.kind === "hypothesis" && event.entry.status === "open") this.ledger.openHypotheses += 1;
				const entry = event.entry as { kind: string; statement?: string; question?: string; summary?: string };
				this.recentLedger.push(`${entry.kind}: ${entry.statement ?? entry.question ?? entry.summary ?? ""}`);
				if (this.recentLedger.length > 50) this.recentLedger.shift();
				break;
			}
			case "ledger_summary":
				this.ledger = event.summary;
				break;
			case "verification":
				this.awaitingChecks = false;
				this.previousChecks = undefined;
				this.gate = [...event.result.visible, ...event.result.holdout].map((run) => ({
					name: run.name,
					status: run.status,
					holdout: event.result.holdout.includes(run),
					durationMs: run.durationMs,
				}));
				this.gatePassRatio = event.result.passRatio;
				this.holdoutHidden = event.result.holdout.length === 0;
				if (!this.gate.length) break;
				this.#push({
					kind: "verification",
					text: `${event.result.passed ? "PASSED" : "FAILED"} (${event.result.visible.filter((run) => run.status === "passed").length}/${event.result.visible.length} visible, ${event.result.holdout.length} holdout)`,
				});
				break;
			case "suspicion":
				this.#push({ kind: "notice", text: `integrity ${event.suspicion.severity}: ${event.suspicion.detail}` });
				break;
			case "budget_decision":
				this.budgetAction = { action: event.decision.action, reason: event.decision.reason };
				this.#push({ kind: "notice", text: `budget: ${event.decision.action} — ${event.decision.reason}` });
				break;
			case "steer":
				this.#push({ kind: "user", text: event.text });
				break;
			case "heartbeat": {
				const worker = this.workers.get(event.heartbeat.workerId);
				if (worker) {
					worker.lastAction = event.heartbeat.lastAction;
					worker.costUsd = event.heartbeat.costUsd;
				}
				break;
			}
			case "notice":
				if (event.text.startsWith("you: ")) this.#pushUserIfNew(event.text.slice(5));
				else
					this.#push({
						kind: "notice",
						text: event.level === "info" ? event.text : `${event.level}: ${event.text}`,
					});
				break;
			case "crash_recovered":
				this.#push({ kind: "notice", text: `recovered ${event.replayedEvents} events after a crash` });
				break;
			default:
				break;
		}
		return this;
	}

	#push(line: ConversationLine): void {
		this.conversation.push(line);
		if (this.#recent.length > 400) this.#earlier.push(...this.#recent.splice(0, this.#recent.length - 400));
	}

	#pushUserIfNew(text: string): void {
		const lastUser = [...this.conversation].reverse().find((line) => line.kind === "user");
		if (lastUser?.text === text) return;
		this.#push({ kind: "user", text });
	}

	/** Clears per-mission state so the same view can show the next mission. */
	reset(): void {
		this.#streams.clear();
		this.panel = undefined;
		this.progress = newProgress();
		this.#runningTools.clear();
		this.strategy = { rootId: "" as Id<"strategy">, nodes: {} };
		this.workers.clear();
		this.gate = [];
		this.previousChecks = undefined;
		this.awaitingChecks = false;
		this.emptyGate = false;
		this.gatePassRatio = 0;
		this.holdoutHidden = true;
		this.proof = undefined;
		this.budgetAction = undefined;
		this.recentLedger = [];
		this.todos = [];
		this.ledger = {
			...this.ledger,
			total: 0,
			byKind: {
				fact: 0,
				hypothesis: 0,
				decision: 0,
				evidence: 0,
				risk: 0,
				question: 0,
				artifact: 0,
				checkpoint: 0,
				candidate: 0,
			},
			openHypotheses: 0,
			risks: 0,
			unsupportedRatio: 0,
		};
		this.phase = "bootstrap";
		this.costUsd = 0;
	}

	/** Adds a local line (slash command output, prompts) to the transcript. */
	/** Workers in spawn order, so each gets a stable short badge (w1, w2, ...). */
	workerIndex(id: Id<"worker"> | undefined): number | undefined {
		if (!id) return undefined;
		let index = 0;
		for (const key of this.workers.keys()) {
			index += 1;
			if (key === id) return index;
		}
		return undefined;
	}

	note(text: string, kind: ConversationLine["kind"] = "notice"): void {
		this.#push({ kind, text });
	}

	/** Sends a steering message. Returns the text, or undefined when empty. */
	submitSteering(): string | undefined {
		const text = this.steering.trim();
		this.steering = "";
		return text.length > 0 ? text : undefined;
	}

	/** Handles one key or printable chunk from the input line. */
	handleInput(data: string): "submit" | "interrupt" | "toggle-ledger" | "none" {
		if (data === "\r" || data === "\n") return "submit";
		if (data === "\u001b") return "interrupt";
		if (matchesKey(data, "ctrl+k") || matchesKey(data, "super+k")) {
			this.steering = "";
			return "none";
		}
		if (data === "\u000c") return "toggle-ledger";
		if (data === "\u007f" || data === "\b") {
			this.steering = this.steering.slice(0, -1);
			return "none";
		}
		// Ignore escape sequences (arrow keys, mouse) rather than inserting them.
		if (data.startsWith("\u001b")) return "none";
		const printable = data.replace(/[\u0000-\u001f]/g, "");
		this.steering += printable;
		return "none";
	}

	/** The newest running tool, falling back to older parallel calls as each finishes. */
	activity(): { name: string; label: string; reason?: string; since: number } | undefined {
		const card = Array.from(this.#runningTools.values()).at(-1);
		return card
			? {
					name: card.name,
					label: card.label,
					reason: card.reason,
					since: Date.parse(card.startedAt) || this.startedAt,
				}
			: undefined;
	}

	/** Milestone nodes (titles `M1 …`) and how many have passed. */
	milestones(): { title: string; status: string }[] {
		return Object.values(this.strategy.nodes)
			.filter((node) => /^M\d+ /.test(node.title))
			.map((node) => ({ title: node.title, status: node.status }));
	}

	/** Approach nodes (titles `r.i …`), the attempts the mission has made. */
	approaches(): { title: string; status: string }[] {
		return Object.values(this.strategy.nodes)
			.filter((node) => /^\d+\.\d+ /.test(node.title))
			.map((node) => ({ title: node.title, status: node.status }));
	}

	/** Total wall clock since the mission started, for the header. */
	elapsedMs(now = Date.now()): number {
		return Math.max(0, now - this.startedAt);
	}
}

function short(id: string): string {
	const underscore = id.indexOf("_");
	return underscore < 0 ? id : `${id.slice(0, underscore)}_${id.slice(underscore + 1, underscore + 7)}`;
}
