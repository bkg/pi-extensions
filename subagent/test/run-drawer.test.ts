import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildTranscriptBlocks,
	capTranscriptBlocks,
	filterRuns,
	type TranscriptBlock,
} from "../run-drawer.ts";
import { RunRegistry } from "../run-activity.ts";
import {
	assistantMessage,
	makeActivity,
	messageEnd,
	textDelta,
	toolcallStart,
	toolStart,
} from "./run-fixtures.ts";

test("filterRuns orders live first, finished newest-first, and matches agent or id", () => {
	const runs = new RunRegistry();
	const old = runs.create({ id: "tc:d:0", toolCallId: "tc", agent: "scout", task: "a", status: "pending" }, 0);
	old.start(0);
	runs.finish("tc:d:0", "completed", undefined, 100);
	runs.create({ id: "tc:d:1", toolCallId: "tc", agent: "worker", task: "b", status: "pending" }, 200);
	runs.create({ id: "tc:d:2", toolCallId: "tc", agent: "reviewer", task: "c" }, 300);
	const ordered = filterRuns(runs.list());
	assert.deepEqual(
		ordered.map((r) => r.agent),
		["reviewer", "worker", "scout"],
	);
	assert.deepEqual(
		filterRuns(runs.list(), "WORK").map((r) => r.agent),
		["worker"],
	);
	assert.deepEqual(
		filterRuns(runs.list(), "d:1").map((r) => r.agent),
		["worker"],
	);
	runs.dispose();
});

test("buildTranscriptBlocks keeps order, hides thinking, and includes live tool calls once", () => {
	const run = makeActivity({}, 0);
	run.ingest(
		messageEnd(
			assistantMessage([
				{ type: "thinking", thinking: "secret" },
				{ type: "text", text: "hello" },
				{ type: "toolCall", id: "t1", name: "grep", arguments: { pattern: "x", path: "src" } },
			]),
		),
		1,
	);
	run.ingest(toolStart("t1", "grep", { pattern: "x", path: "src" }), 2);
	run.ingest(
		messageEnd({
			role: "toolResult",
			toolCallId: "t1",
			toolName: "grep",
			content: [{ type: "text", text: "src/a.ts:1:x" }],
			isError: false,
			timestamp: 3,
		}),
		3,
	);
	run.ingest(textDelta("partial"), 4);
	const blocks = buildTranscriptBlocks(run, false, 4_000);
	assert.deepEqual(
		blocks.map((b) => b.kind),
		["task", "text", "toolCall", "toolResult", "text"],
	);
	assert.equal((blocks.find((b) => b.kind === "toolCall") as any).live, true);
	assert.equal((blocks.at(-1) as { streaming: boolean }).streaming, true);
	assert.ok(!blocks.some((b) => b.kind === "thinking"));
	assert.ok(buildTranscriptBlocks(run, true, 4_000).some((b) => b.kind === "thinking"));
	run.finish("completed", undefined, 5_000);
	assert.equal((buildTranscriptBlocks(run, false, 6_000).at(-1) as { streaming: boolean }).streaming, false);
});

test("streaming toolcall draft becomes a live toolCall block", () => {
	const run = makeActivity({}, 0);
	run.ingest(toolcallStart("c1", "grep"), 1);
	const block = buildTranscriptBlocks(run, false, 2_000).find((b) => b.kind === "toolCall") as any;
	assert.equal(block.toolName, "grep");
	assert.equal(block.live, true);
});

test("tool result preview is capped at 8 lines and 1 KB bytes; non-text blocks are labeled", () => {
	const run = makeActivity();
	run.ingest(
		messageEnd({
			role: "toolResult",
			toolCallId: "t",
			toolName: "bash",
			content: [
				{ type: "text", text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") },
				{ type: "image", data: "", mimeType: "image/png" },
			],
			isError: true,
			timestamp: 1,
		}),
	);
	const block = buildTranscriptBlocks(run, false).find((b) => b.kind === "toolResult") as {
		text: string;
		isError: boolean;
	};
	assert.equal(block.text.split("\n").length <= 8, true);
	assert.equal(Buffer.byteLength(block.text, "utf8") <= 1024, true);
	assert.match(block.text, /\[image\]/);
	assert.equal(block.isError, true);
});

test("failed run appends error and stderr notices; non-text blocks show [content]", () => {
	const run = makeActivity();
	run.addStderr("warn line\n");
	run.ingest(
		messageEnd({
			role: "toolResult",
			toolCallId: "t",
			toolName: "custom",
			content: [{ type: "text", text: "ok" }, { type: "data", foo: 1 }],
			isError: false,
			timestamp: 1,
		}),
	);
	run.finish("failed", "boom", 10);
	const blocks = buildTranscriptBlocks(run, false, 20);
	const toolResult = blocks.find((b) => b.kind === "toolResult") as { text: string };
	assert.match(toolResult.text, /\[content\]/);
	const notices = blocks.filter((b) => b.kind === "notice") as { text: string; level?: string }[];
	assert.equal(notices.length, 2);
	assert.match(notices[0].text, /Error: boom/);
	assert.equal(notices[0].level, "error");
	assert.match(notices[1].text, /stderr: warn line/);
});

test("capTranscriptBlocks keeps the last 500 blocks, flags the cut, and caps block bytes", () => {
	const blocks = Array.from({ length: 600 }, (_, i) => ({ kind: "notice" as const, text: `n${i}` }));
	const capped = capTranscriptBlocks(blocks);
	assert.equal(capped.length, 501);
	assert.equal(capped[0].kind, "notice");
	assert.match(capped[0].text, /earlier output omitted/);
	assert.equal((capped.at(-1) as { text: string }).text, "n599");

	const huge = capTranscriptBlocks([{ kind: "text", text: "x".repeat(9000), streaming: false }]);
	const text = (huge[0] as { text: string }).text;
	assert.equal(Buffer.byteLength(text, "utf8") <= 8192, true);
	assert.match(text, /truncated/);
});
