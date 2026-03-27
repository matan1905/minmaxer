import {
  createAgentSession,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  createCodingTools,
} from "@mariozechner/pi-coding-agent";
import { getModel } from "@mariozechner/pi-ai";
import type { IConfig } from "./types";

const AGENT_COLORS = [
  "\x1b[36m",  // cyan
  "\x1b[33m",  // yellow
  "\x1b[35m",  // magenta
  "\x1b[32m",  // green
  "\x1b[34m",  // blue
  "\x1b[91m",  // bright red
  "\x1b[96m",  // bright cyan
  "\x1b[93m",  // bright yellow
  "\x1b[95m",  // bright magenta
  "\x1b[92m",  // bright green
];
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";

const nodeColorMap = new Map<string, string>();
let colorIndex = 0;

function getNodeColor(nodeId: string) {
  let color = nodeColorMap.get(nodeId);
  if (!color) {
    color = AGENT_COLORS[colorIndex % AGENT_COLORS.length];
    nodeColorMap.set(nodeId, color);
    colorIndex++;
  }
  return color;
}

class LineBuffer {
  private buffer = "";
  constructor(private prefix: string) {}

  write(text: string) {
    this.buffer += text;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop()!;
    for (const line of lines) {
      console.log(`${this.prefix} ${line}`);
    }
  }

  flush() {
    if (this.buffer) {
      console.log(`${this.prefix} ${this.buffer}`);
      this.buffer = "";
    }
  }
}

function log(msg: string) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${msg}`);
}

export function resolveModel(config: IConfig) {
  if (!config.piProvider || !config.piModel) return undefined;
  return getModel(config.piProvider as any, config.piModel as any);
}

async function createSession(cwd: string, systemPrompt: string | undefined, config: IConfig) {
  const loader = new DefaultResourceLoader({
    cwd,
    noExtensions: !config.piExtensions?.length,
    noSkills: !config.piSkills,
    noPromptTemplates: true,
    noThemes: true,
    ...(config.piExtensions?.length ? { additionalExtensionPaths: config.piExtensions } : {}),
    ...(systemPrompt ? { systemPromptOverride: () => systemPrompt } : {}),
  });
  await loader.reload();

  const model = resolveModel(config);

  return createAgentSession({
    cwd,
    ...(model ? { model } : {}),
    tools: createCodingTools(cwd),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(),
  });
}

export async function runPiAgent(cwd: string, systemPrompt: string, userPrompt: string, config: IConfig, signal?: AbortSignal, nodeId?: string) {
  if (signal?.aborted) throw new Error("Aborted");

  const { session } = await createSession(cwd, systemPrompt, config);

  // Create a local abort controller that we control for timeout/turn-limit,
  // chained to the external signal so either can stop the agent.
  const localAbort = new AbortController();
  const abortHandler = () => { localAbort.abort(); };

  if (signal) signal.addEventListener("abort", abortHandler, { once: true });
  const disposeOnAbort = () => { session.dispose(); };
  localAbort.signal.addEventListener("abort", disposeOnAbort, { once: true });

  // --- Wall-clock timeout ---
  const timeout = config.agentTimeout ?? 5 * 60 * 1000;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let limitReason: string | undefined;
  if (timeout > 0) {
    timeoutHandle = setTimeout(() => {
      limitReason = `agent timed out after ${timeout}ms`;
      if (nodeId) log(`[${nodeId}] ${limitReason}, aborting`);
      localAbort.abort();
    }, timeout);
  }

  // --- Turn counting ---
  const maxTurns = config.maxAgentTurns ?? 30;
  let turnCount = 0;

  session.subscribe((event) => {
    if (event.type === "turn_end") {
      turnCount++;
      if (maxTurns > 0 && turnCount >= maxTurns) {
        limitReason = `agent exceeded max turns (${maxTurns})`;
        if (nodeId) log(`[${nodeId}] ${limitReason}, aborting`);
        localAbort.abort();
      }
    }
  });

  // --- Verbose logging (optional) ---
  if (config.verbose && nodeId) {
    const color = getNodeColor(nodeId);
    const prefix = `${color}[${nodeId}]${RESET}`;
    const lineBuffer = new LineBuffer(prefix);

    session.subscribe((event) => {
      if (event.type === "message_update") {
        const ame = (event as any).assistantMessageEvent;
        if (ame?.type === "text_delta") lineBuffer.write(ame.delta);
      } else if (event.type === "message_end") {
        lineBuffer.flush();
      } else if (event.type === "tool_execution_start") {
        lineBuffer.flush();
        const e = event as { type: "tool_execution_start"; toolName: string; args: any };
        console.log(`${prefix} ${DIM}▶ ${e.toolName}(${truncateArgs(e.args)})${RESET}`);
      } else if (event.type === "tool_execution_end") {
        const e = event as { type: "tool_execution_end"; toolName: string; isError: boolean };
        const status = e.isError ? `${color}✗${RESET}` : `${DIM}✓${RESET}`;
        console.log(`${prefix} ${DIM}◀ ${e.toolName} ${status}`);
      }
    });
  }

  try {
    const abortPromise = new Promise<never>((_, reject) => {
      if (localAbort.signal.aborted) return reject(new Error(limitReason ?? "Aborted"));
      localAbort.signal.addEventListener("abort", () => reject(new Error(limitReason ?? "Aborted")), { once: true });
    });
    await Promise.race([session.prompt(userPrompt), abortPromise]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (signal) signal.removeEventListener("abort", abortHandler);
    localAbort.signal.removeEventListener("abort", disposeOnAbort);
    session.dispose();
  }
}

function truncateArgs(args: any, maxLen = 80): string {
  try {
    const str = JSON.stringify(args);
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen) + "…";
  } catch {
    return "…";
  }
}

export async function runPiPrint(cwd: string, prompt: string, config: IConfig): Promise<string> {
  const { session } = await createSession(cwd, undefined, config);
  try {
    await session.prompt(prompt);
    const state = session.state;
    const lastMessage = state.messages[state.messages.length - 1];
    if (lastMessage?.role !== "assistant") return "";
    const content = (lastMessage as any).content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .join("\n")
      .trim();
  } finally {
    session.dispose();
  }
}
