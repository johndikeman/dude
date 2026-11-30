import test from "node:test";
import assert from "node:assert/strict";
import { isDudeTrigger } from "../src/discord-trigger.js";

const SELF = "self-bot";

test("dude1 responds to a reply to its own message", () => {
  assert.equal(isDudeTrigger({ referencedAuthorId: SELF, selfId: SELF }), true);
});

test("dude1 ignores a reply to another bot (dude2 regression)", () => {
  assert.equal(isDudeTrigger({ referencedAuthorId: "dude2-bot", selfId: SELF }), false);
});

test("dude1 still responds to direct tags and DMs", () => {
  assert.equal(isDudeTrigger({ mentionedSelf: true, selfId: SELF }), true);
  assert.equal(isDudeTrigger({ isDm: true, selfId: SELF }), true);
});

test("plain chatter does not trigger dude1", () => {
  assert.equal(isDudeTrigger({ referencedAuthorId: null, selfId: SELF }), false);
  assert.equal(isDudeTrigger({ selfId: null }), false);
});
