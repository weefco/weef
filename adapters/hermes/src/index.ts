import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { Adapter, Agent, Ask, Program, Talk } from "@weefco/weef";
import { prompt, steer } from "./gateway.ts";
import { hermesBin, homeOf, homeOr, rootOf } from "./homes.ts";
import { dirty, rules, unfenced, unkeptIn, willing } from "./keys.ts";
import { missing, namesFor, unknownProviders } from "./models.ts";
import { usedBy } from "./sessions.ts";
import { complaintIn, endOf, readStream, sessionIn, usedIn } from "./stream.ts";

const PROGRAMS = ["scripts", "plugins", "installs"];

const EVERY_PROGRAM_NEEDS = ["PATH", "HOME", "LANG", "TERM", "TZ", "TMPDIR"];

/** What the graphs of hermes-workflows call the run that a program is of. */
const RUN_NAMES = ["HERMES_WF_RUN_DIR", "HERMES_WF_RUN_ID"] as const;

/** An agent of another profile gets none of the settings and keys that this one works with: it finds its own. */
const asProfile = (): Readonly<Record<string, string | undefined>> => ({
  ...Object.fromEntries(Object.keys(process.env).filter((name) => ![...EVERY_PROGRAM_NEEDS, ...RUN_NAMES].includes(name) && !name.startsWith("LC_") && !name.startsWith("WEEF_")).map((name) => [name, undefined])),
  HERMES_HOME: rootOf(homeOr(process.env["HERMES_HOME"])),
});

let titles: boolean | undefined;
/** Not every Hermes can show another title than its own, and one that cannot dies of the flag. It is asked once. */
const showsTitles = (): boolean => titles ??= /--display-title\b/u.test(spawnSync(hermesBin(), ["chat", "--help"], { encoding: "utf8", timeout: 30_000 }).stdout ?? "");

const flagsOf = ({ model, provider, thinking, maxTurns, singleCall, title }: Agent): readonly string[] => [
  ...(model === undefined ? [] : ["-m", model]), ...(provider === undefined ? [] : ["--provider", provider]),
  ...(thinking === undefined ? [] : ["--reasoning", thinking === "off" ? "none" : thinking]),
  ...(maxTurns === undefined ? [] : ["--max-turns", String(maxTurns)]),
  ...(singleCall === undefined ? [] : ["-t", ","]), // A list of no toolsets, and so no tool.
  ...(title === undefined || !showsTitles() ? [] : ["--display-title", title]),
];

const start = ({ agent, session, promptFile, args }: Ask): Program => ({
  // A session keeps the flags it was made with, and Hermes refuses a resume that names a model or a limit again.
  argv: [hermesBin(), ...(agent.profile === undefined ? [] : ["-p", agent.profile]), "chat", "--query-file", promptFile, "--format", "stream-json",
    ...(session === undefined ? flagsOf(agent) : ["--resume", session]), ...args],
  ...(agent.profile === undefined ? {} : { env: asProfile() }),
});

/** A call of the plugin's tool, in the words that it has for a session. */
const callOf: Talk["callOf"] = (action, run, { gate, ...args }) =>
  `workflow ${JSON.stringify({ action: action === "retry" ? "redrive" : action, run_id: run, ...(gate === undefined ? {} : { gate_id: gate }), ...args })}`;

export default {
  name: "hermes",
  home: "HERMES_HOME",
  // WEEF_HERMES_BIN names the program itself, so only a bare `hermes` is looked for on the PATH.
  ...(process.env["WEEF_HERMES_BIN"] ? {} : { program: { name: "hermes", install: "install Hermes Agent: https://hermes-agent.nousresearch.com" } }),
  session: { env: "HERMES_SESSION_ID" },
  vars: ({ id, runDir, home }) => ({ HERMES_HOME: homeOr(home), [RUN_NAMES[0]]: runDir, [RUN_NAMES[1]]: id }),
  door: (graph, set) => {
    const home = homeOr(set);
    return { profiles: willing(home), models: namesFor(graph, home), programs: PROGRAMS.map((folder) => join(home, folder)), serves: { repo: true, bead_close: true } };
  },
  refuse: () => undefined,
  start,
  hear: ({ stdout, stderr }) => {
    const said = readStream(stdout);
    const complaint = complaintIn(stderr);
    const [session, end] = [sessionIn(stderr), endOf(said, complaint)];
    return {
      turns: said.turns, complaint, ...(session === undefined ? {} : { session }),
      ...(said.result === undefined ? {} : { total: usedIn(said.result) }), ...(end === undefined ? {} : { end }),
    };
  },
  keepsMaxTurns: true,
  // Each agent opens a session behind the one lock of the gateway, and many at once make it time out.
  paceS: 1,
  rules,
  judge: (graph, { home: set, runDir, starts, isQuiet }) => {
    const home = homeOr(set);
    return [...missing(graph, home), ...unfenced(graph, home), ...(isQuiet ? dirty(graph, { runDir, starts }) : []), ...unknownProviders(graph, home)];
  },
  unkept: unkeptIn,
  used: ({ id, home, profile }) => usedBy(id, homeOf(homeOr(home), profile)),
  talk: { prompt, steer, callOf },
} satisfies Adapter;
