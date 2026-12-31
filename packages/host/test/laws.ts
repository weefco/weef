// What an adapter owes the host, as laws on recorded output of the harness and on the command lines that it takes.
import assert from "node:assert/strict";
import type { Adapter, Agent, Ask } from "../src/adapter.ts";

export type Recorded = {
  readonly name: string;
  readonly stdout: string;
  readonly stderr?: string;
  readonly session?: string;
  /** All text of its last reply has this in it. Left out where the model said nothing. */
  readonly says?: string;
  /** `complete`, or the kind of its death and what else is known of that. */
  readonly end: "complete" | Readonly<Record<string, unknown>>;
  /** How many replies of the model and how many results of tools are in it. */
  readonly replies: number;
  readonly results: number;
  /** The tokens that all of it used, by the harness's own account: new input, and all. */
  readonly used?: { readonly input: number; readonly all: number };
};

const PLAIN: Agent = { key: "a#0" };

const ask = (asked: Partial<Agent>, more: Partial<Ask> = {}): Ask => ({ agent: { ...PLAIN, ...asked }, session: undefined, promptFile: "/round/prompt.txt", args: [], ...more });

/** One start for each thing that a step can ask of its harness; only `together` has a title and a turn limit. */
const STARTS = {
  model: ask({ model: "some-model" }),
  provider: ask({ provider: "some-provider", model: "some-model" }),
  profile: ask({ profile: "ops" }),
  readOnly: ask({ readOnly: true }),
  singleCall: ask({ singleCall: true }),
  off: ask({ thinking: "off" }),
  minimal: ask({ thinking: "minimal" }),
  low: ask({ thinking: "low" }),
  medium: ask({ thinking: "medium" }),
  high: ask({ thinking: "high" }),
  xhigh: ask({ thinking: "xhigh" }),
  max: ask({ thinking: "max" }),
  together: ask({ model: "some-model", readOnly: true, thinking: "high", title: "some title", maxTurns: 37 }, { session: "session-0001", args: ["--added-by-owner"] }),
};

/** The command line of each start, word for word, or that it is refused, read off the harness and never off the adapter. */
export type CommandLines = Readonly<Record<keyof typeof STARTS, readonly string[] | "refused">>;

export function adapterLaws(adapter: Adapter, recorded: readonly Recorded[], commandLines: CommandLines): readonly { readonly law: string; readonly holds: () => void }[] {
  const plain = JSON.stringify(adapter.start(ask(PLAIN)));
  return [
    { law: "a plain agent is started", holds: () => { assert.equal(adapter.refuse(PLAIN), undefined); assert.match(adapter.name, /^[a-z0-9-]+$/u); } },
    ...(Object.keys(STARTS) as readonly (keyof typeof STARTS)[]).map((name) => ({
      law: `${name}: what is asked for reaches the program as the harness takes it, is told to the agent, or is refused`,
      holds: () => {
        const { agent } = STARTS[name];
        const why = adapter.refuse(agent);
        // `rules` are what the harness holds its agent to by other means than its command line. That it does is for the adapter's own tests.
        if (why === undefined && (adapter.rules?.(agent, {}) ?? []).length === 0) assert.notEqual(JSON.stringify(adapter.start(STARTS[name])), plain, "it is taken, and the program is started as if nobody had asked for it");
        else if (why !== undefined) assert.match(why, /\S/u);
        assert.deepEqual(why === undefined ? adapter.start(STARTS[name]).argv : "refused", commandLines[name]);
      },
    })),
    {
      law: "a turn limit reaches the command line when the harness keeps it",
      holds: () => {
        const capped = { ...PLAIN, maxTurns: 37 };
        assert.equal(adapter.refuse(capped), undefined, "the host counts for a harness that knows no limit");
        if (adapter.keepsMaxTurns) assert.match(JSON.stringify(adapter.start(ask(capped))), /37/u);
      },
    },
    { law: "a text in front of the prompt ends apart from it, so its first word is still the prompt's", holds: () => {
      const { before } = adapter.start(ask(PLAIN));
      if (before !== undefined) assert.match(before, /[ \n]$/u);
    } },
    { law: "a later prompt goes into the session of the ones before", holds: () => { assert.ok(adapter.start(ask(PLAIN, { session: "session-0001" })).argv.includes("session-0001")); } },
    { law: "what the owner of the machine adds is on every command line", holds: () => {
      for (const session of [undefined, "session-0001"]) assert.ok(adapter.start(ask(PLAIN, { session, args: ["--added-by-owner"] })).argv.includes("--added-by-owner"));
    } },
    ...recorded.flatMap(({ name, stdout, stderr = "", session, says, end, replies, results, used }) => [
      {
        law: `${name}: its output is read`,
        holds: () => {
          const heard = adapter.hear({ stdout, stderr });
          const of = (role: string) => heard.turns.filter((turn) => turn.role === role);
          assert.deepEqual({ replies: of("assistant").length, results: of("tool").length }, { replies, results });
          if (session !== undefined) assert.equal(heard.session, session);
          if (says !== undefined) assert.ok(of("assistant").at(-1)?.parts.some((part) => part.kind === "text" && part.text.includes(says)), JSON.stringify(heard.turns));
          if (end === "complete") assert.equal(heard.end, "complete");
          else assert.partialDeepStrictEqual(heard.end, end);
          if (used === undefined) return;
          const sum = (read: (turn: (typeof heard.turns)[number]) => number): number => of("assistant").reduce((all, turn) => all + read(turn), 0);
          assert.deepEqual(heard.total ?? { input: sum((turn) => turn.inputTokens), all: sum((turn) => turn.tokens ?? turn.inputTokens) }, used);
        },
      },
      {
        law: `${name}: nothing is heard in the lines that it skips`,
        holds: () => {
          const { skips = () => false } = adapter;
          assert.deepEqual(adapter.hear({ stdout: stdout.split("\n").filter((line) => !skips(line)).join("\n"), stderr }), adapter.hear({ stdout, stderr }));
        },
      },
      {
        law: `${name}: cut off anywhere, its output reads as a round that goes on`,
        holds: () => {
          let turns = 0;
          const cuts = [...stdout.matchAll(/\n/gu)].flatMap(({ index }) => [index, index + 1, index + 20]).filter((cut) => cut < stdout.trimEnd().length);
          for (const cut of cuts) {
            const heard = adapter.hear({ stdout: stdout.slice(0, cut), stderr: "" });
            assert.ok(heard.turns.length >= turns, `what was said shrank at ${String(cut)}`);
            turns = heard.turns.length;
            if (heard.end !== undefined) assert.notEqual(heard.end, "complete", `it is complete at ${String(cut)} of ${String(stdout.length)}`);
          }
        },
      },
    ]),
  ];
}
