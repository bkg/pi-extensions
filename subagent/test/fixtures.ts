import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { RunActivity, type NewRun } from "../activity.ts";

export function makeActivity(
  overrides: Partial<NewRun> = {},
  now = 0,
): RunActivity {
  return new RunActivity(
    {
      id: "tc:single",
      toolCallId: "tc",
      agent: "scout",
      task: "map the parser",
      ...overrides,
    },
    now,
  );
}

const usage = {
  input: 100,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 110,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
};

export const assistantMessage = (
  content: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "test",
  model: "test/model",
  usage,
  stopReason: "stop",
  timestamp: 1,
  ...extra,
});

export const messageEnd = (message: unknown) =>
  ({ type: "message_end", message }) as unknown as JsonAgentSessionEvent;
export const textDelta = (delta: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "text_delta", contentIndex, delta },
  }) as unknown as JsonAgentSessionEvent;
export const textEnd = (content: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "text_end", contentIndex, content },
  }) as unknown as JsonAgentSessionEvent;
export const thinkingDelta = (delta: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "thinking_delta", contentIndex, delta },
  }) as unknown as JsonAgentSessionEvent;
export const toolcallStart = (id: string, toolName: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex,
      id,
      toolName,
    },
  }) as unknown as JsonAgentSessionEvent;
export const toolcallDelta = (delta: string, contentIndex = 0) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex, delta },
  }) as unknown as JsonAgentSessionEvent;
export const toolcallEnd = (
  id: string,
  name: string,
  args: Record<string, unknown>,
  contentIndex = 0,
) =>
  ({
    type: "message_update",
    usage,
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex,
      toolCall: { type: "toolCall", id, name, arguments: args },
    },
  }) as unknown as JsonAgentSessionEvent;
export const toolStart = (
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown> = {},
) =>
  ({
    type: "tool_execution_start",
    toolCallId,
    toolName,
    args,
  }) as unknown as JsonAgentSessionEvent;
export const toolUpdate = (toolCallId: string, toolName: string) =>
  ({
    type: "tool_execution_update",
    toolCallId,
    toolName,
    args: {},
    partialResult: {},
  }) as unknown as JsonAgentSessionEvent;
export const toolEnd = (toolCallId: string, toolName: string) =>
  ({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: {},
    isError: false,
  }) as unknown as JsonAgentSessionEvent;
