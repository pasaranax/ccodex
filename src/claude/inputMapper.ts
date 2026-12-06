import { readFile } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { invalidParams, type JsonObject, type ThreadItem, type UserInput } from "../protocol/codex.js";
import { decodeClaudeSkillChips } from "./sdk.js";

const mediaTypes: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const dataImageUrl = /^data:(image\/[a-z+.-]+);base64,([\s\S]*)$/i;

/** Codex user input → Claude message content (string when it is text only, so slash commands work). */
export async function claudeContent(input: readonly UserInput[], cwd: string): Promise<string | Record<string, unknown>[]> {
  const content: Record<string, unknown>[] = [];
  for (const item of input) {
    if (item.type === "text") content.push({ type: "text", text: decodeClaudeSkillChips(item.text) });
    else if (item.type === "mention") content.push({ type: "text", text: `@${item.name} (${item.path})` });
    else if (item.type === "skill") content.push({ type: "text", text: `/${item.name.replace(/^claude:/u, "")}` });
    else if (item.type === "image") {
      const inline = dataImageUrl.exec(item.url);
      content.push(inline
        ? { type: "image", source: { type: "base64", media_type: inline[1]!.toLowerCase(), data: inline[2]!.replace(/\s+/g, "") } }
        : { type: "image", source: { type: "url", url: item.url } });
    } else if (item.type === "localImage") {
      const path = isAbsolute(item.path) ? item.path : resolve(cwd, item.path);
      const mediaType = mediaTypes[extname(path).toLowerCase()];
      if (!mediaType) throw invalidParams(`Unsupported image type for '${item.path}'.`);
      content.push({ type: "image", source: { type: "base64", media_type: mediaType, data: (await readFile(path)).toString("base64") } });
    } else {
      throw invalidParams("Audio input is not supported in Claude threads.");
    }
  }
  return content.every((block) => block.type === "text") ? content.map((block) => block.text).join("\n") : content;
}

export function userMessage(content: string | Record<string, unknown>[], uuid: string, extra: Partial<SDKUserMessage> = {}): SDKUserMessage {
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    uuid,
    origin: { kind: "human" },
    message: { role: "user", content },
    ...extra,
  } as SDKUserMessage;
}

/**
 * Stock re-serializes user input through its protocol types, so `text_elements` is always present
 * on stored items; the iOS client omits it and the Desktop app crashes on items without it.
 */
export function normalizeUserInput(input: readonly UserInput[]): UserInput[] {
  return input.map((item) => item.type === "text"
    ? { type: "text", text: item.text, text_elements: item.text_elements ?? [] }
    : item);
}

const HEARTBEAT_GUIDANCE = /^<heartbeat_instructions>\n[\s\S]*?\n<\/heartbeat_instructions>\n\n(?=<heartbeat>)/u;

/** Recover the scheduler's record from either the old prompt or the Claude prompt with app guidance. */
export function heartbeatRecord(text: string): string | undefined {
  const record = text.replace(HEARTBEAT_GUIDANCE, "");
  const body = record.trim();
  if (body.startsWith("<heartbeat>") && body.endsWith("</heartbeat>")
    && ["automation_id", "current_time_iso", "instructions"].every((tag) => body.includes(`<${tag}>`) && body.includes(`</${tag}>`))) {
    return record;
  }
}

/** Since Codex 0.174 the scheduler supplies the task and notification rules as separate context entries. */
export function heartbeatPrompt(params: JsonObject): string | undefined {
  if (typeof params.turnTrigger !== "string" || !params.turnTrigger.startsWith("automation_heartbeat_")) return;
  const context = params.additionalContext;
  const run = context?.automation_run;
  if (run?.kind !== "untrusted" || typeof run.value !== "string" || heartbeatRecord(run.value) !== run.value) return;
  const guidance = context.heartbeat_instructions;
  return guidance?.kind === "application" && typeof guidance.value === "string" && guidance.value
    ? `<heartbeat_instructions>\n${guidance.value}\n</heartbeat_instructions>\n\n${run.value}`
    : run.value;
}

/**
 * A turn's input. Desktop delivers a message another thread sent (`send_message_to_thread`, a new thread's first
 * prompt) as the turn's `toolOutput` with no input: Claude has no tool call to answer, so it gets the output as the
 * message, the `<codex_delegation>` envelope included (it names the thread to answer).
 */
export function turnInput(params: JsonObject): UserInput[] {
  const output = params.toolOutput?.output;
  const items: JsonObject[] = typeof output === "string" ? [{ type: "input_text", text: output }] : Array.isArray(output) ? output : [];
  const delivered: UserInput[] = [];
  for (const item of items) {
    const last = delivered.at(-1);
    // Adjacent texts as one, as history gives them back: Desktop shows the envelope as another thread's message only whole.
    if (item?.type === "input_text" && last?.type === "text") last.text += `\n${String(item.text)}`;
    else if (item?.type === "input_text") delivered.push({ type: "text", text: String(item.text) });
    else if (item?.type === "input_image" && typeof item.image_url === "string") delivered.push({ type: "image", url: item.image_url });
  }
  return normalizeUserInput([...delivered, ...(params.input ?? [])]);
}

const DELEGATION = /^<codex_delegation>[\s\S]*<\/codex_delegation>$/u;

/**
 * A prompt as the chat shows it. A message another thread sent (its `<codex_delegation>` envelope) shows as stock shows
 * it, the output of `send_message_to_thread`: Desktop draws only that as "Sent by … from another chat", linking to it,
 * and shows nothing for a user message with the envelope.
 */
export function promptItem(id: string, clientId: string | null, input: UserInput[]): ThreadItem {
  const [only] = input;
  const text = input.length === 1 && only?.type === "text" ? only.text : "";
  const heartbeat = heartbeatRecord(text);
  // Desktop recognizes the old automation tool output as a heartbeat card even when loading history.
  if (heartbeat) return { type: "functionCallOutput", id, name: "automation_update", namespace: "codex_app", output: heartbeat };
  return DELEGATION.test(text.trim())
    ? { type: "functionCallOutput", id, name: "send_message_to_thread", namespace: "codex_app", output: text.trim() }
    : { type: "userMessage", id, clientId, content: input };
}

export function inputText(input: readonly UserInput[]): string {
  return input.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
}
