// A whole adapter in one file. Its agents are any command that reads a prompt on stdin and prints its answer.
//
//   bun packages/core/examples/command-adapter.ts <folder> <graph.json> [gate=value ...] -- <agent command ...>
//
// The run is kept in <folder>; the same line goes on with it, an answer on stdin is `gate=value`, and exit codes are 0
// for `done`, `partial` and held, 1 otherwise, 2 for a refused graph.
//
// It leaves out a lock on the folder, `rejoin` for agents that outlive their driver, and token counts (`inputTokens`).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { checkPath, drive, hostEnv, localFiles, open, parseGraph, spoke, trace, view, type Harness, type Run, type Turn } from "@weefco/weef-core";

const say = (line: string): void => { process.stderr.write(`${line}\n`); };

/** Ends every program that still runs, each with all it started. */
const atWork = new Set<() => void>();

function start(file: string, args: readonly string[], { stdin = "", ...options }: { readonly argv0?: string; readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly stdin?: string }) {
  const child = spawn(file, args, { ...options, detached: true });
  const printed = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) child[name].setEncoding("utf8").on("data", (text: string) => { printed[name] += text; });
  // A program that does not read its stdin is no fault of ours.
  child.stdin.on("error", () => {}).end(stdin);
  const end = (): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // It was over by then.
    }
  };
  atWork.add(end);
  /** Its exit code, or null for one that was ended or could not start. */
  const ended = new Promise<number | null>((done) => {
    child.once("error", (error) => { printed.stderr += error.message; done(null); });
    child.once("close", done);
  }).finally(() => { atWork.delete(end); });
  return { printed, end, ended };
}

/** A reader finds the whole of one save or of the one before. It is safe from a crash of this process, and not of the machine. */
function write(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(value));
  renameSync(`${path}.tmp`, path);
}

const read = <T>(path: string): T | undefined => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : undefined;

const wordsOf = ({ parts }: Turn): string => parts.map((part) => part.kind === "text" ? part.text : "").join("");

function commandHarness(folder: string, [command = "", ...args]: readonly string[], onRun: (run: Run) => void, commands: NonNullable<Harness["commands"]>): Harness {
  const document = join(folder, "run.json");
  return {
    load: () => {
      const run = read<Run>(document);
      if (run !== undefined) onRun(run);
      return run;
    },
    save: (run) => { write(document, run); onRun(run); },
    commands,

    send: ({ key, text, launch }) => {
      // The command remembers nothing, so the conversation is kept here and all of it is said again with each prompt.
      const talk = join(folder, "talks", `${encodeURIComponent(key)}.json`);
      const asked: readonly Turn[] = [...read<Turn[]>(talk) ?? [], { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 }];
      const stdin = asked.length === 1 ? text : asked.map((turn) => `[${turn.role}]\n${wordsOf(turn)}`).join("\n\n");
      const agent = start(command, args, { cwd: launch.workDir, env: { ...process.env, WEEF_MODEL: `${launch.model.provider}/${launch.model.modelId}` }, stdin });
      const said = (): readonly Turn[] => [...asked, ...spoke(agent.printed.stdout)];
      return {
        said, end: agent.end,
        ended: agent.ended.then((code) => {
          write(talk, said());
          return { turns: said(), endedAtMs: Date.now(), ...(code === 0 ? {} : { death: { kind: "exit" as const, code: code ?? 127, capture: agent.printed.stderr } }) };
        }),
      };
    },

    probe: async ({ file, argv: [name = "", ...rest], cwd, timeoutS }) => {
      const check = start(file ?? name, rest, { argv0: name, cwd, env: { ...process.env, PATH: checkPath(process.env["PATH"]) } });
      const timer = setTimeout(check.end, timeoutS * 1000);
      const lastExit = await check.ended;
      clearTimeout(timer);
      return { lastExit, stdoutTail: check.printed.stdout.slice(-400), stderrTail: check.printed.stderr.slice(-400) };
    },
  };
}

const line = process.argv.slice(2);
const split = line.indexOf("--");
const [where, graphFile, ...given] = line.slice(0, split === -1 ? 0 : split);
const agent = line.slice(split + 1);
if (where === undefined || graphFile === undefined || agent.length === 0) {
  say("usage: command-adapter.ts <folder> <graph.json> [gate=value ...] -- <agent command ...>");
  process.exit(2);
}
const folder = resolve(where);

/** The document of a new run. A refused graph leaves nothing behind. */
function opened(path: string): Run {
  const refuse = ({ error }: { readonly error: string }): never => { say(error); process.exit(2); };
  const parsed = parseGraph(path, readFileSync(path, "utf8"));
  if ("refused" in parsed) return refuse(parsed.refused);
  const runDir = join(folder, "work");
  const made = open(parsed.graph, { env: hostEnv(), runDir, model: { provider: "command", modelId: "default" } }, { nowMs: Date.now(), draw: Math.random, files: localFiles(runDir) });
  if ("refused" in made) return refuse(made.refused);
  mkdirSync(join(folder, "talks"), { recursive: true });
  return made.run;
}

const told = new Set<string>();
const answers = new Set<string>();
function tellOwner(run: Run): void {
  const { notices, steps } = view(run);
  for (const notice of notices) {
    if (told.has(notice.id) || notice.kind === "end") continue;
    told.add(notice.id);
    const step = steps.find(({ id }) => id === notice.step);
    if (step?.state === "asking") say(`${step.id} asks: ${step.question ?? ""} [${step.options?.join(" | ") ?? "any text"}]  answer with ${step.id}=<value>`);
    else say(`${notice.step} failed: ${step !== undefined && "error" in step ? step.error ?? "" : ""}`);
  }
  for (const id of answers) {
    const receipt = run.receipts?.[id];
    if (receipt !== undefined) answers.delete(id);
    if (receipt !== undefined && "refused" in receipt) say(`not taken: ${receipt.why}`);
  }
}

const typed = createInterface(process.stdin);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { for (const end of atWork) end(); process.exit(1); });

const harness = commandHarness(folder, agent, tellOwner, (take) => {
  const answer = (text: string): void => {
    const [gate = "", ...value] = text.split("=");
    const id = randomUUID();
    answers.add(id);
    take({ id, do: "answer", gate, value: value.join("=") });
  };
  given.forEach(answer);
  typed.on("line", answer);
});
await drive(harness, () => opened(graphFile));
typed.close();

const result = trace(harness.load() as Run);
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exitCode = ["done", "partial", "held"].includes(String(result?.["verdict"])) ? 0 : 1;
