import type { RunActivity } from "./run-activity.ts";

export type TranscriptBlock =
	| { kind: "task"; text: string }
	| { kind: "text"; text: string; streaming: boolean }
	| { kind: "thinking"; text: string }
	| {
			kind: "toolCall";
			toolCallId?: string;
			toolName: string;
			args: Record<string, unknown>;
			live?: boolean;
			elapsedMs?: number;
	  }
	| { kind: "toolResult"; toolCallId: string; toolName: string; text: string; isError: boolean }
	| { kind: "notice"; text: string; level?: "warning" | "error" };

const MAX_TRANSCRIPT_BLOCKS = 500;
const MAX_BLOCK_BYTES = 8192;
const TOOL_RESULT_MAX_LINES = 8;
const TOOL_RESULT_MAX_BYTES = 1024;

function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLive(run: RunActivity): boolean {
	return run.status === "pending" || run.status === "running";
}

export function filterRuns(runs: RunActivity[], filter?: string): RunActivity[] {
	const query = filter?.trim().toLowerCase();
	const matched = query
		? runs.filter(
				(run) => run.agent.toLowerCase().includes(query) || run.id.toLowerCase().includes(query),
			)
		: [...runs];
	return matched.sort((a, b) => {
		const aLive = isLive(a);
		const bLive = isLive(b);
		if (aLive !== bLive) return aLive ? -1 : 1;
		if (aLive) return b.startedAt - a.startedAt;
		return (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
	});
}

function truncateUtf8(text: string, maxBytes: number, suffix: string): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const target = maxBytes - Buffer.byteLength(suffix, "utf8");
	if (target <= 0) return suffix.slice(0, maxBytes);
	let output = "";
	let bytes = 0;
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (bytes + charBytes > target) break;
		output += char;
		bytes += charBytes;
	}
	return output + suffix;
}

function previewToolResult(content: unknown): string {
	const labels: string[] = [];
	const textLines: string[] = [];
	if (typeof content === "string") {
		textLines.push(...content.split("\n"));
	} else if (Array.isArray(content)) {
		for (const item of content) {
			if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
				textLines.push(...item.text.split("\n"));
			} else if (isRecord(item) && item.type === "image") {
				labels.push("[image]");
			} else {
				labels.push("[content]");
			}
		}
	} else if (isRecord(content) && typeof content.text === "string") {
		textLines.push(...content.text.split("\n"));
	}

	let lines = labels.length > 0 ? [labels.join(" "), ...textLines] : textLines;
	const omitted = lines.length > TOOL_RESULT_MAX_LINES;
	lines = lines.slice(0, TOOL_RESULT_MAX_LINES);
	if (omitted && lines.length === TOOL_RESULT_MAX_LINES) {
		lines[lines.length - 1] = `${lines[lines.length - 1]} …`;
	}
	return truncateUtf8(lines.join("\n"), TOOL_RESULT_MAX_BYTES, " …");
}

export function buildTranscriptBlocks(
	run: RunActivity,
	showThinking: boolean,
	now = Date.now(),
): TranscriptBlock[] {
	const blocks: TranscriptBlock[] = [{ kind: "task", text: run.task }];

	for (const message of run.messages) {
		if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "text") {
					blocks.push({ kind: "text", text: part.text, streaming: false });
				} else if (part.type === "thinking") {
					if (showThinking) blocks.push({ kind: "thinking", text: part.thinking });
				} else if (part.type === "toolCall") {
					blocks.push({
						kind: "toolCall",
						toolCallId: part.id,
						toolName: part.name,
						args: part.arguments as Record<string, unknown>,
					});
				}
			}
		} else if (message.role === "toolResult") {
			blocks.push({
				kind: "toolResult",
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				text: previewToolResult(message.content),
				isError: message.isError,
			});
		}
	}

	for (const [, draft] of Array.from(run.draft.entries()).sort((a, b) => a[0] - b[0])) {
		if (draft.kind === "text") {
			blocks.push({ kind: "text", text: draft.text, streaming: run.status === "running" });
		} else if (showThinking) {
			blocks.push({ kind: "thinking", text: draft.text });
		}
	}

	for (const [, draft] of Array.from(run.toolDrafts.entries()).sort((a, b) => a[0] - b[0])) {
		blocks.push({
			kind: "toolCall",
			toolCallId: draft.toolCallId,
			toolName: draft.toolName,
			args: draft.args ?? {},
			live: true,
			elapsedMs: now - draft.startedAt,
		});
	}

	if (run.currentTool) {
		const existing = blocks.find(
			(block): block is Extract<TranscriptBlock, { kind: "toolCall" }> =>
				block.kind === "toolCall" && block.toolCallId === run.currentTool?.toolCallId,
		);
		if (existing) {
			existing.live = true;
			existing.elapsedMs = now - run.currentTool.startedAt;
		} else {
			blocks.push({
				kind: "toolCall",
				toolCallId: run.currentTool.toolCallId,
				toolName: run.currentTool.toolName,
				args: run.currentTool.args,
				live: true,
				elapsedMs: now - run.currentTool.startedAt,
			});
		}
	}

	const failed = run.status === "failed" || run.status === "aborted";
	if (failed && run.errorMessage) {
		blocks.push({ kind: "notice", text: `Error: ${run.errorMessage}`, level: "error" });
	}
	if (run.stderrTail.length > 0) {
		blocks.push({
			kind: "notice",
			text: `stderr: ${run.stderrTail.join("\n")}`,
			level: failed ? "error" : "warning",
		});
	}
	return blocks;
}

export function capTranscriptBlocks(blocks: TranscriptBlock[]): TranscriptBlock[] {
	const kept =
		blocks.length > MAX_TRANSCRIPT_BLOCKS
			? [
					{ kind: "notice" as const, text: "⚠ earlier output omitted" },
					...blocks.slice(-MAX_TRANSCRIPT_BLOCKS),
				]
			: blocks;

	return kept.map((block) => {
		if (
			block.kind === "task" ||
			block.kind === "text" ||
			block.kind === "toolResult" ||
			block.kind === "notice"
		) {
			const text = truncateUtf8(block.text, MAX_BLOCK_BYTES, "\n… (truncated)");
			if (text !== block.text) return { ...block, text };
		}
		return block;
	});
}
