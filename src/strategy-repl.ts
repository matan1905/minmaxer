import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { resolve } from "path";

const STRATEGY_RUNNER_REPL = resolve(import.meta.dir, "strategy-runner-repl.ts");

export type IReplAsk = (state: unknown) => Promise<unknown>;

export interface IStrategyRepl {
  ask: IReplAsk;
  close: () => void;
}

export function openStrategyRepl(strategyPath: string, resourcesDir: string): Promise<IStrategyRepl> {
  return new Promise((resolvePromise, reject) => {
    const proc: ChildProcessWithoutNullStreams = spawn("bun", ["run", STRATEGY_RUNNER_REPL, strategyPath, resourcesDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buf = "";
    const queue: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];

    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const job = queue.shift();
        if (!job) continue;
        try {
          job.resolve(JSON.parse(line));
        } catch {
          job.reject(new Error(`Strategy repl returned invalid JSON: ${line.slice(0, 120)}`));
        }
      }
    });

    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });

    proc.on("error", reject);

    proc.on("close", (code) => {
      while (queue.length) {
        const job = queue.shift()!;
        job.reject(new Error(`Strategy repl exited (${code}): ${stderr.trim() || "no stderr"}`));
      }
    });

    resolvePromise({
      ask(state: unknown) {
        return new Promise((res, rej) => {
          queue.push({ resolve: res, reject: rej });
          proc.stdin.write(`${JSON.stringify(state)}\n`, "utf-8");
        });
      },
      close() {
        proc.stdin.end();
        proc.kill();
      },
    });
  });
}
