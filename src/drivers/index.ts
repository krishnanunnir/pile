import type {
  AgentDriver,
  AgentDriverOptions,
  ResolvedAgent,
  SandboxOptions,
} from "../types.js";

/**
 * Lazily construct the protocol driver for a resolved agent so startup
 * only loads the selected transport module.
 */
export async function createAgentDriver(
  agent: ResolvedAgent,
  sandbox: SandboxOptions,
  opts?: AgentDriverOptions,
): Promise<AgentDriver> {
  switch (agent.protocol) {
    case "codex-app-server": {
      const { CodexAppServerClient } = await import("./codex.js");
      return new CodexAppServerClient(agent, sandbox, opts);
    }
    case "claude-stream-json": {
      const { ClaudeStreamClient } = await import("./claude.js");
      return new ClaudeStreamClient(agent, sandbox, opts);
    }
    case "openai-compat": {
      const { OpenAiCompatClient } = await import("./openai-compat.js");
      return new OpenAiCompatClient(agent, sandbox, opts);
    }
    case undefined:
    case "acp": {
      const { AcpClient } = await import("../acp/client.js");
      return new AcpClient(agent, sandbox, opts);
    }
    default: {
      throw new Error(`Unknown agent protocol "${String(agent.protocol)}"`);
    }
  }
}
