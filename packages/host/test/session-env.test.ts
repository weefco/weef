import assert from "node:assert/strict";
import test from "node:test";
import claude from "../../../adapters/claude/src/index.ts";
import codex from "../../../adapters/codex/src/index.ts";
import hermes from "../../../adapters/hermes/src/index.ts";
import pi from "../../../adapters/pi/src/index.ts";
import { agent, box } from "./support/box.ts";
import { sessionNames } from "./support/env.ts";

test("the helper names the session variable of every adapter here that has one", () => {
  for (const adapter of [claude, codex, hermes, pi]) {
    assert.ok(adapter.session !== undefined, adapter.name);
    assert.ok(sessionNames.includes(adapter.session.env), adapter.name);
  }
});

test("with each variable of a session set around it, a run that the helper starts has no owner", async () => {
  for (const name of sessionNames) {
    process.env[name] = "made-up";
    try {
      const at = box({ "a#0": { says: { ok: true } } });
      const run = await at.start([agent("a")]);
      const seen = await at.ok("wait", run);
      assert.equal(Object.hasOwn(seen, "owner"), false, `${name}: ${JSON.stringify(seen)}`);
      const inbox = await at.weef("inbox");
      assert.equal(inbox.code, 2, `${name}: ${inbox.stderr}${JSON.stringify(inbox.out)}`);
    } finally {
      delete process.env[name];
    }
  }
});
