import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { resolve } from "path";
import type { IGenerateHypothesisCtx, IHypothesis, HypothesisType } from "./types";
import { runPiPrint } from "./pi";

const EXPERIMENT_LOG = "experiments.log";

export async function defaultGenerateHypothesis(ctx: IGenerateHypothesisCtx): Promise<IHypothesis> {
  const { parent, tree, config, projectDir } = ctx;

  const trajectory = tree.formatTrajectory(parent.id);
  const siblingContext = tree.formatSiblingContext(parent.id);
  const inFlightContext = tree.formatGlobalInFlightContext();
  const best = tree.bestNode;

  // Try to read the experiments.log from the parent's branch
  let experimentsLog = "";
  try {
    const logPath = resolve(projectDir, EXPERIMENT_LOG);
    if (existsSync(logPath)) {
      const content = await readFile(logPath, "utf-8");
      // Truncate if too long to stay within prompt limits
      experimentsLog = content.length > 8000 ? content.slice(-8000) : content;
    }
  } catch {
    // Experiment log may not exist yet
  }

  // Try to read reflection insights from AGENTS.md
  let reflectionInsights = "";
  try {
    const agentsPath = resolve(projectDir, config.agentsFile);
    if (existsSync(agentsPath)) {
      const content = await readFile(agentsPath, "utf-8");
      const marker = "<!-- MINMAXER REFLECTION -->";
      const endMarker = "<!-- END MINMAXER REFLECTION -->";
      const startIdx = content.indexOf(marker);
      const endIdx = content.indexOf(endMarker);
      if (startIdx !== -1 && endIdx !== -1) {
        reflectionInsights = content.slice(startIdx + marker.length, endIdx).trim();
      }
    }
  } catch {
    // Reflection may not exist
  }

  const prompt = buildHypothesisPrompt({
    trajectory,
    siblingContext,
    inFlightContext,
    experimentsLog,
    reflectionInsights,
    parentDescription: parent.description,
    parentScore: parent.score,
    bestScore: best?.score ?? null,
    bestDescription: best?.description ?? null,
  });

  try {
    const raw = await runPiPrint(projectDir, prompt, config);
    return parseHypothesisResponse(raw);
  } catch (err) {
    // Fallback: return a generic hypothesis if LLM call fails
    console.warn(`Hypothesis generation failed, using fallback: ${err instanceof Error ? err.message : err}`);
    return {
      text: `Improve upon "${parent.description}" with a novel modification`,
      type: "deepen",
      reasoning: "Fallback hypothesis due to generation error",
    };
  }
}

interface IHypothesisPromptData {
  trajectory: string;
  siblingContext: string;
  inFlightContext: string;
  experimentsLog: string;
  reflectionInsights: string;
  parentDescription: string;
  parentScore: number | null;
  bestScore: number | null;
  bestDescription: string | null;
}

function buildHypothesisPrompt(data: IHypothesisPromptData): string {
  let prompt = `You are a research strategist for an autonomous experiment system. Your job is to propose ONE specific hypothesis for what to try next.

You MUST classify your hypothesis as exactly one of:
- DEEPEN: An incremental improvement or refinement of the parent's current approach. Build on what's working.
- DIVERGE: A fundamentally different approach or strategy. Try something the branch hasn't explored.

## Current parent node
"${data.parentDescription}" (score: ${data.parentScore?.toFixed(6) ?? "N/A"})

## Branch trajectory (ancestry)
${data.trajectory}

## Previous experiments from this same parent (siblings)
${data.siblingContext}

## Currently in-flight experiments (across all branches)
${data.inFlightContext}
`;

  if (data.bestScore !== null) {
    prompt += `\n## Global best
Score: ${data.bestScore.toFixed(6)} via "${data.bestDescription}"
`;
  }

  if (data.reflectionInsights) {
    prompt += `\n## Research insights from meta-reflection
${data.reflectionInsights}
`;
  }

  if (data.experimentsLog) {
    prompt += `\n## Recent experiment log (diffs and scores)
${data.experimentsLog}
`;
  }

  prompt += `
## Rules
1. Do NOT duplicate any sibling experiment or in-flight experiment. Your hypothesis must be meaningfully different from all listed above.
2. If the parent has many DEEPEN children, prefer DIVERGE. If the parent has many DIVERGE children, prefer DEEPEN.
3. Be specific — don't say "try something different." Describe the concrete change to make.
4. The hypothesis should be implementable as a modification to a strategy function.

## Response format
Respond in EXACTLY this format (three lines, no extra text):

TYPE: deepen
HYPOTHESIS: <one sentence describing the specific modification>
REASONING: <one sentence explaining why this is worth trying>`;

  return prompt;
}

function parseHypothesisResponse(raw: string): IHypothesis {
  const lines = raw.trim().split("\n").filter((l) => l.trim());

  let type: HypothesisType = "deepen";
  let text = "";
  let reasoning = "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.toLowerCase().startsWith("type:")) {
      const val = trimmed.slice(5).trim().toLowerCase();
      type = val === "diverge" ? "diverge" : "deepen";
    } else if (trimmed.toLowerCase().startsWith("hypothesis:")) {
      text = trimmed.slice(11).trim();
    } else if (trimmed.toLowerCase().startsWith("reasoning:")) {
      reasoning = trimmed.slice(10).trim();
    }
  }

  if (!text) {
    // If parsing failed, use the entire response as the hypothesis
    text = raw.trim().slice(0, 200);
    reasoning = "Parsed from unstructured response";
  }

  return { text, type, reasoning };
}
