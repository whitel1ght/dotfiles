import { test } from "node:test";
import assert from "node:assert/strict";

import { FollowupDelivery, decisionsSession } from "./followup.ts";
import { followupPrompt } from "./mod/followup.ts";

const CARD = { id: "D-180", kind: "answer", status: "open", question: "Why is CI red?", session: "pid:42", followup: "and the flaky one?", discussion_count: 1 };

function setup(stdout: () => string) {
  const sent: string[] = [];
  const f = new FollowupDelivery({ list: async () => stdout(), session: "pid:42", send: (text) => void sent.push(text) });
  return { f, sent };
}

test("the session id is the one the decisions MCP server stamps: DECISIONS_OWNER, CLAUDE_CODE_SESSION_ID, then pid", () => {
  assert.equal(decisionsSession({ DECISIONS_OWNER: "me", CLAUDE_CODE_SESSION_ID: "cc" }, 42), "me");
  assert.equal(decisionsSession({ DECISIONS_OWNER: "", CLAUDE_CODE_SESSION_ID: "cc" }, 42), "cc");
  assert.equal(decisionsSession({}, 42), "pid:42");
});

test("a follow-up on this session's answer card is sent once, a newer one again", async () => {
  let cards = [CARD];
  const { f, sent } = setup(() => JSON.stringify(cards));
  f.noteCard();
  await f.tick();
  await f.tick();
  assert.deepEqual(sent, [followupPrompt([CARD])]);
  const next = { ...CARD, followup: "and the other test?", discussion_count: 3 };
  cards = [next];
  await f.tick();
  assert.deepEqual(sent, [followupPrompt([CARD]), followupPrompt([next])]);
});

test("a follow-up whose send failed is sent again on the next tick", async () => {
  const sent: string[] = [];
  let fail = true;
  const f = new FollowupDelivery({
    list: async () => JSON.stringify([CARD]),
    session: "pid:42",
    send: (text) => {
      if (fail) throw new Error("busy");
      sent.push(text);
    },
  });
  f.noteCard();
  await assert.rejects(f.tick());
  fail = false;
  await f.tick();
  assert.deepEqual(sent, [followupPrompt([CARD])]);
});

test("another session's card or a failed list sends nothing", async () => {
  for (const stdout of [JSON.stringify([{ ...CARD, session: "pid:7" }]), ""]) {
    const { f, sent } = setup(() => stdout);
    f.noteCard();
    await f.tick();
    assert.deepEqual(sent, []);
  }
});

test("a session with no card polls once every 20 ticks, and at full rate after noteCard", async () => {
  let lists = 0;
  const f = new FollowupDelivery({
    list: async () => {
      lists += 1;
      return "[]";
    },
    session: "pid:42",
    send: () => {},
  });
  for (let i = 0; i < 19; i++) await f.tick();
  assert.equal(lists, 0);
  await f.tick();
  assert.equal(lists, 1);
  for (let i = 0; i < 19; i++) await f.tick();
  assert.equal(lists, 1);
  f.noteCard();
  await f.tick();
  assert.equal(lists, 2);
});
