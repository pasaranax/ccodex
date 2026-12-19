#!/bin/sh
# Install the Claude -> Codex delegation stack into Claude Code:
# the codex-wrapper agent and the codex MCP server.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CLAUDE_DIR=${CLAUDE_DIR:-"$HOME/.claude"}

mkdir -p "$CLAUDE_DIR/agents" "$CLAUDE_DIR/hooks"

# The agent's hook gives Codex the caller's access. Its command names this Node and the installed hook; paths go through
# the environment and JSON, never through sed or the shell, since they may hold spaces, quotes, & or #.
cp "$ROOT/scripts/codex-wrapper-mode.mjs" "$CLAUDE_DIR/hooks/codex-wrapper-mode.mjs"
CCODEX_AGENT_SOURCE="$ROOT/agents/codex-wrapper.md" CCODEX_AGENT_TARGET="$CLAUDE_DIR/agents/codex-wrapper.md" \
CCODEX_HOOK_PATH="$CLAUDE_DIR/hooks/codex-wrapper-mode.mjs" node --input-type=module <<'NODE'
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const { CCODEX_AGENT_SOURCE: source, CCODEX_AGENT_TARGET: target, CCODEX_HOOK_PATH: hook } = process.env;
const shell = (value) => `'${value.replaceAll("'", "'\\''")}'`;
// The shipped command refuses every call; a failing hook (no Node, a crash) exits 2, which blocks the call too.
const command = `node=${shell(process.execPath)}; [ -x "$node" ] || node=node; "$node" ${shell(hook)} || exit 2`;
const shipped = /^(\s*command: )"echo 'codex-wrapper: its permission hook is not installed[^\n]*$/gmu;
const agent = readFileSync(source, "utf8");
const installed = agent.replace(shipped, (_line, key) => `${key}${JSON.stringify(command)}`);
if (installed === agent || (agent.match(shipped) ?? []).length !== 2) throw new Error(`codex-wrapper hook commands not found in ${source}`);
const temporaryPath = `${target}.${process.pid}.tmp`;
writeFileSync(temporaryPath, installed);
renameSync(temporaryPath, target);
NODE
echo "installed agent: codex-wrapper -> $CLAUDE_DIR/agents/codex-wrapper.md"

# CCodex up to 0.5.1 installed this skill.
if [ -d "$CLAUDE_DIR/skills/workforce" ]; then
  echo "The workforce skill has become outdated and CCodex no longer manages it. Remove $CLAUDE_DIR/skills/workforce, or keep managing it yourself."
fi

# User-scope MCP server, as `claude mcp add-json --scope user` writes it (no claude CLI needed: CCodex runs Claude through
# its SDK). Inherited tools take precedence over the agent's inline server declaration.
node --input-type=module <<'NODE'
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const configDir = process.env.CLAUDE_CONFIG_DIR;
const legacyPath = join(configDir || join(homedir(), ".claude"), ".config.json");
const configPath = existsSync(legacyPath) ? legacyPath : join(configDir || homedir(), ".claude.json");
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
const server = config.mcpServers?.codex;
const timeout = Math.max(server?.timeout ?? 0, 86_400_000);
if (server?.timeout !== timeout) {
  config.mcpServers = { ...config.mcpServers, codex: server ? { ...server, timeout } : { type: "stdio", command: "codex", args: ["mcp-server"], env: {}, timeout } };
  const temporaryPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { mode: existsSync(configPath) ? statSync(configPath).mode & 0o777 : 0o600 });
  renameSync(temporaryPath, configPath);
}
console.log("codex MCP server: configured (user scope, timeout at least 24 hours)");
NODE
