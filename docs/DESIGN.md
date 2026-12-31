# How we design weef core

weef core should stay small, easy to change, and safe to grow. These are the principles that keep
it that way. Most come from John Ousterhout's *A Philosophy of Software Design*. The rest are rules
this project already ran into. Every example is real code in this repo.

Read this before changing any package's `src/`. `docs/ARCH.md` says what the code is. This file says how to
judge a change to it.

## Complexity is the enemy

A change is complex when it has to touch many places (change amplification), when you have to hold
a lot in your head to make it (cognitive load), or when you cannot tell what else you need to know
(unknown unknowns). Dependencies and obscurity cause all three. Each principle below removes one of
those causes. When two principles conflict, pick the change that leaves the next person less to
know.

## 1. Make modules deep

A module is worth what it hides minus what it makes its callers learn. A deep module has a small
interface and does a lot behind it. A shallow module makes callers learn almost as much as it saves
them.

- Deep: `packages/core/src/run.ts` hides the engine from an adapter behind one JSON document and five
  functions: an adapter that needs a fact from inside the document needs a field in `Want`, not a look
  inside. The rules of the grammar sit behind `validate`. `drive()` in `packages/core/src/drive.ts` hides
  polling, wakes and deadlines behind one call.
- Shallow: `packages/core/src/engine/state.ts` exports more than forty names, and most files of the engine
  import some of them.

Count the cost of an interface in what a caller must know. That means its exported names,
parameters, ordering rules and the errors it can throw, not its line count.

## 2. Give each design decision one owner

Information hiding is the main way to keep modules deep. Each decision has one module that knows
it, and every other module asks that module. The decisions that change most often here are the
fan-out law, the run closer, the record wire format, the shape of the stored run, the run-dir path law,
the clock and the Pi Durable envelope.

- The record's wire names: `RECORD_WIRE_KEYS` in `packages/core/src/engine/state.ts` pairs each internal
  field with the name the trace and the record files use, and every other file asks `wireName`.
- The run directory's layout: `packages/core/src/engine/run-dir.ts` holds its segments beside the builders
  that join them.
- The run's closer: every way a run ends is an arm of `DriverCloser` in `packages/core/src/engine/state.ts`.
  `closerText` is the only place its sentence is written, and `closerVerdict` the only place the ending is
  folded into a verdict. A module that notices an ending hands back the arm and not the prose.
- The rule: before you write a second place that knows a decision, move the decision so it has one
  home. If two files always change together, they probably share a decision that belongs in one of
  them.

## 3. Put the law in the layer that owns it

The doors (`cli.ts`, `launch.ts`) turn argv and bytes into calls and turn results
into exit codes and lines. They do not decide engine behaviour. A rule that only the CLI knows is a
rule that a library caller silently skips.

- Good: `MAX_GRAPH_BYTES` and `graphCeilingRefusal` in `packages/core/src/grammar/errors.ts` hold the size limit
  of a graph file, and `parseGraph` in `packages/core/src/launch.ts` applies it, so every command refuses the same files.
- The rule: if a behaviour must hold for every caller, put it below the door.

## 4. Define errors out of existence

Every error a module throws is part of its interface. Before adding one, ask whether the module
could handle the case itself. It might mask it, retry it, or define the operation so the case
cannot happen. When callers really do need to tell errors apart, the error carries what they need.

- Good: a wake that arrives for a deadline which has since moved changes nothing, because a window is
  read against the instant of the wake. So no caller has to cancel a timer or handle a late one.
- Good: every refusal is a `Refused` that carries its exit code and its lines, so the CLI prints
  one without asking which it is. It gets a class and a `_tag` of its own only when code must tell it
  apart.
- The rule: one refusal type that carries its exit code and its line beats a family of classes the
  caller has to sort.

## 5. Parse at the boundary, trust inside

Data from outside the module (a store row, a task input, a Pi Durable envelope, a graph file) is
parsed once, where it comes in, into a typed value. Code past that point trusts the type and does
not narrow it again.

- Good: `ValidateEnv` hands outside facts to the grammar as plain data.
- Good: `decodeWave` in `packages/core/src/engine/run-state.ts` turns the stored state of a run into
  typed tables, and refuses a record it cannot read. The code behind it trusts them.

## 6. Export only what callers need

An export is a promise. Do not export something only so a test can reach it. Test through the
public interface, the way a caller sees the behaviour. Delete exports nobody imports.

## 7. Pull complexity down

When a module and its callers could each handle something, the module should. It has one copy of
the code where callers would have many. It is fine for a module to be harder to write if that makes
it easier to use.

- Good: the launch door, `materialize` in `packages/core/src/launch.ts`, is the only way to a
  `LaunchResult`, so a launch that goes through the door cannot run a graph that skipped the checks.
  `openLaunch` in `packages/core/src/run.ts` is the one entry below the door, and its comment says
  so: it takes a launch whose door has spoken before, for a harness whose store holds the run, and for
  tests that run graphs of their own making.

## 8. Split by what code knows, not by when it runs

Code that runs in the same phase is not necessarily one module. Split code so each module owns a
body of knowledge. A module built around one moment of a run ends up passing state and flags to the
modules on either side.

- Good: `packages/core/src/engine/attempt.ts` owns all there is to know about another try: the retries, the
  one correction, the time limit and the waits, whichever wake they fall in.

## 9. Depth, not size

Small modules are not the goal. A long function that walks a graph in one order is one readable
function; ten one-line functions that each do almost nothing (Ousterhout's "classitis") are worse
than it.

**A function earns its place by what it hides, not by its name.** A function with one call site
must hide something its caller no longer has to know: a decision with several outcomes, a loop or
state, a failure it absorbs, a format. If it is only the caller's next step with a name on it — a
few statements over the caller's own values, parameters that pass the caller's locals straight
through, a body that exists to carry what a comment said — inline it. A name the reader needs
becomes a local `const`, or a reason comment.

Do not split or restructure code to satisfy a measured number: a size gate produces exactly the
wrappers this section refuses. A one-caller function is not on its own a finding — the tree holds
hundreds of them and most are sound, a validator called once, a parser that absorbs a failure — and
a flat ban that the code breaks that often teaches an agent to read past the rule rather than to
write the deeper one.

## 10. Comments say what the code cannot

**A comment earns its place only by stating what the code cannot:** a *contract* — what a caller
may rely on that the name, the signature and the types do not say (units, ranges, what absent or
empty means, ordering, tie-breaks, what it never does, who may call it); an *invariant*; or a
*reason* — why the code is this way when a careful reader might otherwise change it (an outside
constraint, a trap, a wire or store compatibility fact). The next reader of any function is an
agent with no memory of this PR and only the code in front of it, so a fact the code cannot show is
lost unless it is written here.

A comment that restates the name or the signature, narrates the body, or describes a structure the
code already shows, earns nothing. Where a fact came from is never part of a comment: the reference
engine, a ticket number, a PR number, how the code used to be. Where such a marker rides on a real
contract or reason, the fact stays and the marker goes. When code moves, fix the comment that
points at it.

When code surprises a reader, fix it in this order and stop at the first that works: a type that
makes the wrong use impossible, a test that pins the behaviour, a better name for something that
already exists, a named local `const`, a reason comment. Never a new function whose only job is to
carry the comment's words — that is §9.

## 11. Check duplicated knowledge with a machine

Sometimes a fact must exist twice: a generated file, a copy kept for an independent test oracle, the
reference's pinned commit. When it does, a check fails the moment the copies disagree. A comment
saying "keep these in sync" does not count as a check.

- The test oracle `packages/core/test/support/model.ts` restates engine laws on purpose. That copy is the
  point, so it imports types from core and nothing that decides.

## 12. One name per concept

A name is the smallest abstraction. Use one word for each concept, and never one word for two concepts.
Agents find code by searching names. If the seat pool is called `agentSlots` in one file, an agent
searching for "seat" misses it and writes a second seat calculation. If a word means two things, the
search sends it to the wrong code.

The words are in `docs/ARCH.md` "The words". Before you
coin a name, look there. If the concept is new, add the word to that table in the same PR. These words
are not to be used:

| For | Do not say |
|---|---|
| **adapter** | shim, bridge, host layer |
| **closer**, the one fact a run ends on | exit reason, close reason |
| **declared effect** | effect on its own, side effect |
| **document**, the whole run as one JSON value | snapshot, state |
| **driver** | runner |
| **Effect**, the library | effect in lower case |
| **error class** | typed failure, error type |
| **harness-blind**, naming no harness | harness-agnostic, portable, pluggable |
| **harness key** | host key, Hermes key, opaque key |
| **identity pin**, a variable that tells a child who it is | id stamp, env key |
| **move**, what one wake decided | action (the planner's), duty, effect, command |
| **round** | turn, which is one message of a conversation |
| **seat**, the right of one agent or item to run now | slot, which is a declared `params` key |
| **settled**, what the end of a child came to | disposition, a child's outcome |
| **signal**, Pi's | message, event |
| **wake** | tick, poll |

## Weef is the behaviour authority

weef's behaviour is what this tree does, pinned by its tests. The reference engine gave the shape —
the grammar, the concepts, the features, the wire names and the error wording we are compatible
with — and it is not the court of appeal for a line of ours. A behaviour change argues itself with
a test that is red on `origin/main`; where an answer on the record moves, the moved baseline
lines are in the diff the reader has. It never argues itself with a citation of the reference: a citation says where a
fact came from, not that it holds (§10). Deliberate differences are listed in `docs/DIFFERENCES.md`. Where
the parity knowledge lives in weef is still a design choice, and the principles above apply to it.

What the reference binds is narrower than the whole program, and it is decided: the grammar and the
engine logic. The language — the key set, the legal values, the refusal and warning rows — and what is
true of a graph and its records. It does not bind what a harness adapter supplies, and a difference
classed there is reported, not chased: a route liveness ping, a fallback ladder, spawn pacing, a
child's environment, the token numbers a meter reports and the names a bill gives them, a model
preflight check, when a session wakes, what a status display says. Class a difference before you touch
it — language, engine logic, or adapter — and remember the third class leaves weef core, so a harness's
own vocabulary leaves with it: `packages/core` declares no dependency, so Biome and `tsc` both refuse a
harness import there, in types as well as at run time.

## Before you open a PR

- Which modules now know something they did not know before? Could one of them own it alone?
- Did any interface grow (exports, parameters, error cases)? What did that buy?
- Does a caller now have to handle a case the module could have handled?
- Did you add a second copy of anything? What fails when the copies disagree?
- Would a new reader find where a value comes from, and what can change it, in under a minute?
- Does each new comment carry a contract, an invariant or a reason, and each new function hide
  something? (§9, §10)

Before you push, run `bun run check` and the tests that cover what you changed: what they find in
seconds, CI finds in minutes. What §9 and §10 decide about a change is a reader's judgement, and the
reader of this repo is whoever reads the diff.
