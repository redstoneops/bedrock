// @bedrock/tui: the interactive Mission Control application.
//
// pi-tui owns the terminal: differential rendering means a streaming token only
// rewrites the lines that changed, and its Editor gives real line editing,
// history and paste handling. Bedrock owns the layout (the cockpit component)
// and the key bindings. The app never touches missions directly: surfaces feed
// it events and receive submissions, steering and interrupts through callbacks.

import type { BedrockEvent } from "@bedrock/protocol";
import {
	CombinedAutocompleteProvider,
	decodeKittyPrintable,
	Editor,
	type EditorTheme,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	ProcessTerminal,
	type SelectItem,
	type Terminal,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { BtwPopup, type SideQuestion } from "./btw-popup.ts";
import { commandHelp, commandsFor, shortcuts } from "./commands.ts";
import { InterruptConfirmation } from "./interrupt.ts";
import { livePanel } from "./live-panel.ts";
import { Picker, type PickerOptions } from "./picker.ts";
import { FRAME_MS, MissionControl, paint } from "./render.ts";
import { type SettingRow, type SettingsChoice, SettingsPanel } from "./settings.ts";
import { CYAN, GRAY } from "./style.ts";
import { toolDetails, toolText } from "./tool-cards.ts";
import { MissionView } from "./view.ts";
import { WELCOME_FRAMES, WELCOME_INTERVAL } from "./welcome.ts";

const EDITOR_THEME: EditorTheme = {
	borderColor: (text) => paint(text, GRAY),
	selectList: {
		selectedPrefix: (text) => paint(text, CYAN),
		selectedText: (text) => paint(text, CYAN),
		description: (text) => paint(text, GRAY),
		scrollInfo: (text) => paint(text, GRAY),
		noMatch: (text) => paint(text, GRAY),
	},
};

export { SLASH_HELP } from "./commands.ts";

export interface MissionAppOptions {
	/** Terminal to draw on; defaults to the process terminal. Tests pass a virtual one. */
	terminal?: Terminal;
	layout?: "mission" | "chat";
	/** A submission that is not a slash command and not an answer to a question. */
	onSubmit?: (text: string) => void;
	/** Esc during a task, or confirmed cancellation of a provider transition. */
	onInterrupt?: () => void;
	/** The user asked to leave. */
	onQuit?: () => void;
	/** Extra slash commands owned by the surface; return true when handled. */
	onCommand?: (command: string, args: string) => boolean;
	/** A submission made while the parallel Side Chat pane is focused. */
	onSideChat?: (question: string) => void;
	/** Prompts from earlier sessions, oldest first; ↑ in the editor recalls them. */
	history?: string[];
	/** Called with prompts to persist, excluding answers, secrets, login commands and history queries. */
	onHistory?: (text: string) => void;
	/** Ticks the clock and spinner; 0 disables (tests). */
	tickMs?: number;
}

/** Mission Control on a terminal. */
export class MissionApp {
	readonly view: MissionView;
	readonly terminal: Terminal;
	readonly tui: TuiMainScreen;
	readonly cockpit: MissionControl;
	readonly #mainEditor: Editor;
	readonly #sideEditor: Editor;
	readonly #recent = new Set<string>();
	#replyEditor?: Editor;
	#editorRows = 3;
	#options: MissionAppOptions;
	#ticker?: ReturnType<typeof setInterval>;
	#opening?: ReturnType<typeof setInterval>;
	#answer?: (text: string | undefined) => void;
	#secret?: string;
	#closePicker?: () => void;
	#allowAll = false;
	#permitQueue: Promise<void> = Promise.resolve();
	#interrupt = new InterruptConfirmation((hint) => {
		this.view.interruptHint = hint;
		this.tui.requestRender();
	});
	#btw?: BtwPopup;
	#guard = 0;
	#mouse = process.env.TERM !== "dumb" && process.env.BEDROCK_MOUSE !== "0";
	openBtw(text: string, ask: SideQuestion) {
		if (this.#closePicker || this.#answer) return;
		this.#interrupt.reset();
		const close = () => {
			this.#interrupt.reset();
			popup.dispose();
			overlay.hide();
			this.#btw = undefined;
			this.#closePicker = undefined;
			this.#guard = Date.now() + 950;
			this.#nextQuestion();
			this.tui.requestRender();
		};
		const popup = new BtwPopup(
			() => this.terminal.rows,
			() => this.tui.requestRender(),
			close,
			ask,
		);
		const overlay = this.tui.showOverlay(popup, { width: "80%", anchor: "center" });
		this.#btw = popup;
		this.#closePicker = close;
		popup.submit(text, ask);
	}
	#started = false;
	#asking = false;
	#askWaiters: Array<(show: boolean) => void> = [];

	constructor(options: MissionAppOptions = {}) {
		this.#options = options;
		this.view = new MissionView();
		this.view.animate =
			options.tickMs !== 0 &&
			process.env.TERM !== "dumb" &&
			process.env.BEDROCK_NO_ANIMATION !== "1" &&
			process.env.BEDROCK_REDUCED_MOTION !== "1";
		this.view.layout = options.layout ?? "mission";
		this.view.status =
			this.view.layout === "chat" ? "quick mode · no verification gate" : "describe a mission to start";
		this.terminal = options.terminal ?? new ProcessTerminal();
		this.tui = new TuiMainScreen(this.terminal);
		this.cockpit = new MissionControl(this.view);
		this.cockpit.input = false;
		this.#mainEditor = new Editor(this.tui, EDITOR_THEME, { paddingX: 1 });
		this.#sideEditor = new Editor(this.tui, EDITOR_THEME, { paddingX: 1 });
		const commands = new CombinedAutocompleteProvider(
			commandsFor(this.view.layout).map(({ name, description }) => ({ name, description })),
			process.cwd(),
			null,
		);
		for (const editor of [this.#mainEditor, this.#sideEditor]) {
			editor.setAutocompleteProvider({
				triggerCharacters: ["/"],
				getSuggestions: (lines, row, col, options) =>
					!this.#answer && row === 0 && /^\/\S*$/.test(lines[0]?.slice(0, col))
						? commands.getSuggestions(lines, row, col, { ...options, force: false })
						: Promise.resolve(null),
				applyCompletion: (...args) => commands.applyCompletion(...args),
			});
			editor.onSubmit = (text) => this.#submit(text);
		}
		for (const entry of options.history?.slice(-1000) ?? []) this.#remember(entry);
		// Reserve exactly as many rows as the editor currently needs (supports multi-line & autocomplete).
		this.cockpit.rows = () => {
			const width = Math.max(20, this.terminal.columns || 80);
			this.#editorRows = Math.max(3, (this.#replyEditor ?? this.editor).render(width).length);
			return Math.max(6, this.terminal.rows - this.#editorRows);
		};
		this.tui.addChild(this.cockpit);
		this.tui.addChild(this.editor);
		this.tui.setFocus(this.editor);
		this.tui.addInputListener((data) => this.#globalKey(data));
	}

	/** The main prompt and Side Chat have independent undo, cursor and paste state. */
	get editor(): Editor {
		return this.view.sideChat.focus === "sidechat" ? this.#sideEditor : this.#mainEditor;
	}

	#focusChat(focus: "sidechat" | "main"): void {
		if (focus === this.view.sideChat.focus || this.#replyEditor) return;
		this.tui.removeChild(this.editor);
		this.view.sideChat.focus = focus;
		if (focus === "sidechat") this.view.sideChat.unread = undefined;
		this.tui.addChild(this.editor);
		this.tui.setFocus(this.editor);
	}

	/** Takes over the terminal. */
	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.tui.start();
		if (this.#mouse) this.terminal.write("\x1b[?1000h\x1b[?1006h");
		if (
			this.view.animate &&
			!process.env.NO_COLOR &&
			!this.view.busy &&
			!this.view.conversation.length &&
			this.terminal.columns >= 52 &&
			this.terminal.rows >= 24
		) {
			const started = Date.now();
			this.view.welcomeFrame = 0;
			this.#opening = setInterval(() => {
				const frame = Math.max(
					(this.view.welcomeFrame ?? 0) + 1,
					Math.floor((Date.now() - started) / WELCOME_INTERVAL),
				);
				if (frame >= WELCOME_FRAMES || this.view.busy || this.view.conversation.length) this.#endOpening();
				else this.view.welcomeFrame = frame;
				this.tui.requestRender();
			}, WELCOME_INTERVAL);
			this.#opening.unref?.();
		}
		this.#syncTicker();
		this.tui.requestRender();
	}

	#endOpening(): void {
		if (!this.#opening) return;
		clearInterval(this.#opening);
		this.#opening = undefined;
		this.view.welcomeFrame = undefined;
	}

	/** No recurring redraws or timers after the opening light settles. A static indicator still refreshes the elapsed seconds. */
	#syncTicker(): void {
		const active = (this.view.busy && !this.view.interrupted && !this.view.accountPending) || this.view.sideChat.busy;
		if (active) this.#endOpening();
		const tick = this.#options.tickMs ?? (this.view.animate ? FRAME_MS : 1000);
		if (!this.#started || !active || tick <= 0) {
			if (this.#ticker) clearInterval(this.#ticker);
			this.#ticker = undefined;
		} else if (!this.#ticker) {
			this.#ticker = setInterval(() => {
				// pi-tui repaints the entire span between the first and last changed rows.
				// Update the counter with the clock so a delta can redraw just the transcript.
				const reply = this.view.progress.reply;
				if (reply) reply.displayed = reply.chars;
				this.tui.requestRender();
			}, tick);
			this.#ticker.unref?.();
		}
	}

	setSideChatBusy(busy: boolean): void {
		const side = this.view.sideChat;
		if (side.busy !== busy) this.#interrupt.reset();
		if (busy || !side.messages.length) side.unread = undefined;
		else if (side.busy && !side.open) {
			// A cancellation leaves the user message last, with nothing new to read.
			const role = side.messages.at(-1)?.role;
			if (role === "assistant" || role === "notice") side.unread = role;
		}
		side.busy = busy;
		// A new side question can replace a pending one without an idle transition.
		side.startedAt = busy ? Date.now() : undefined;
		this.#syncTicker();
		this.tui.requestRender();
	}

	/** Restores the terminal. The final screen stays in the scrollback. */
	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#endOpening();
		for (const finish of this.#askWaiters.splice(0)) finish(false);
		this.#interrupt.reset();
		this.#closePicker?.();
		this.#answer?.(undefined);
		this.#syncTicker();
		if (this.#mouse) this.terminal.write("\x1b[?1006l\x1b[?1000l");
		this.tui.stop();
	}

	/** Feeds one protocol event into the view and schedules a render. */
	apply(event: BedrockEvent): void {
		if (event.type === "mission_start") this.view.reset();
		if (event.type === "mission_finish") this.#interrupt.reset();
		this.view.apply(event);
		const reply = this.view.progress.reply;
		if (this.#ticker && event.type === "assistant_delta" && reply && !reply.displayed) reply.displayed = reply.chars;
		const panel = this.view.panel;
		if (panel?.toolsQuery !== undefined && (event.type === "tool_call" || event.type === "tool_progress"))
			panel.toolsWidth = undefined;
		if (event.type === "mission_start" || event.type === "mission_finish") this.#syncTicker();
		this.tui.requestRender();
	}

	/** Adds a local line and renders. */
	note(text: string): void {
		this.view.note(text);
		this.tui.requestRender();
	}

	setCost(usd: number, budgetUsd?: number): void {
		this.view.costUsd = usd;
		if (budgetUsd !== undefined) this.view.budgetUsd = budgetUsd;
		if (this.view.panel?.live === "cost") this.tui.requestRender();
	}

	/** Shows longer command output without truncating the transcript. */
	showPanel(title: string, lines: string[]): void {
		this.view.panel = { title, lines, offset: 0 };
		this.tui.requestRender();
	}

	/** Keep a job log current even between prompts. Do not keep the event loop alive. */
	showJobPanel(title: string, read: () => { lines: string[]; running: boolean }): void {
		const first = read();
		this.showPanel(title, first.lines);
		const panel = this.view.panel;
		const update = () => {
			if (!this.#started || !panel || this.view.panel !== panel) return;
			const { lines, running } = read();
			panel.lines = lines;
			this.tui.requestRender();
			if (running) setTimeout(update, 500).unref();
		};
		if (first.running) setTimeout(update, 500).unref();
	}

	/** True after the human chose "allow all" in a permission popup; later requests pass without asking. */
	get allowAll(): boolean {
		return this.#allowAll;
	}

	/** Grants every later permission request in this session (also set by --dangerously-skip-permissions). */
	setAllowAll(value: boolean): void {
		this.#allowAll = value;
	}

	/**
	 * A permission popup: allow once, deny, or allow everything for the rest of the session.
	 * Resolves true when the action may run. Esc counts as deny.
	 */
	async permit(title: string, detail: string, signal?: AbortSignal): Promise<boolean> {
		if (this.#allowAll) return true;
		// Parallel workers may ask at the same time; queue so every request gets its own popup.
		const previous = this.#permitQueue;
		let release: () => void = () => {};
		this.#permitQueue = new Promise((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			if (this.#allowAll) return true;
			this.view.note(`permission: ${title} — ${detail}`);
			const choice = await this.choose(
				`Permission · ${title}`,
				[
					{ value: "allow", label: "Allow", description: detail.slice(0, 120) },
					{
						value: "deny",
						label: "Don't allow",
						description: "The agent is told it was refused and must work around it",
					},
					{ value: "all", label: "Allow all", description: "Approve every request for the rest of this session" },
				],
				signal,
			);
			if (choice === "all") {
				this.#allowAll = true;
				this.view.access = this.view.access ? `${this.view.access} · allow-all` : "allow-all";
				this.view.note("permissions: allowing everything for the rest of this session");
			}
			this.view.note(`permission ${choice === "deny" || !choice ? "denied" : "granted"}: ${title}`);
			this.tui.requestRender();
			return choice === "allow" || choice === "all";
		} finally {
			release();
		}
	}

	/** Opens a searchable picker without putting the typed filter into the editor history. */
	choose(
		title: string,
		items: readonly SelectItem[],
		signal?: AbortSignal,
		pickerOptions?: PickerOptions,
	): Promise<string | undefined> {
		return this.#pick<string>(
			(height, hint, close) => new Picker(title, items, height, close, { ...pickerOptions, interruptHint: hint }),
			signal,
		);
	}

	chooseSetting(rows: readonly SettingRow[]): Promise<SettingsChoice | undefined> {
		return this.#pick<SettingsChoice>(
			(height, hint, close) => new SettingsPanel(rows, this.view.layout, height, hint, close),
		);
	}

	#pick<T>(
		create: (
			height: () => number,
			hint: () => string | undefined,
			close: (value?: T) => void,
		) => Picker | SettingsPanel,
		signal?: AbortSignal,
	): Promise<T | undefined> {
		if (signal?.aborted || this.#answer || this.#closePicker) return Promise.resolve(undefined);
		this.view.panel = undefined;
		return new Promise((resolve) => {
			this.#interrupt.reset();
			this.view.pickerOpen = true;
			const close = (value?: T) => {
				this.#interrupt.reset();
				this.view.pickerOpen = false;
				signal?.removeEventListener("abort", cancel);
				this.#closePicker = undefined;
				overlay.hide();
				resolve(value);
				this.#nextQuestion();
			};
			const cancel = () => close();
			// A centered picker needs the same space above and below. Leave the
			// editor and access row visible even after a resize.
			const height = () => this.terminal.rows - 2 * (this.#editorRows + 1);
			const hint = () =>
				this.view.interruptHint ??
				(!this.#asking && this.#askWaiters.length ? " Question waiting · Esc to answer" : undefined);
			const picker = create(height, hint, close);
			const overlay = this.tui.showOverlay(picker, {
				width: "85%",
				minWidth: 72,
				maxHeight: "95%",
				anchor: "center",
			});
			this.#closePicker = cancel;
			signal?.addEventListener("abort", cancel, { once: true });
		});
	}

	setBusy(busy: boolean, status?: string): void {
		if (this.view.busy !== busy) this.#interrupt.reset();
		if (busy && !this.view.busy) this.view.beginWork();
		else if (!busy) this.view.endWork();
		this.#syncTicker();
		if (status !== undefined) this.view.status = status;
		this.tui.requestRender();
	}

	#nextQuestion(): void {
		if (!this.#askWaiters.length) return;
		// Let the selected command open its next picker first.
		queueMicrotask(() => {
			if (!this.#asking && !this.#closePicker && !this.#answer) this.#askWaiters.shift()?.(true);
		});
	}

	/** Shows a prompt (picking among suggested options or entering custom text; Esc resolves undefined). */
	ask(question: string, options?: string[], signal?: AbortSignal): Promise<string | undefined> {
		if (signal?.aborted) return Promise.resolve(undefined);
		if (this.#asking || this.#closePicker || this.#answer) {
			return new Promise((resolve) => {
				const onAbort = () => {
					const idx = this.#askWaiters.indexOf(finish);
					if (idx >= 0) this.#askWaiters.splice(idx, 1);
					finish(false);
					this.tui.requestRender();
				};
				const finish = (show: boolean) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(show ? this.ask(question, options, signal) : undefined);
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				this.#askWaiters.push(finish);
				this.tui.requestRender();
			});
		}
		this.#asking = true;
		return this.#ask(question, options, false, signal).finally(() => {
			this.#asking = false;
			this.#nextQuestion();
		});
	}

	/** Keeps sensitive input out of the Editor, its history and the transcript. */
	askSecret(question: string, signal?: AbortSignal): Promise<string | undefined> {
		return this.#ask(`${question} (input hidden)`, undefined, true, signal);
	}

	#ask(
		question: string,
		options: string[] | undefined,
		secret: boolean,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (signal?.aborted || this.#answer) return Promise.resolve(undefined);
		this.view.panel = undefined;
		this.view.question = options?.length ? `${question} [${options.join(" / ")}]` : question;
		this.view.note(`question: ${this.view.question}`);
		this.tui.requestRender();
		if (!secret && options && options.length > 0) {
			const CUSTOM_SENTINEL = "__bedrock_custom_answer__";
			const items: SelectItem[] = [
				...options.map((opt, index) => ({
					value: opt,
					label: opt,
					description: `Option ${index + 1}`,
				})),
				{
					value: CUSTOM_SENTINEL,
					label: "✎ Custom answer…",
					description: "Switch to the editor to type a custom response",
				},
			];
			return this.choose(`Prompt · ${question}`, items, signal, { allowCustom: true }).then((picked) => {
				if (picked === CUSTOM_SENTINEL) {
					return this.#promptEditor(`${question} (custom reply)`, false, signal);
				}
				this.view.question = undefined;
				this.tui.requestRender();
				return picked;
			});
		}
		return this.#promptEditor(this.view.question, secret, signal);
	}

	#promptEditor(questionText: string, secret: boolean, signal?: AbortSignal): Promise<string | undefined> {
		if (signal?.aborted || this.#answer) {
			this.view.question = undefined;
			this.tui.requestRender();
			return Promise.resolve(undefined);
		}
		this.#interrupt.reset();
		if (secret) this.#secret = "";
		// Keep the draft editor intact, including its undo state, paste markers and cursor.
		const reply = new Editor(this.tui, EDITOR_THEME, { paddingX: 1 });
		if (!secret) reply.onSubmit = (text) => this.#answer?.(text.trim());
		this.#replyEditor = reply;
		this.tui.removeChild(this.editor);
		this.tui.addChild(reply);
		this.tui.setFocus(reply);
		this.view.question = questionText;
		this.tui.requestRender();
		return new Promise((resolve) => {
			const cancel = () => this.#answer?.(undefined);
			this.#answer = (text) => {
				this.#interrupt.reset();
				signal?.removeEventListener("abort", cancel);
				this.view.question = undefined;
				this.#secret = undefined;
				this.#answer = undefined;
				this.#replyEditor = undefined;
				this.tui.removeChild(reply);
				this.tui.addChild(this.editor);
				this.tui.setFocus(this.editor);
				this.tui.requestRender();
				resolve(text);
				this.#nextQuestion();
			};
			signal?.addEventListener("abort", cancel, { once: true });
		});
	}

	#remember(text: string): boolean {
		if (!text.trim() || /^\s*\/(?:login|history)(?:\s|$)/i.test(text)) return false;
		this.#mainEditor.addToHistory(text);
		this.#sideEditor.addToHistory(text);
		// The CLI limits saved entries to 20,000 characters.
		if (text.length > 20_000) return true;
		this.#recent.delete(text);
		this.#recent.add(text);
		if (this.#recent.size > 1000) {
			const oldest = this.#recent.values().next().value;
			if (oldest !== undefined) this.#recent.delete(oldest);
		}
		return true;
	}

	// Search inspiration: Codex chat_composer_history.rs (Apache-2.0). Arrow history stays separate.
	async #history(query = ""): Promise<void> {
		const entries = Array.from(this.#recent).reverse();
		if (!entries.length) {
			this.note("No saved prompts yet. Send a prompt first.");
			return;
		}
		const chosen = await this.choose(
			"History · Enter to edit",
			entries.map((value) => ({ value, label: toolText(value).replace(/\s+/gu, " ") })),
			undefined,
			{ initialQuery: toolText(query) },
		);
		if (chosen !== undefined) {
			this.editor.setText(chosen);
			this.tui.requestRender();
		}
	}

	#submit(text: string): void {
		if (this.#answer) return;
		const trimmed = text.trim();
		this.editor.setText("");
		if (trimmed.length === 0) return;
		if (this.#remember(trimmed)) this.#options.onHistory?.(trimmed);
		if (trimmed.startsWith("/")) {
			const boundary = trimmed.search(/\s/);
			this.runCommand(
				trimmed.slice(1, boundary < 0 ? undefined : boundary).toLowerCase(),
				boundary < 0 ? "" : trimmed.slice(boundary).trim(),
			);
			return;
		}
		this.view.panel = undefined;
		if (this.view.sideChat.open && this.view.sideChat.focus === "sidechat") {
			this.view.sideChat.scroll = 0;
			this.view.sideChat.messages.push({ role: "user", text: trimmed });
			this.#options.onSideChat?.(trimmed);
			this.tui.requestRender();
			return;
		}
		this.view.scroll = 0;
		if (this.view.busy) {
			this.view.note(`(steering) ${trimmed}`, "user");
		} else {
			// Echo immediately so the unified transcript UI updates the instant the user submits.
			this.view.note(trimmed, "user");
			if (this.view.layout === "mission") {
				this.view.reset();
				this.view.goal = trimmed;
			}
			this.setBusy(true, this.view.layout === "chat" ? "thinking…" : "starting mission…");
		}
		this.#options.onSubmit?.(trimmed);
		this.tui.requestRender();
	}

	runCommand(command: string, args = ""): void {
		if (this.#options.onCommand?.(command, args)) {
			this.tui.requestRender();
			return;
		}
		switch (command) {
			case "history":
				void this.#history(args);
				break;
			case "help":
				this.showPanel("COMMANDS  ·  Ctrl+P to run  ·  /help <topic>", commandHelp(this.view.layout, args));
				break;
			case "shortcuts":
				this.showPanel("KEYBOARD SHORTCUTS", shortcuts(this.view.layout));
				break;
			case "progress":
				this.view.panel = { title: "PROGRESS", progress: true, lines: [], offset: 0 };
				break;
			case "tools":
				this.view.panel = {
					title: "TOOL CALLS · newest first",
					lines: toolDetails(this.view, args, this.terminal.columns),
					offset: 0,
					toolsQuery: args,
					toolsWidth: this.terminal.columns,
				};
				break;
			case "tasks":
			case "cost":
			case "status":
			case "checks":
				this.view.panel = { ...livePanel(this.view, command), live: command, offset: 0 };
				break;
			case "agents":
				this.view.expanded = this.view.expanded === "agents" ? "none" : "agents";
				break;
			case "ledger":
				this.view.expanded = this.view.expanded === "ledger" ? "none" : "ledger";
				break;
			case "sidebar":
				this.view.expanded = this.view.expanded === "sidebar" ? "none" : "sidebar";
				break;
			case "gate":
				if (this.view.gate.length === 0) this.view.note("No automated checks recorded.");
				for (const row of this.view.gate)
					this.view.note(`${row.status === "passed" ? "✓" : "✗"} ${row.name}${row.holdout ? " (holdout)" : ""}`);
				break;
			case "clear":
				this.view.conversation = [];
				break;
			case "sidechat": {
				const arg = args.trim();
				if (arg === "close" || arg === "off") {
					this.view.sideChat.open = false;
					this.#focusChat("main");
				} else if (arg === "clear") {
					this.view.sideChat.scroll = 0;
					this.view.sideChat.messages = [];
					this.view.sideChat.unread = undefined;
				} else if (arg === "main") {
					if (this.view.sideChat.open) this.#focusChat("main");
				} else if (arg) {
					this.view.sideChat.open = true;
					this.#focusChat("sidechat");
					this.view.sideChat.scroll = 0;
					this.view.sideChat.messages.push({ role: "user", text: arg });
					this.#options.onSideChat?.(arg);
				} else {
					this.view.sideChat.open = !this.view.sideChat.open;
					this.#focusChat(this.view.sideChat.open ? "sidechat" : "main");
				}
				break;
			}
			case "quit":
			case "exit":
				this.#options.onQuit?.();
				break;
			default:
				this.view.note(`unknown command /${command}; try /help`);
		}
		this.tui.requestRender();
	}

	#globalKey(data: string): { consume?: boolean; data?: string } | undefined {
		this.#endOpening();
		// Kitty can send press, repeat and release separately for the same key.
		if (isKeyRelease(data)) return undefined;
		if (matchesKey(data, "ctrl+c")) {
			if (isKeyRepeat(data)) return { consume: true };
			if (this.#closePicker || this.#answer) {
				if (this.#interrupt.press("cancel")) {
					if (this.#closePicker) this.#closePicker();
					else this.#answer?.(undefined);
				}
			} else if (this.view.accountPending) {
				if (this.#interrupt.press("interrupt")) this.#options.onInterrupt?.();
			} else {
				const action = this.#interrupt.pressEditor();
				if (action === "clear") this.editor.setText("");
				if (action === "quit") this.#options.onQuit?.();
			}
			return { consume: true };
		}
		this.#interrupt.reset();
		if (matchesKey(data, "ctrl+k") || matchesKey(data, "super+k")) {
			if (this.#btw) return undefined;
			// Let the picker clear its own filter with its existing Ctrl+U binding.
			if (this.#closePicker) return { data: "\x15" };
			if (this.#secret !== undefined) this.#secret = "";
			else if (this.#replyEditor) this.#replyEditor.setText("");
			else if (!this.view.accountPending) this.editor.setText("");
			this.tui.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "escape") && Date.now() < this.#guard) {
			this.#guard = Date.now() + 950;
			return { consume: true };
		}
		const mouse = /^\u001b\[<(\d+);\d+;\d+([Mm])$/.exec(data);
		if (mouse) {
			const button = Number(mouse[1]) & 67;
			if (mouse[2] === "M" && (button === 64 || button === 65)) {
				const delta = button === 64 ? 3 : -3;
				const side = this.view.sideChat;
				const panel = this.view.panel;
				if (this.#btw) this.#btw.scroll(-delta);
				else if (!this.#closePicker) {
					if (panel) panel.offset = Math.max(0, panel.offset - delta);
					else if (side.focus === "sidechat") side.scroll = Math.max(0, (side.scroll ?? 0) + delta);
					else this.view.scroll = Math.max(0, this.view.scroll + delta);
				}
				this.tui.requestRender();
			}
			return { consume: true };
		}
		if (this.#closePicker) return undefined;
		// During asynchronous provider transitions, keystrokes must not reach history or a worker.
		if (this.view.accountPending && !this.#answer) {
			if (matchesKey(data, "escape")) this.#options.onInterrupt?.();
			return { consume: true };
		}
		if (
			!this.#answer &&
			this.editor.isShowingAutocomplete() &&
			(matchesKey(data, "escape") || matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
		)
			return undefined;
		// pi-tui clears the draft, undo and paste registry before invoking onSubmit.
		// Steering a cancelled turn cannot reliably deliver a new prompt.
		if (
			this.view.busy &&
			this.view.interrupted &&
			!this.#answer &&
			this.editor === this.#mainEditor &&
			matchesKey(data, "enter") &&
			!this.editor.getText().trimStart().startsWith("/")
		)
			return { consume: true };
		if (!this.#answer && matchesKey(data, "ctrl+r")) {
			void this.#history();
			return { consume: true };
		}
		if (!this.#answer && matchesKey(data, "ctrl+p")) {
			const commands = commandsFor(this.view.layout).map(({ name, description }) => ({
				value: name,
				label: `/${name}`,
				description,
			}));
			void this.choose("Bedrock · commands", [
				...commands,
				{ value: "install-skill", label: "/skills add", description: "Install a local Markdown skill" },
			]).then((command) => {
				if (command && ["goal", "cheering-goal", "auto-improve", "btw", "install-skill"].includes(command)) {
					const prefix = command === "install-skill" ? "/skills add" : `/${command}`;
					// setText clears pi's paste registry, so expand markers before replacing the draft.
					this.editor.setText(`${prefix} ${this.editor.getExpandedText()}`);
					this.tui.requestRender();
				} else if (command) this.runCommand(command, "");
			});
			return { consume: true };
		}
		if (this.view.panel) {
			if (matchesKey(data, "escape")) {
				this.view.panel = undefined;
				this.tui.requestRender();
				return { consume: true };
			}
			const { pageSize: page, last } = this.view.panel.viewport ?? {
				pageSize: 1,
				last: Math.max(0, this.view.panel.lines.length - 1),
			};
			if (matchesKey(data, "home") || matchesKey(data, "end")) {
				this.view.panel.offset = matchesKey(data, "home") ? 0 : last;
				this.tui.requestRender();
				return { consume: true };
			}
			const delta = matchesKey(data, "up")
				? -1
				: matchesKey(data, "down")
					? 1
					: matchesKey(data, "pageUp")
						? -page
						: matchesKey(data, "pageDown")
							? page
							: 0;
			if (delta !== 0) {
				this.view.panel.offset = Math.max(0, Math.min(last, this.view.panel.offset + delta));
				this.tui.requestRender();
				return { consume: true };
			}
			// Leave the panel when the user starts another command or prompt.
			this.view.panel = undefined;
			this.tui.requestRender();
		}
		// While following the transcript, End belongs to the editor.
		const side = this.view.sideChat.focus === "sidechat" ? this.view.sideChat : undefined;
		const scroll = side ? (side.scroll ?? 0) : this.view.scroll;
		if (
			!this.#closePicker &&
			(matchesKey(data, "pageUp") || matchesKey(data, "pageDown") || (matchesKey(data, "end") && scroll > 0))
		) {
			const page = side ? (side.pageSize ?? 1) : Math.max(3, this.terminal.rows - 10);
			const next = matchesKey(data, "end") ? 0 : Math.max(0, scroll + (matchesKey(data, "pageUp") ? page : -page));
			if (side) side.scroll = next;
			else this.view.scroll = next;
			this.tui.requestRender();
			return { consume: true };
		}
		if (this.#secret !== undefined) {
			if (matchesKey(data, "escape")) this.#answer?.(undefined);
			else if (matchesKey(data, "enter")) this.#answer?.(this.#secret);
			else if (matchesKey(data, "backspace")) this.#secret = Array.from(this.#secret).slice(0, -1).join("");
			else {
				const text = decodeKittyPrintable(data) ?? data.replace(/^\x1b\[200~|\x1b\[201~$/g, "");
				if (!/[\x00-\x1f\x7f-\x9f]/.test(text)) this.#secret += text;
			}
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			if (this.#answer) {
				this.#answer(undefined);
				return { consume: true };
			}
			if (this.view.sideChat.open && this.view.sideChat.focus === "sidechat") {
				this.#focusChat("main");
				this.tui.requestRender();
				return { consume: true };
			}
			if (this.view.busy) {
				if (this.view.interrupted) return { consume: true };
				this.view.interrupted = true;
				this.#syncTicker();
				this.view.note("interrupting… (the mission stops after the current step)");
				this.#options.onInterrupt?.();
				this.tui.requestRender();
				return { consume: true };
			}
			return undefined;
		}
		if (matchesKey(data, "ctrl+o")) {
			if (this.#answer) return { consume: true };
			if (!this.view.sideChat.open) {
				this.view.sideChat.open = true;
				this.#focusChat("sidechat");
			} else {
				this.#focusChat(this.view.sideChat.focus === "sidechat" ? "main" : "sidechat");
			}
			this.tui.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+l")) {
			this.view.expanded = this.view.expanded === "ledger" ? "none" : "ledger";
			this.tui.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+b")) {
			this.view.expanded = this.view.expanded === "sidebar" ? "none" : "sidebar";
			this.tui.requestRender();
			return { consume: true };
		}
		return undefined;
	}
}
