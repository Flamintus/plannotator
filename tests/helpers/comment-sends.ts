/**
 * The person's comment sends (experimental "persistent-comments") for a wake's tests: a comment on an agent's message,
 * sent to that agent alone or with the words of a Finish, and the wake options that hand them over worded by the
 * server's own rules (packages/server/inbox-comment-send-delivery.ts), with no skills.
 */
import type { InboxCommentSend, InboxWakeItem } from "@plannotator/core/inbox-comment-sends";
import type { InboxMessage } from "@plannotator/core/inbox-types";
import type { InboxReplyCommand } from "@plannotator/shared/inbox/connection";
import type { InboxStore } from "@plannotator/shared/inbox/store";
import { wakeCommandOf } from "../../packages/server/inbox-comment-send-delivery";

/** `comment` on the first word of `asked` (an agent's message), sent to its session: alone, or riding `words` (a Finish). */
export function sendComment(store: InboxStore, asked: InboxMessage, id: string, comment: string, words: InboxMessage | null = null): InboxCommentSend {
  if (asked.author.kind !== "agent") throw new Error("comments go to an agent's message");
  const quote = asked.body.split(" ")[0]!;
  store.saveMessageAnnotation(asked.id, { id, blockId: "block-1", startOffset: 0, endOffset: quote.length, type: "COMMENT", text: comment, originalText: quote, createdA: 1 });
  return store.writeCommentSends(asked.thread_id, {
    mode: words ? "round" : "now",
    round: 1,
    idempotency_key: `send-${id}`,
    sends: [{ to: { host: asked.author.host, session: asked.author.session! }, drafts: [id], named: [], with_message: words?.id ?? null }],
  })[0]!;
}

/** A wake's options with sent comments on: `commentSends`, and `commentCommandOf` around the test's own `commandOf`. */
export function commentSendsOn(store: InboxStore, commandOf: (item: InboxMessage, session: string) => InboxReplyCommand) {
  return {
    commentSends: () => true,
    commentCommandOf: (item: InboxWakeItem, session: string) =>
      wakeCommandOf({ store, skillCatalog: () => [] }, item, session, { sendNow: false, url: "http://127.0.0.1/#thread", messageCommand: (message) => commandOf(message, session) }),
  };
}
