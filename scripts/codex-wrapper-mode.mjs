// codex-wrapper's PreToolUse/PostToolUse hook: Codex runs with the access of the Claude that delegates to it.
//
// The codex MCP server is a separate Codex process: it takes its access only from the `sandbox` and `approval-policy`
// arguments (else from ~/.codex/config.toml), never from Claude. The sub-agent runs in its caller's permission mode
// (`permission_mode` below), so the hook admits only Codex calls within that mode. Admitted calls go on through Claude's
// own permission flow of that mode; others are denied with the arguments to use. A hook that cannot decide fails closed.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Claude permission mode → Codex access, as CCodex maps them for Claude chats (src/claude/sdk.ts `codexPermissions`).
 * Plan mode is read-only. Codex's MCP server answers its own approval requests with a refusal (it sends them nowhere),
 * so only Codex's automatic reviewer can approve an escalation: it is auto mode's counterpart.
 */
export const MODES = {
  bypassPermissions: { sandbox: "danger-full-access", approvalPolicy: "never" },
  auto: { sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "auto_review" },
  acceptEdits: { sandbox: "workspace-write", approvalPolicy: "never" },
  default: { sandbox: "workspace-write", approvalPolicy: "never" },
  dontAsk: { sandbox: "workspace-write", approvalPolicy: "never" },
  plan: { sandbox: "read-only", approvalPolicy: "never" },
};
const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];
const AUTO_REVIEWERS = new Set(["auto_review", "guardian_subagent"]);
/** Codex settings a call may override outside full access: none of them reach the sandbox, approvals or commands. */
const SAFE_CONFIG = new Set(["model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "service_tier"]);
const TEXT_ARGUMENTS = new Set(["prompt", "base-instructions", "developer-instructions", "compact-prompt"]);

const quote = (value) => JSON.stringify(value);
const sandboxRank = (sandbox) => SANDBOXES.indexOf(sandbox);

/**
 * The access a `codex` call needs for the caller's mode, keeping a narrower one the caller asked for. A request for more
 * than the mode allows (or none) says nothing about approvals: it gets the mode's own.
 */
function allowedAccess(mode, input) {
  const within = SANDBOXES.includes(input.sandbox) && sandboxRank(input.sandbox) <= sandboxRank(mode.sandbox);
  const requested = within ? input.sandbox : mode.sandbox;
  const asksMore = input.sandbox !== undefined && !within;
  const review = requested === mode.sandbox && mode.approvalPolicy === "on-request" && !(!asksMore && input["approval-policy"] === "never");
  return review ? { sandbox: requested, approvalPolicy: "on-request", reviewer: mode.reviewer } : { sandbox: requested, approvalPolicy: "never" };
}

/** Whether an existing directory is `root` or inside it, symlinks resolved. */
function inside(path, root) {
  let from;
  try {
    if (!statSync(path).isDirectory()) return false;
    from = relative(realpathSync(root), realpathSync(path));
  } catch { return false; }
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/** Why a `codex` call does not fit the caller's mode, and the arguments that do; undefined when it fits. */
export function checkCodexCall(modeName, input, cwd) {
  const mode = MODES[modeName];
  const access = allowedAccess(mode, input);
  const config = input.config ?? {};
  const problems = [];
  if (input.sandbox !== access.sandbox) problems.push(`sandbox must be ${quote(access.sandbox)}`);
  if (input["approval-policy"] !== access.approvalPolicy) problems.push(`approval-policy must be ${quote(access.approvalPolicy)}`);
  const fixedConfig = {};
  if (config === null || typeof config !== "object" || Array.isArray(config)) problems.push("config must be an object");
  else {
    const unsafe = Object.keys(config).filter((key) => !SAFE_CONFIG.has(key) && key !== "approvals_reviewer");
    if (unsafe.length) problems.push(`config may not set ${unsafe.join(", ")} (allowed: ${[...SAFE_CONFIG].join(", ")})`);
    for (const key of Object.keys(config)) if (SAFE_CONFIG.has(key)) fixedConfig[key] = config[key];
    const reviewer = config.approvals_reviewer;
    if (access.reviewer && !AUTO_REVIEWERS.has(reviewer)) problems.push(`config.approvals_reviewer must be ${quote(access.reviewer)}`);
    if (!access.reviewer && reviewer !== undefined && reviewer !== "user" && !AUTO_REVIEWERS.has(reviewer)) problems.push("config.approvals_reviewer is not a Codex reviewer");
  }
  if (access.reviewer) fixedConfig.approvals_reviewer = access.reviewer;
  // Codex writes in its cwd; a missing or relative one would be the MCP server's, which the hook cannot see.
  let fixedCwd = input.cwd;
  if (access.sandbox === "workspace-write" && !(typeof input.cwd === "string" && isAbsolute(input.cwd) && inside(input.cwd, cwd))) {
    problems.push(`cwd must be an existing absolute directory within the caller's working directory ${quote(cwd)}, the only place Codex may write in this mode`);
    fixedCwd = cwd;
  }
  if (!problems.length) return undefined;
  const fixed = Object.fromEntries(Object.entries(input).filter(([key]) => !TEXT_ARGUMENTS.has(key) && key !== "config"));
  Object.assign(fixed, { sandbox: access.sandbox, "approval-policy": access.approvalPolicy });
  if (fixedCwd !== undefined) fixed.cwd = fixedCwd;
  if (Object.keys(fixedConfig).length) fixed.config = fixedConfig;
  return { problems, fixed };
}

// ---- threads this session started, for codex-reply (a thread keeps the access it started with) ----

function threadsFile(stateDir, sessionId) {
  if (typeof sessionId !== "string" || !/^[\w-]{1,128}$/u.test(sessionId)) throw new Error(`unusable session_id ${quote(sessionId)}`);
  return join(stateDir, `${sessionId}.jsonl`);
}

/** The thread id in a codex tool response, whichever shape Claude hands the hook. */
export function threadIdOf(response) {
  if (typeof response === "string") {
    try { return threadIdOf(JSON.parse(response)); } catch { return undefined; }
  }
  if (Array.isArray(response)) {
    for (const item of response) { const id = threadIdOf(item?.type === "text" ? item.text : item); if (id) return id; }
    return undefined;
  }
  if (!response || typeof response !== "object") return undefined;
  if (typeof response.threadId === "string") return response.threadId;
  return threadIdOf(response.structuredContent) ?? threadIdOf(response.content);
}

function recordThread(stateDir, sessionId, threadId, access) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const week = Date.now() - 7 * 24 * 3600_000;
  for (const name of readdirSync(stateDir)) {
    const path = join(stateDir, name);
    try { if (name.endsWith(".jsonl") && statSync(path).mtimeMs < week) rmSync(path, { force: true }); } catch { /* raced */ }
  }
  appendFileSync(threadsFile(stateDir, sessionId), `${JSON.stringify({ threadId, ...access })}\n`, { mode: 0o600 });
}

function threadAccess(stateDir, sessionId, threadId) {
  const path = threadsFile(stateDir, sessionId);
  if (!existsSync(path)) return undefined;
  let found;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const entry = JSON.parse(line); if (entry.threadId === threadId) found = entry; } catch { /* torn line */ }
  }
  return found;
}

/** Whether a thread's access exceeds the caller's mode now: unknown access does, so does a workspace elsewhere. */
function wider(access, mode, cwd) {
  const rank = SANDBOXES.includes(access.sandbox) ? sandboxRank(access.sandbox) : SANDBOXES.length;
  if (rank > sandboxRank(mode.sandbox)) return true;
  if (access.approvalPolicy !== "never" && mode.approvalPolicy !== "on-request") return true;
  return access.sandbox === "workspace-write" && !(typeof access.cwd === "string" && inside(access.cwd, cwd));
}

/**
 * The access a `codex` call ran with, from its own arguments: the server took nothing else from Claude. A call that
 * full access let through unchecked (other Codex settings, a workspace the hook cannot place) counts as full access.
 */
function ranWith(input) {
  const config = input.config ?? {};
  const settings = config !== null && typeof config === "object" && !Array.isArray(config)
    && Object.keys(config).every((key) => SAFE_CONFIG.has(key) || key === "approvals_reviewer");
  const sandbox = settings && SANDBOXES.includes(input.sandbox) ? input.sandbox : "danger-full-access";
  const approvalPolicy = input["approval-policy"] === "never" ? "never" : "on-request";
  if (sandbox !== "workspace-write") return { sandbox, approvalPolicy };
  let cwd = null;
  try { if (typeof input.cwd === "string" && isAbsolute(input.cwd)) cwd = realpathSync(input.cwd); } catch { /* stays unknown */ }
  return { sandbox, approvalPolicy, cwd };
}

// ---- the hook ----

const CODEX = "mcp__codex__codex";
const REPLY = "mcp__codex__codex-reply";

/** The hook's decision for one event: { deny } blocks the call, {} lets it go on. */
export function decide(event, stateDir) {
  const modeName = event.permission_mode;
  const tool = event.tool_name;
  const input = event.tool_input ?? {};
  if (event.hook_event_name === "PostToolUse") {
    const threadId = tool === CODEX && threadIdOf(event.tool_response);
    if (threadId) recordThread(stateDir, event.session_id, threadId, ranWith(input));
    return {};
  }
  if (event.hook_event_name !== "PreToolUse") throw new Error(`unexpected hook event ${quote(event.hook_event_name ?? null)}`);
  if (!Object.hasOwn(MODES, modeName)) {
    return { deny: `codex-wrapper cannot tell the caller's permission mode (${quote(modeName ?? null)}), so it does not start Codex with any access. Report this to the caller.` };
  }
  if (modeName === "bypassPermissions") {
    // Left out, either would come from Codex's own config (which may let its reviewer approve escalations).
    if (tool !== CODEX || (SANDBOXES.includes(input.sandbox) && ["on-request", "never"].includes(input["approval-policy"]))) return {};
    const fixed = {
      sandbox: SANDBOXES.includes(input.sandbox) ? input.sandbox : "danger-full-access",
      "approval-policy": ["on-request", "never"].includes(input["approval-policy"]) ? input["approval-policy"] : "never",
    };
    return { deny: `Codex runs with the caller's bypassPermissions mode: sandbox and approval-policy must be named. Retry the same call once with your same prompt and arguments, plus exactly: ${JSON.stringify(fixed)}` };
  }
  const mode = MODES[modeName];
  if (tool === CODEX) {
    const verdict = checkCodexCall(modeName, input, event.cwd);
    if (!verdict) return {};
    return { deny: `Codex runs with the caller's ${modeName} permission mode: ${verdict.problems.join("; ")}. Retry the same call once with your same prompt (and instructions, if any) and exactly these other arguments: ${JSON.stringify(verdict.fixed)}` };
  }
  if (tool === REPLY) {
    const threadId = input.threadId ?? input.conversationId;
    const access = typeof threadId === "string" ? threadAccess(stateDir, event.session_id, threadId) : undefined;
    if (!access) return { deny: `Codex thread ${quote(threadId ?? null)} was not started by codex-wrapper in this session, so its access is unknown. Start a new thread with ${CODEX} instead.` };
    if (wider(access, mode, event.cwd)) {
      const where = access.cwd ? ` in ${quote(access.cwd)}` : "";
      return { deny: `Codex thread ${quote(threadId)} runs with ${access.sandbox}/${access.approvalPolicy}${where}, more than the caller's ${modeName} mode allows here. Start a new thread with ${CODEX} instead.` };
    }
    return {};
  }
  return { deny: `codex-wrapper does not use ${tool} outside full access.` };
}

function main() {
  const stateDir = process.env.CODEX_WRAPPER_STATE_DIR || join(dirname(fileURLToPath(import.meta.url)), "codex-wrapper-threads");
  const event = JSON.parse(readFileSync(0, "utf8"));
  const { deny } = decide(event, stateDir);
  if (deny) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: deny } }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`codex-wrapper permission hook failed, so Codex was not started: ${error?.stack ?? error}\n`);
    process.exit(2);
  }
}
