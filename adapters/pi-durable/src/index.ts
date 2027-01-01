import { dirname, join } from "node:path";
import { linesOf, NO_FOLDER_FILES, type Adapter, type Agent, type ChildDeath, type Heard, type Printed, type Turn, type Used } from "@weefco/weef";

const PROGRAM = join(import.meta.dirname, "program.ts");

type Obj = Readonly<Record<string, unknown>>;
type Part = Turn["parts"][number];

const obj = (value: unknown): Obj | undefined => (typeof value === "object" && value !== null ? (value as Obj) : undefined);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number => (typeof value === "number" ? value : 0);

/** One SQLite file per session, in `pi/` beside the round's `prompt.txt` — so with the run's folder, and gone with it. */
const storeDirOf = (promptFile: string): string => join(dirname(dirname(dirname(promptFile))), "pi");

/** Pi Durable has no profiles, and one prompt goes to one endpoint of one model, so a step that asks for a profile
 *  has nothing to run. `max_turns` it does have: the program hands it to Pi, so no rule is needed. */
const refuse = ({ profile }: Agent): string | undefined =>
  profile === undefined ? undefined : `pi-durable has no profiles: it cannot be run as profile '${profile}'`;

const start: Adapter["start"] = ({
  agent: { model, provider, thinking, readOnly, singleCall, maxTurns }, session, promptFile, args,
}) => {
  const flags: string[] = [
    "--store", storeDirOf(promptFile),
    ...(session === undefined ? [] : ["--session", session]),
    ...(provider === undefined ? [] : ["--provider", provider]),
    ...(model === undefined ? [] : ["--model", model]),
    ...(thinking === undefined ? [] : ["--thinking", thinking]),
    ...(maxTurns === undefined ? [] : ["--max-turns", String(maxTurns)]),
    ...(singleCall === true ? ["--single-call"] : readOnly === true ? ["--read-only"] : []),
    ...args,
  ];
  return { argv: [process.execPath, ...NO_FOLDER_FILES, PROGRAM, ...flags] };
};

/** One reply as the program wrote it: its parts and whether it answered. What the session has used rides `total`. */
function turnOf(said: Obj): Turn {
  const parts = (Array.isArray(said["parts"]) ? said["parts"] : []).flatMap((raw) => {
    const part = obj(raw);
    if (part === undefined) return [];
    const kind = str(part["kind"]);
    if (kind === "text") return [{ kind: "text", text: str(part["text"]) ?? "" } as Part];
    return [{ kind: kind === "toolCall" ? "toolCall" : "other" } as Part];
  });
  const role = str(said["role"]);
  const modelId = str(said["modelId"]);
  const owner = str(said["provider"]);
  return {
    role: role === "tool" ? "tool" : "assistant",
    parts,
    answered: said["answered"] === true,
    inputTokens: 0,
    ...(modelId === undefined ? {} : { modelId }),
    ...(owner === undefined ? {} : { provider: owner }),
  };
}

/** What the program's JSON lines make of a round. A reply is held the moment the program printed it, so a killed round has
 *  still said what it used and its next round goes on in the same session. */
const hear = ({ stdout }: Printed): Heard => {
  let session: string | undefined;
  let total: Used | undefined;
  let end: "complete" | ChildDeath | undefined;
  const turns: Turn[] = [];
  for (const said of linesOf(stdout)) {
    switch (str(said["type"])) {
      case "session":
        session ??= str(said["id"]);
        break;
      case "turn":
        turns.push(turnOf(said));
        break;
      case "total":
        total = { input: num(said["input"]), all: num(said["all"]) };
        break;
      case "end": {
        const saidEnd = said["end"];
        end = saidEnd === "complete" ? "complete" : obj(saidEnd) as ChildDeath;
        break;
      }
    }
  }
  return {
    turns,
    ...(session === undefined ? {} : { session }),
    ...(total === undefined ? {} : { total }),
    ...(end === undefined ? {} : { end }),
  };
};

const adapter: Adapter = {
  name: "pi-durable",
  refuse,
  start,
  hear,
  // A line that is no event (a notice from the runtime, a foreign line) is not held.
  skips: (line: string) => !line.startsWith("{"),
  // The turn limit is Pi's to keep, so the host must not end the round the moment it counts past it.
  keepsMaxTurns: true,
};

export default adapter;
