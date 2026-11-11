import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewLoop, REVIEW_LOOP_UNAVAILABLE_CODE, type ReviewLoop } from "@plannotator/shared/review-loop";
import { createExternalAnnotationHandler } from "./external-annotations";
import { handleReviewLoopRequest, reviewLoopServed } from "./review-loop";
import { resetSessionTailnetForTests, sessionTailnetGate, setSessionTailnetOwners, setSessionTailnetServedUrl, type SessionTailnetGate } from "./session-tailnet";

// A session published over the tailnet serves its review loop as it serves
// "Ask this session": to a tab on this machine and to the owner's through
// `tailscale serve`. The failures guarded: another device on the tailnet reads
// or writes the agent session's review (by the routes or by the stream's
// `review-threads` and `messages`), or this machine or the owner is refused it.

const OWNER = "owner@example.com";
const NAME = "studio.tail0000.ts.net";
const PORT = 4321;
let dataDir: string;
let loop: ReviewLoop;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "server-review-loop-"));
  setSessionTailnetOwners([OWNER]);
  setSessionTailnetServedUrl(`https://${NAME}/`);
  loop = createReviewLoop({
    dataDir,
    enabled: true,
    target: { kind: "file", path: "/repo/notes.md" },
    to: { host: "claude-code", session: "ses_1" },
    root: "/repo",
    carrier: () => ({ ready: true, busy: false, toolReply: false, deliver: () => {} }),
    broadcast: () => {},
    hostToken: () => "k".repeat(43),
    getServerPort: () => PORT,
    pollMs: 60_000,
    log: () => {},
  });
});
afterEach(() => {
  loop.dispose();
  rmSync(dataDir, { recursive: true, force: true });
  resetSessionTailnetForTests();
});

const local = { host: `127.0.0.1:${PORT}` };
const through = (login: string) => ({ host: NAME, "tailscale-user-login": login, "x-forwarded-for": "100.64.0.9" });

/** A loop path asked with these headers, in a session whose tailnet gate is `tailnet` (undefined: never published). */
async function ask(tailnet: SessionTailnetGate | undefined, headers: Record<string, string>, pathname: string, body?: unknown) {
  const url = new URL(`http://127.0.0.1:${PORT}${pathname}`);
  const req = new Request(url, body === undefined ? { headers } : { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = (await handleReviewLoopRequest(req, url, loop, tailnet))!;
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("the review loop of a session published over the tailnet", () => {
  test("this machine and the owner get the loop", async () => {
    expect((await ask(sessionTailnetGate, local, "/api/threads")).body.available).toBe(true);
    expect((await ask(sessionTailnetGate, through(OWNER), "/api/threads")).body.available).toBe(true);
  });

  test("another device gets a session without the loop: its read is off and every write refused", async () => {
    expect(await ask(sessionTailnetGate, through("guest@example.com"), "/api/threads")).toEqual({ status: 200, body: { available: false } });
    const send = await ask(sessionTailnetGate, through("guest@example.com"), "/api/threads/send", { mode: "now", comments: [] });
    expect(send.status).toBe(409);
    expect(send.body.code).toBe(REVIEW_LOOP_UNAVAILABLE_CODE);
    expect((await ask(sessionTailnetGate, through("guest@example.com"), "/api/threads/reopen", {})).status).toBe(409);
  });

  test("the owner's login under another Host is another device", async () => {
    expect((await ask(sessionTailnetGate, { ...through(OWNER), host: "other.tail0000.ts.net" }, "/api/threads")).body).toEqual({ available: false });
  });

  test("a session never published is unchanged: no gate", async () => {
    expect((await ask(undefined, through("guest@example.com"), "/api/threads")).body.available).toBe(true);
  });

  test("the stream of a page the loop is not served to never gets its events", async () => {
    const handler = createExternalAnnotationHandler("plan");
    const open = async (headers: Record<string, string>) => {
      const req = new Request(`http://127.0.0.1:${PORT}/api/external-annotations/stream`, { headers });
      const res = await handler.handle(req, new URL(req.url), { reviewLoop: reviewLoopServed(req, sessionTailnetGate) });
      return res!.body!.getReader();
    };
    const owner = await open(through(OWNER));
    const guest = await open(through("guest@example.com"));
    handler.broadcast({ type: "review-threads", available: false });
    handler.broadcast({ type: "messages", messages: [] });
    handler.broadcast({ type: "session-closed", by: "agent", unsentAnnotations: 0 });
    const types = async (reader: ReadableStreamDefaultReader<Uint8Array>, count: number) => {
      const seen: string[] = [];
      for (let i = 0; i < count; i++) {
        const { value } = await reader.read();
        seen.push(/"type":"([^"]+)"/.exec(new TextDecoder().decode(value))?.[1] ?? "");
      }
      await reader.cancel();
      return seen;
    };
    expect(await types(owner, 4)).toEqual(["snapshot", "review-threads", "messages", "session-closed"]);
    expect(await types(guest, 2)).toEqual(["snapshot", "session-closed"]);
  });
});
