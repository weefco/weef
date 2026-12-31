// The stand-in as a harness with all an adapter may leave out; its home is a folder: a session `chat-<id>` holds `idle`, `busy`
// or `slow`, `heard` and `steered` hold a line for each prompt or text, `books` holds what each session used, and a repo with
// `dirty` is not clean.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Unreached, type Adapter, type Session } from "../../src/adapter.ts";
import standin from "./standin-adapter.ts";

const inHome = ({ home = "" }: Session, name: string): string => join(home, name);
const linesIn = (file: string): readonly { readonly id: string }[] => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { readonly id: string }) : [];
const chat = (to: Session): string => {
  const file = inHome(to, `chat-${to.id}`);
  if (!existsSync(file)) throw new Unreached(`there is no session ${to.id}`);
  return readFileSync(file, "utf8").trim();
};
const repoOf = (step: Readonly<Record<string, unknown>>): string => String(step["repo"] ?? "/none");
/** Long enough for an inbox started after the prompt to find the teller at work. */
const SLOW_MS = 800;

export default {
  ...standin,
  name: "talker",
  session: { env: "TALKER_SESSION" },
  home: "TALKER_HOME",
  vars: ({ id }) => ({ TALKER_RUN: `talker of ${id}` }),
  door: () => ({ serves: { repo: true } }),
  rules: (_, step) => "repo" in step ? [`Commit your work in ${repoOf(step)}.`] : [],
  judge: (graph, { starts, isQuiet }) => (graph["nodes"] as unknown as readonly Readonly<Record<string, unknown>>[])
    .filter((step) => isQuiet && starts(String(step["id"])) && existsSync(join(repoOf(step), "dirty"))).map((step) => ({ step: String(step["id"]), why: `${repoOf(step)} is not clean` })),
  unkept: () => (promise) => "repo" in promise && existsSync(join(promise.repo, "dirty")) ? `${promise.repo} is not clean` : undefined,
  used: (to) => {
    const file = inHome(to, "books");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { readonly input: number; readonly all: number } : undefined;
  },
  talk: {
    callOf: (action, run, args) => `ask ${JSON.stringify({ action, run, ...args })}`,
    prompt: async (to, message, queue) => {
      // Whoever tells it dies before it has anything.
      if (existsSync(inHome(to, "lost"))) process.kill(process.pid, "SIGKILL");
      if (chat(to) === "busy" && !queue) return "busy";
      const said = message();
      if (said === undefined) return "taken";
      if (chat(to) === "slow") await new Promise((done) => setTimeout(done, SLOW_MS));
      if (!linesIn(inHome(to, "heard")).some(({ id }) => id === said.id)) appendFileSync(inHome(to, "heard"), `${JSON.stringify({ to: to.id, ...said })}\n`);
      // It has the prompt, and whoever sent it dies before he can know.
      if (existsSync(inHome(to, "mute"))) process.kill(process.pid, "SIGKILL");
      return "taken";
    },
    steer: async (to, text) => {
      if (existsSync(inHome(to, "deaf"))) throw new Unreached("it does not listen");
      appendFileSync(inHome(to, "steered"), `${JSON.stringify({ to: to.id, text })}\n`);
    },
  },
} satisfies Adapter;
