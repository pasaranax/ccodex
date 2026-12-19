import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..", "..");
let home: string;
let claudeDir: string;
let workspace: string;

/** The hook commands of an agent file, as Claude reads them from its YAML frontmatter. */
function hookCommands(path: string): string[] {
  const frontmatter = readFileSync(path, "utf8").split(/^---$/mu)[1] ?? "";
  return [...frontmatter.matchAll(/^\s*command: (".*")$/gmu)].map((match) => JSON.parse(match[1]!) as string);
}

let command: string;
function hook(event: Record<string, unknown>, which = command) {
  const result = spawnSync("sh", ["-c", which], {
    input: JSON.stringify({ session_id: "session-1", cwd: workspace, ...event }), encoding: "utf8", env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
  const output = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
  return { status: result.status, deny: output?.permissionDecision === "deny" ? output.permissionDecisionReason as string : undefined, stderr: result.stderr };
}
const codex = (permission_mode: string | undefined, tool_input: Record<string, unknown>) =>
  hook({ hook_event_name: "PreToolUse", permission_mode, tool_name: "mcp__codex__codex", tool_input });
const fixedArguments = (deny: string | undefined) => JSON.parse(deny!.slice(deny!.indexOf("{")));
const started = (permission_mode: string, threadId: string, tool_input: Record<string, unknown>) =>
  hook({ hook_event_name: "PostToolUse", permission_mode, tool_name: "mcp__codex__codex", tool_input,
    tool_response: [{ type: "text", text: JSON.stringify({ threadId, content: "OK" }) }] });
const reply = (permission_mode: string, threadId: string, cwd = workspace) =>
  hook({ hook_event_name: "PreToolUse", permission_mode, cwd, tool_name: "mcp__codex__codex-reply", tool_input: { threadId, prompt: "go on" } });

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "ccodex-wrapper-"));
  // Paths with the characters that break naive substitution: spaces, quotes, & and #.
  claudeDir = join(home, "owner's & #1 claude");
  workspace = join(home, "work tree");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(workspace, "src"));
  mkdirSync(join(home, "elsewhere"));
  symlinkSync(join(home, "elsewhere"), join(workspace, "link"));
  writeFileSync(join(workspace, "notes.txt"), "");
  execFileSync("sh", [join(root, "scripts", "install-claude-stack.sh")], {
    env: { ...process.env, HOME: home, CLAUDE_DIR: claudeDir, CLAUDE_CONFIG_DIR: join(home, ".claude") }, encoding: "utf8",
  });
  command = hookCommands(join(claudeDir, "agents", "codex-wrapper.md"))[0]!;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("codex-wrapper gives Codex its caller's access", () => {
  it("installs the agent without its own permission mode, with the hook on every Codex tool", () => {
    const agent = readFileSync(join(claudeDir, "agents", "codex-wrapper.md"), "utf8");
    expect(agent).not.toMatch(/permissionMode/u);
    expect(agent).not.toMatch(/Always use `danger-full-access`/u);
    const commands = hookCommands(join(claudeDir, "agents", "codex-wrapper.md"));
    expect(commands).toHaveLength(2);
    expect(new Set(commands).size).toBe(1);
    expect(command).toContain(join(claudeDir, "hooks", "codex-wrapper-mode.mjs").replaceAll("'", "'\\''"));
  });

  it("runs Codex in auto mode with workspace writes and Codex's automatic reviewer, not full access", () => {
    const denied = codex("auto", { prompt: "fix it", sandbox: "danger-full-access", "approval-policy": "never", cwd: workspace, config: { model_reasoning_effort: "high" } });
    expect(denied.status).toBe(0);
    expect(fixedArguments(denied.deny)).toEqual({
      sandbox: "workspace-write", "approval-policy": "on-request", cwd: workspace, config: { model_reasoning_effort: "high", approvals_reviewer: "auto_review" },
    });
    expect(denied.deny).not.toContain("fix it");
    expect(codex("auto", { prompt: "fix it", sandbox: "workspace-write", "approval-policy": "on-request", cwd: join(workspace, "src"), config: { model_reasoning_effort: "high", approvals_reviewer: "auto_review" } }))
      .toEqual({ status: 0, deny: undefined, stderr: "" });
  });

  it("keeps a narrower mode the caller asked for", () => {
    expect(codex("auto", { prompt: "review", sandbox: "read-only", "approval-policy": "never", cwd: "/elsewhere" }).deny).toBeUndefined();
    expect(fixedArguments(codex("auto", { prompt: "review", sandbox: "read-only", "approval-policy": "on-request" }).deny))
      .toEqual({ sandbox: "read-only", "approval-policy": "never" });
    expect(codex("auto", { prompt: "edit", sandbox: "workspace-write", "approval-policy": "never", cwd: workspace }).deny).toBeUndefined();
    // No sandbox named: the caller's "never" still holds.
    expect(fixedArguments(codex("auto", { prompt: "edit", "approval-policy": "never", cwd: workspace }).deny))
      .toEqual({ sandbox: "workspace-write", "approval-policy": "never", cwd: workspace });
  });

  it("maps every other Claude mode", () => {
    for (const mode of ["default", "acceptEdits", "dontAsk"]) {
      expect(fixedArguments(codex(mode, { prompt: "x", sandbox: "danger-full-access", "approval-policy": "on-request", cwd: workspace }).deny))
        .toEqual({ sandbox: "workspace-write", "approval-policy": "never", cwd: workspace });
    }
    expect(fixedArguments(codex("plan", { prompt: "x", sandbox: "workspace-write", "approval-policy": "never" }).deny))
      .toEqual({ sandbox: "read-only", "approval-policy": "never" });
    expect(codex("bypassPermissions", { prompt: "x", sandbox: "danger-full-access", "approval-policy": "never" }).deny).toBeUndefined();
    // Codex's own config would pick the sandbox otherwise.
    expect(fixedArguments(codex("bypassPermissions", { prompt: "x", "approval-policy": "on-request" }).deny))
      .toEqual({ sandbox: "danger-full-access", "approval-policy": "on-request" });
    expect(fixedArguments(codex("bypassPermissions", { prompt: "x", sandbox: "read-only" }).deny))
      .toEqual({ sandbox: "read-only", "approval-policy": "never" });
  });

  it("refuses ways around the sandbox: missing access, Codex settings, a workspace outside the caller's", () => {
    expect(codex("auto", { prompt: "x" }).deny).toMatch(/sandbox must be "workspace-write"/u);
    const settings = codex("default", { prompt: "x", sandbox: "workspace-write", "approval-policy": "never", cwd: workspace, config: { sandbox_mode: "danger-full-access", mcp_servers: {} } });
    expect(settings.deny).toMatch(/config may not set sandbox_mode, mcp_servers/u);
    expect(fixedArguments(settings.deny)).toEqual({ sandbox: "workspace-write", "approval-policy": "never", cwd: workspace });
    for (const cwd of ["/", undefined, "src", join(workspace, "link"), join(workspace, "missing"), join(workspace, "notes.txt")]) {
      const outside = codex("auto", { prompt: "x", sandbox: "workspace-write", "approval-policy": "on-request", cwd, config: { approvals_reviewer: "auto_review" } });
      expect(outside.deny).toMatch(/cwd must be an existing absolute directory within the caller's working directory/u);
      expect(fixedArguments(outside.deny).cwd).toBe(workspace);
    }
    expect(codex("auto", { prompt: "x", sandbox: "workspace-write", "approval-policy": "on-request", cwd: workspace }).deny).toMatch(/approvals_reviewer must be "auto_review"/u);
  });

  it("fails closed when it cannot tell the caller's mode or cannot run", () => {
    expect(codex(undefined, { prompt: "x", sandbox: "read-only", "approval-policy": "never" }).deny).toMatch(/cannot tell the caller's permission mode/u);
    expect(codex("someNewMode", { prompt: "x", sandbox: "read-only", "approval-policy": "never" }).deny).toMatch(/cannot tell/u);
    const broken = spawnSync("sh", ["-c", command], { input: "not json", encoding: "utf8" });
    expect(broken.status).toBe(2);
    expect(broken.stderr).toMatch(/Codex was not started/u);
    expect(hook({ permission_mode: "bypassPermissions", tool_name: "mcp__codex__codex", tool_input: {} }).status).toBe(2);
    const [shipped] = hookCommands(join(root, "agents", "codex-wrapper.md"));
    expect(hook({ hook_event_name: "PreToolUse", permission_mode: "bypassPermissions", tool_name: "mcp__codex__codex", tool_input: {} }, shipped).status).toBe(2);
    expect(hook({ hook_event_name: "PreToolUse", permission_mode: "auto", tool_name: "mcp__codex__other", tool_input: {} }).deny).toMatch(/does not use/u);
    const agent = readFileSync(join(claudeDir, "agents", "codex-wrapper.md"), "utf8");
    expect(agent.match(/^ {10}onFailure: block$/gmu)).toHaveLength(2);
  });

  it("continues only threads it started with no more access than the caller has now", () => {
    expect(started("bypassPermissions", "full-1", { prompt: "x", sandbox: "danger-full-access", "approval-policy": "never" }).status).toBe(0);
    expect(started("bypassPermissions", "default-config-1", { prompt: "x" }).status).toBe(0);
    expect(started("auto", "auto-1", { prompt: "x", sandbox: "workspace-write", "approval-policy": "on-request", cwd: workspace, config: { approvals_reviewer: "auto_review" } }).status).toBe(0);
    // Recorded as it ran, even when the caller's mode changed while it ran.
    expect(started("plan", "ran-in-auto", { prompt: "x", sandbox: "workspace-write", "approval-policy": "on-request", cwd: workspace, config: { approvals_reviewer: "auto_review" } }).status).toBe(0);
    expect(started("bypassPermissions", "other-tree", { prompt: "x", sandbox: "workspace-write", "approval-policy": "never", cwd: join(home, "elsewhere") }).status).toBe(0);
    expect(reply("auto", "auto-1").deny).toBeUndefined();
    expect(reply("auto", "full-1").deny).toMatch(/runs with danger-full-access\/never, more than the caller's auto mode allows/u);
    expect(reply("auto", "default-config-1").deny).toMatch(/danger-full-access/u);
    expect(reply("default", "auto-1").deny).toMatch(/more than/u);
    expect(reply("plan", "ran-in-auto").deny).toMatch(/more than/u);
    expect(reply("default", "other-tree").deny).toMatch(/more than the caller's default mode allows here/u);
    expect(reply("default", "other-tree", join(home, "elsewhere")).deny).toBeUndefined();
    // Full access let these through unchecked: their settings or workspace are unknown, so they stay full access.
    expect(started("bypassPermissions", "settings-1", { prompt: "x", sandbox: "workspace-write", "approval-policy": "never", cwd: workspace, config: { sandbox_workspace_write: { network_access: true } } }).status).toBe(0);
    expect(started("bypassPermissions", "relative-1", { prompt: "x", sandbox: "workspace-write", "approval-policy": "never", cwd: "." }).status).toBe(0);
    expect(reply("default", "settings-1").deny).toMatch(/danger-full-access/u);
    expect(reply("default", "relative-1").deny).toMatch(/more than the caller's default mode allows here/u);
    expect(reply("auto", "unknown").deny).toMatch(/not started by codex-wrapper in this session/u);
    expect(reply("bypassPermissions", "unknown").deny).toBeUndefined();
  });
});
