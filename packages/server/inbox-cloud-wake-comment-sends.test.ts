/**
 * The person's comment sends and a cloud agent (inbox-cloud-wake.ts, experimental "persistent-comments"): a send
 * waiting alone starts a run of its own, a Finish's comments go with its words, and each is settled once the run
 * started. The cloud wake over a real store in a temp data dir, with a fake webhook (no network).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxAuthor, InboxMessage } from "@plannotator/core/inbox-types";
import type { InboxReplyCommand } from "@plannotator/shared/inbox/connection";
import { InboxStore } from "@plannotator/shared/inbox/store";
import { commentSendsOn, sendComment } from "../../tests/helpers/comment-sends";
import type { InboxCloudAgent, InboxCloudAgents } from "./inbox-cloud-agents";
import { createInboxCloudWake } from "./inbox-cloud-wake";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const CLOUD = "cloud.0123456789ab";

const commandOf = (item: InboxMessage): InboxReplyCommand => ({ type: "reply", id: item.id, thread_id: item.thread_id, reply_to: item.reply_to ?? null, subject: null, body: item.body, url: "http://127.0.0.1/#thread" });

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

function world() {
  const root = mkdtempSync(join(tmpdir(), "plannotator-cloud-wake-sends-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = InboxStore.open(join(root, "data"));
  const project = store.ensureProject({ name: "fern-api", root: "/tmp/fern-api" });
  const author: InboxAuthor = { kind: "agent", host: "cloud", session: CLOUD, name: "Night bot" };
  const asked = store.sendMessage({ project_id: project.id, author, subject: "Send a receipt", body: "Ship the receipt today?" }).message;
  const agent: InboxCloudAgent = {
    session: CLOUD,
    name: "Night bot",
    preset: "other",
    url: "https://hooks.example.invalid/wake",
    key: "test-key",
    project_id: project.id,
    created_at: "2026-11-24T00:00:00.000Z",
    key_set_at: "2026-11-24T00:00:00.000Z",
    key_rejected_at: null,
  };
  const agents = { list: () => [agent], agent: (session: string) => (session === CLOUD ? agent : null), homeRoot: () => null, markKeyRejected: () => {} } as unknown as InboxCloudAgents;
  const posted: string[] = [];
  const fakeFetch = (async (_url: string, init: { body: string }) => {
    posted.push(init.body);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const wake = createInboxCloudWake({ store, agents, pin: () => {}, threadUrl: (id) => `http://127.0.0.1:1/#thread=${id}`, fetch: fakeFetch, gapMs: 0, log: () => {}, ...commentSendsOn(store, commandOf) });
  cleanups.push(() => wake.stop());
  return { store, wake, posted, asked };
}

test("a comment send alone starts a run with its comments, a Finish's go with its words; each once, settled once the run started", async () => {
  const w = world();
  const alone = sendComment(w.store, w.asked, "c-1", "One store first.");
  await w.wake.sweep();
  await until(() => w.posted.length === 1);
  const first = JSON.parse(w.posted[0]!) as { messages: { id: string; body: string }[] };
  expect(first.messages.map((message) => message.id)).toEqual([alone.id]);
  expect(first.messages[0]!.body).toContain("One store first.");
  await until(() => !!w.store.commentSend(alone.id)!.delivery);
  expect(w.store.commentSend(alone.id)!.delivery).toMatchObject({ state: "delivered", session: CLOUD });

  const words = w.store.sendReply(w.asked.id, { words: "Two changes before Friday.", idempotency_key: "r-1" }).reply!;
  const riding = sendComment(w.store, w.asked, "c-2", "No press release yet.", words);
  await w.wake.sweep();
  await until(() => w.posted.length === 2);
  const second = JSON.parse(w.posted[1]!) as { messages: { id: string; body: string }[] };
  expect(second.messages.map((message) => message.id)).toEqual([words.id]);
  expect(second.messages[0]!.body.indexOf("Two changes before Friday.")).toBe(0);
  expect(second.messages[0]!.body).toContain("No press release yet.");
  await until(() => !!w.store.commentSend(riding.id)!.delivery);
  expect(w.store.message(words.id)!.delivery).toMatchObject({ session: CLOUD });

  await w.wake.sweep();
  await Bun.sleep(30);
  expect(w.posted).toHaveLength(2);
});
