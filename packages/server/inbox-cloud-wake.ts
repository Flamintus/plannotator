
import {
  INBOX_CLOUD_WAKE_GAP_MS,
  inboxCloudAnswer,
  inboxCloudHostOf,
  inboxCloudWakeBody,
  inboxCloudWakeSettled,
  isInboxCloudSession,
  type InboxCloudWake,
  type InboxCloudWakeItem,
} from "@plannotator/core/inbox-cloud";
import type { InboxWakeItem } from "@plannotator/core/inbox-comment-sends";
import { inboxSentFromLine, type InboxMessage } from "@plannotator/core/inbox-types";
import type { InboxReplyCommand } from "@plannotator/shared/inbox/connection";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import { hasCloudWake, type InboxCloudAgent, type InboxCloudAgents, type InboxCloudWakeAgent } from "./inbox-cloud-agents";
import { wakeItemCommand } from "./inbox-comment-send-delivery";
import { postCloudWebhook } from "./inbox-cloud-post";

const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const POSTED = new Set(["started", "uncertain", "sending"]);

export interface InboxCloudWaker {
  status(session: string): "alive" | "dead" | null;
  agentsChanged(agents: readonly InboxCloudAgent[]): void;
  sweep(): Promise<void>;
  stop(): void;
}

export function createInboxCloudWake(options: {
  store: InboxStore;
  agents: InboxCloudAgents;
  pin: (session: string, root: string | null, name: string, host?: string) => void;
  threadUrl: (threadId: string) => string;
  /** A wake item that carries the person's comment sends (inbox-comment-send-delivery.ts): its command, whose text the run gets. */
  commentCommandOf?: (item: InboxWakeItem, session: string) => InboxReplyCommand;
  /** The person's sent comments are on: their comment sends wake the agent too, one per item (inbox-comment-send-delivery.ts). */
  commentSends?: () => boolean;
  now?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
  gapMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
}): InboxCloudWaker {
  const { store, agents } = options;
  const now = options.now ?? Date.now;
  const gap = options.gapMs ?? INBOX_CLOUD_WAKE_GAP_MS;
  const log = options.log ?? ((line: string) => void process.stderr.write(`Inbox: ${line}\n`));
  let stopped = false;
  let first = true;
  const pinned = new Map<string, string>();
  const lastWake = new Map<string, number>();
  const backoff = new Map<string, number>();
  const limitedUntil = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nextDue: number | null = null;

  const iso = (ms: number) => new Date(ms).toISOString();

  const pinAll = (list: readonly InboxCloudAgent[]) => {
    const seen = new Set<string>();
    for (const agent of list) {
      seen.add(agent.session);
      options.pin(agent.session, agents.homeRoot(agent), agent.name, inboxCloudHostOf(agent.preset));
      pinned.set(agent.session, agent.name);
    }
    for (const session of [...pinned.keys()]) {
      if (seen.has(session)) continue;
      options.pin(session, null, "");
      pinned.delete(session);
    }
  };

  const setWake = (item: InboxMessage, session: string, wake: InboxCloudWake) => {
    const before = store.message(item.id)?.cloud_wake;
    if (before && before.state === wake.state && before.next_at === wake.next_at && before.run_url === wake.run_url && before.status === wake.status) return;
    try {
      store.recordCloudWake(item.id, wake, session, inboxCloudHostOf(agents.agent(session)?.preset ?? wake.preset ?? "other"));
    } catch {
    }
  };

  /**
   * A comment send waiting alone has no line to keep its wake on: kept here, by send and session, while it waits.
   * shortcut: lost on a restart, so a send whose post was cut short or had no answer may wake the agent once more then; keep it on the send's record if that happens.
   */
  const sendWakes = new Map<string, InboxCloudWake>();
  const sendKey = (item: InboxWakeItem, session: string) => `${item.id}.${session}`;
  /** An item's wake: its message's (as listed, or `fresh`: as the store has it now), or a send's kept here. */
  const wakeOf = (item: InboxWakeItem, session: string, fresh = false): InboxCloudWake | null | undefined =>
    item.message ? (fresh ? store.message(item.id)?.cloud_wake : item.message.cloud_wake) : sendWakes.get(sendKey(item, session));
  /** A wake item's state; a run that started settles the comment sends it carries (a message's delivery settles none). */
  const setItemWake = (item: InboxWakeItem, session: string, wake: InboxCloudWake) => {
    if (item.message) setWake(item.message, session, wake);
    else sendWakes.set(sendKey(item, session), wake);
    if (wake.state !== "started" || item.sends.length === 0) return;
    try {
      store.recordCommentSendsDelivery(item.sends.map((send) => send.id), { host: inboxCloudHostOf(agents.agent(session)?.preset ?? wake.preset ?? "other"), session });
    } catch {
    }
  };

  const lastWakeOf = (threadId: string): number => {
    const known = lastWake.get(threadId);
    if (known !== undefined) return known;
    let latest = 0;
    for (const message of store.thread(threadId)?.messages ?? []) {
      const wake = message.cloud_wake;
      if (wake && POSTED.has(wake.state)) latest = Math.max(latest, Date.parse(wake.at) || 0);
    }
    lastWake.set(threadId, latest);
    return latest;
  };

  const schedule = (due: number) => {
    if (stopped) return;
    if (nextDue !== null && nextDue <= due && timer) return;
    if (timer) clearTimeout(timer);
    nextDue = due;
    timer = setTimeout(() => {
      timer = null;
      nextDue = null;
      void sweep();
    }, Math.max(0, due - now()) + 10);
    (timer as { unref?: () => void }).unref?.();
  };

  // Where the person wrote it, when away from this computer (inbox-sent-from.ts): the one line under their words.
  // The message's own body; with comment sends, the text their session's wake reads (the person's words, then the comments).
  const wakeItem = (item: InboxWakeItem, session: string): InboxCloudWakeItem => {
    const { message } = item;
    const body = wakeItemCommand(item, session, (own) => own, options.commentCommandOf).body;
    const from = message ? inboxSentFromLine(message) : null;
    return { id: item.id, at: message?.created_at ?? item.sends[0]!.created_at, body: from ? `${body}\n\n${from}` : body, files: message?.attachments?.length ?? 0 };
  };

  const wakeThread = async (agent: InboxCloudWakeAgent, threadId: string, listed: InboxWakeItem[]): Promise<number | null> => {
    const thread = store.thread(threadId);
    if (!thread) return null;
    const items = listed.filter((item) => !item.message || store.handover.hand(item.message, agent.session, "cloud"));
    if (items.length === 0) return null;
    const at = now();
    lastWake.set(threadId, at);
    for (const item of items) setItemWake(item, agent.session, { state: "sending", name: agent.name, preset: agent.preset, at: iso(at) });
    // Comment sends alone: the thread's first message stands for them.
    const context = store.wakeContext(items.filter((item) => item.message).at(-1)?.message ?? store.message(threadId)!, agent.session);
    const body = inboxCloudWakeBody(agent.preset, {
      name: agent.name,
      thread: { id: threadId, subject: thread.thread_name || thread.subject || "", url: options.threadUrl(threadId) },
      items: items.map((item) => wakeItem(item, agent.session)),
      open: { questions: context.open_questions, actions: context.open_actions },
    });
    const sent = await postCloudWebhook(agent, body, { fetch: options.fetch, timeoutMs: options.timeoutMs });
    const done = now();
    const settle = (wake: Omit<InboxCloudWake, "name" | "at">) => {
      for (const item of items) setItemWake(item, agent.session, { ...wake, name: agent.name, preset: agent.preset, at: iso(done) } as InboxCloudWake);
    };
    const giveBack = () => {
      for (const item of items) store.handover.giveBack(item.id, agent.session);
    };
    const retryLater = (status?: number): number => {
      giveBack();
      const wait = Math.min((backoff.get(threadId) ?? (options.retryMs ?? RETRY_FIRST_MS) / 2) * 2, RETRY_MAX_MS);
      backoff.set(threadId, wait);
      lastWake.set(threadId, 0);
      settle({ state: "retrying", next_at: iso(done + wait), ...(status ? { status } : {}) });
      log(`Could not wake the cloud agent "${agent.name}"${status ? ` (it answered ${status})` : " (no connection)"}. Trying again later.`);
      return done + wait;
    };
    if (sent.kind === "timeout") {
      settle({ state: "uncertain" });
      log(`The cloud agent "${agent.name}" did not answer in time; that wake is not sent again.`);
      return null;
    }
    if (sent.kind === "unreachable") return retryLater();
    const answer = inboxCloudAnswer(agent.preset, sent.status, sent.retryAfter, sent.body, done);
    switch (answer.kind) {
      case "started":
        backoff.delete(threadId);
        settle({ state: "started", ...(answer.run_url ? { run_url: answer.run_url } : {}) });
        return null;
      case "retry":
        return retryLater(answer.status);
      case "rate_limited":
        giveBack();
        lastWake.set(threadId, 0);
        limitedUntil.set(agent.session, done + answer.wait_ms);
        settle({ state: "rate_limited", next_at: iso(done + answer.wait_ms) });
        log(`The cloud agent "${agent.name}" is at its hourly limit; the next wake waits.`);
        return done + answer.wait_ms;
      case "key_rejected":
        giveBack();
        lastWake.set(threadId, 0);
        settle({ state: "key_rejected", status: answer.status });
        agents.markKeyRejected(agent.session);
        log(`The cloud agent "${agent.name}" refused its key. Paste the new key in Settings → Remote devices.`);
        return null;
      case "failed":
        giveBack();
        settle({ state: "failed", status: answer.status });
        log(`Could not wake the cloud agent "${agent.name}" (it answered ${answer.status}).`);
        return null;
    }
  };

  const sweepOnce = async (): Promise<void> => {
    const list = agents.list();
    const sessions = new Set(list.map((agent) => agent.session));
    if (sessions.size === 0) return;
    const pending = store.pendingWakeItemsFor(sessions, { tags: true, sends: options.commentSends?.() === true });
    const waiting = new Set([...pending].flatMap(([session, all]) => all.map((item) => sendKey(item, session))));
    for (const key of [...sendWakes.keys()]) if (!waiting.has(key)) sendWakes.delete(key);
    const startPass = first;
    first = false;
    for (const [session, all] of pending) {
      const agent = agents.agent(session);
      if (!agent || !hasCloudWake(agent)) continue;
      if (startPass) for (const { message } of all) if (message?.cloud_wake?.state === "sending") setWake(message, session, { ...message.cloud_wake, state: "uncertain" });
      for (const { message } of all) if (message && POSTED.has(message.cloud_wake?.state ?? "")) store.handover.hand(message, session, "cloud");
      // The note that a session's questions moved never starts a run: it is for a session that comes on its own. Nor do
      // Ship's stop and closed lines (`ship_note` `stop`): a run started only to be told to stop would act on the PR.
      // Ship's update note (`watch`) wakes a shipping cloud agent as any reply would.
      const open = all.filter((item) => !item.message?.moved_note && item.message?.ship_note?.kind !== "stop" && !inboxCloudWakeSettled(wakeOf(item, session, true)));
      const byThread = new Map<string, InboxWakeItem[]>();
      for (const item of open) (byThread.get(item.thread_id) ?? byThread.set(item.thread_id, []).get(item.thread_id)!).push(item);
      for (const [threadId, items] of byThread) {
        if (stopped) return;
        if (agent.key_rejected_at) {
          for (const item of items) if (wakeOf(item, session)?.state !== "key_rejected") setItemWake(item, session, { state: "key_rejected", name: agent.name, preset: agent.preset, at: iso(now()) });
          continue;
        }
        const t = now();
        const retryAt = Math.max(0, ...items.map((item) => wakeOf(item, session)).map((wake) => (wake?.state === "retrying" || wake?.state === "rate_limited" ? Date.parse(wake.next_at ?? "") || 0 : 0)));
        const due = Math.max(lastWakeOf(threadId) + gap, limitedUntil.get(session) ?? 0, retryAt);
        if (t < due) {
          for (const item of items) {
            const state = wakeOf(item, session)?.state;
            if (state === "retrying" || state === "rate_limited") continue;
            setItemWake(item, session, { state: "held", name: agent.name, preset: agent.preset, at: iso(t), next_at: iso(due) });
          }
          schedule(due);
          continue;
        }
        const lookAt = await wakeThread(agent, threadId, items);
        if (lookAt !== null) schedule(lookAt);
      }
    }
  };

  let sweeping: Promise<void> | null = null;
  let again = false;
  const sweep = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (sweeping) {
      again = true;
      return sweeping;
    }
    sweeping = (async () => {
      try {
        do {
          again = false;
          await sweepOnce();
        } while (again && !stopped);
      } catch (error) {
        log(`the cloud wake could not run: ${error instanceof Error ? error.name : "error"}`);
      } finally {
        sweeping = null;
      }
    })();
    return sweeping;
  };

  let queued = false;
  const unsubscribe = store.subscribe((line) => {
    // The person's message, or their comment send.
    if (line.kind !== "message" && line.kind !== "comment_send") return;
    if (line.kind === "message" && (line.record as InboxMessage).author.kind !== "person") return;
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      void sweep();
    }, 0);
  });

  pinAll(agents.list());
  void sweep();

  return {
    status: (session) => (!isInboxCloudSession(session) ? null : agents.agent(session) ? "alive" : "dead"),
    agentsChanged: (list) => {
      const paired = new Set(list.map((agent) => agent.session));
      const gone = new Set([...pinned.keys()].filter((session) => !paired.has(session)));
      if (gone.size > 0) {
        for (const [session, items] of store.pendingRepliesFor(gone, { tags: true })) {
          for (const item of items) {
            if (inboxCloudWakeSettled(item.cloud_wake)) continue;
            setWake(item, session, { state: "unpaired", name: pinned.get(session) ?? "the cloud agent", at: iso(now()) });
          }
        }
      }
      pinAll(list);
      for (const agent of list) if (!agent.key_rejected_at) limitedUntil.delete(agent.session);
      void sweep();
    },
    sweep,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    },
  };
}

