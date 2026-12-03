/**
 * A comment thread still open holds the thread's Archive, as the window shows
 * it (a personal branch, own/open-threads-guard): the whole window (InboxApp)
 * over a REAL Inbox in a temp data dir (its own process,
 * tests/helpers/inbox-dom-server.ts), with sent comments kept in view turned
 * on or off through Settings' own route. What is proved: while a sent
 * comment is open, the thread header's ⋯ Archive item says how many comment
 * threads are still open (a resolved one opened again by the agent's reply
 * or the person's draft reply counts), and its press leads to the oldest
 * (its box under the block its passage is in, in the agent's message or in
 * a Markdown file, the file open at its card, rung with focus on its
 * Resolve) and archives nothing; once it is resolved (its box folded) the
 * item archives as before; a list row's Archive says why and opens the
 * thread; Archive all keeps the thread and its toast says so; with the
 * switch off nothing holds.
 * The server side is proved in packages/server/inbox-open-threads-guard.test.ts.
 *
 * DOM-gated: runs under DOM_TESTS=1 (happy-dom), from tests/dom-test-list.txt.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const hasDom = typeof document !== 'undefined';
const { InboxApp } = (hasDom ? await import('./App') : {}) as typeof import('./App');

const SERVER_SCRIPT = resolve(import.meta.dir, '../../tests/helpers/inbox-dom-server.ts');

type World = { project: string; filed: string; attachment: string };
let child: ReturnType<typeof Bun.spawn> | null = null;
let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
let buffered = '';
let port = 0;
let worlds: World[] = [];
let world: World = { project: '', filed: '', attachment: '' };
let dir: string | null = null;
let root: Root | null = null;
let host: HTMLElement | null = null;
let savedFetch: typeof fetch;
let savedEventSource: unknown;
let posted: string[] = [];

function loopback(path: string, method = 'GET', body?: string): Promise<{ status: number; text: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { 'Content-Type': 'application/json', Host: `127.0.0.1:${port}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    if (body) req.write(body);
    req.end();
  });
}

async function postJson(path: string, body: unknown): Promise<Record<string, any>> {
  const answer = await loopback(path, 'POST', JSON.stringify(body));
  if (answer.status !== 200) throw new Error(`${path}: ${answer.status} ${answer.text}`);
  return JSON.parse(answer.text);
}

async function nextLine(): Promise<string> {
  while (!buffered.includes('\n')) {
    const { value, done } = await reader!.read();
    if (done) throw new Error('the Inbox stopped');
    buffered += new TextDecoder().decode(value);
  }
  const at = buffered.indexOf('\n');
  const line = buffered.slice(0, at);
  buffered = buffered.slice(at + 1);
  return line;
}

async function command<T>(value: unknown): Promise<T> {
  (child!.stdin as import('bun').FileSink).write(`${JSON.stringify(value)}\n`);
  (child!.stdin as import('bun').FileSink).flush();
  return JSON.parse(await nextLine()) as T;
}

beforeAll(async () => {
  if (!hasDom) return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'plannotator-inbox-open-threads-guard-dom-')));
  // Never the real tailscale, never the real data dir.
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'tailscale'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'bin', 'tailscale'), 0o755);
  // The switch is Settings' to turn (config.json): an env var would decide it instead.
  const { PLANNOTATOR_EXPERIMENTAL: _decides, ...env } = process.env;
  child = Bun.spawn(['bun', SERVER_SCRIPT, join(dir, 'data'), join(dir, 'projects'), '6'], {
    env: { ...env, DOM_TESTS: '0', PLANNOTATOR_DATA_DIR: join(dir, 'data'), PLANNOTATOR_RELAY_URL: 'http://127.0.0.1:9', HOME: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const started = JSON.parse(await nextLine()) as { port: number; worlds: World[] };
  port = started.port;
  worlds = started.worlds;
});

afterAll(async () => {
  if (!hasDom) return;
  reader?.releaseLock();
  child?.kill();
  await child?.exited;
  child = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

beforeEach(() => {
  if (!hasDom) return;
  world = worlds.shift()!;
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? String(init.body) : undefined;
    if (method === 'POST') posted.push(path);
    const answer = await loopback(path, method, body);
    return new Response(answer.text, { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  savedEventSource = (globalThis as Record<string, unknown>).EventSource;
  (globalThis as Record<string, unknown>).EventSource = class {
    addEventListener() {}
    close() {}
  };
  posted = [];
  window.location.hash = '';
});

afterEach(() => {
  if (!hasDom) return;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  globalThis.fetch = savedFetch;
  (globalThis as Record<string, unknown>).EventSource = savedEventSource;
});

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function renderApp(hash: string) {
  window.location.hash = hash;
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(<InboxApp />);
  });
  return host;
}

const keepSentComments = (on: boolean) => postJson('/api/inbox/settings', { experimental: { persistent_comments: on } });

/** A comment on selected words, as the window's viewer makes it: `blockId`, the block they are in (a message of one paragraph: `block-0`; notes.md's paragraph: `block-1`). */
function words(id: string, originalText: string, text: string, blockId = 'block-1') {
  return { id, blockId, startOffset: 0, endOffset: originalText.length, type: 'COMMENT', text, originalText, createdA: 1 };
}

/** An agent's message with one comment on its words, sent in the person's reply. */
async function commentedMessage(session: string, id: string): Promise<string> {
  const { sent } = await command<{ sent: string }>({ send: { project: world.project, session, body: 'Retries now back off for a minute at most.' } });
  await postJson(`/api/inbox/messages/${sent}/annotations`, { annotation: words(id, 'a minute at most', 'Why a minute?', 'block-0') });
  await postJson(`/api/inbox/messages/${sent}/reply`, { idempotency_key: `k-${id}`, feedback: '# Feedback', annotation_ids: [id] });
  return sent;
}

/** Base UI opens a menu on the pointer's press, as a person's click does. */
async function press(target: HTMLElement) {
  await act(async () => {
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    target.click();
  });
}

/** The header's ⋯ opened; its Archive item. */
async function archiveItem(el: HTMLElement): Promise<HTMLElement> {
  await until(() => el.querySelector('section.ib-pane [data-thread-more]') !== null, 'the header ⋯');
  await press(el.querySelector<HTMLElement>('section.ib-pane [data-thread-more]')!);
  await until(() => document.querySelector('[data-thread-menu] [data-thread-archive-item]') !== null, 'the Archive item in the ⋯ menu');
  return document.querySelector<HTMLElement>('[data-thread-menu] [data-thread-archive-item]')!;
}

const archivedFoot = (el: HTMLElement) => el.textContent?.includes('Archived. The next message from') ?? false;
const storedArchived = async (thread: string) => (JSON.parse((await loopback(`/api/inbox/threads/${thread}`)).text) as { thread: { resolved_at: string | null } }).thread.resolved_at !== null;

test.skipIf(!hasDom)("on: while a sent comment is open, Archive says so and leads to its box under its passage in the message, archiving nothing; resolved, it archives", async () => {
  await keepSentComments(true);
  const sent = await commentedMessage('ses_guard_msg', 'guard-msg-1');
  const el = await renderApp(`#thread=${sent}`);
  const box = () => el.querySelector<HTMLElement>(`[data-message-article="${sent}"] [data-sent-comments] [data-sent-comment="guard-msg-1"]`);
  // The message folds once answered: the item unfolds it to bring the box into view.
  await until(() => el.querySelector(`[data-message-article="${sent}"]`) !== null, 'the thread');

  const held = await archiveItem(el);
  expect(held.getAttribute('data-thread-archive-held')).toBe('1');
  // Deliberate: the item says why it does not archive (the assignment's words).
  expect(held.textContent).toContain('1 comment thread still open');
  await act(async () => held.click());
  await until(() => box()?.classList.contains('ib-q-target') === true, "the open comment's box rung in its message");
  // Under the block its passage is in, not at the message's end ("Passage not found").
  expect(box()!.closest('[data-sent-lost]') === null).toBe(true);
  await until(() => document.activeElement === box()!.querySelector('[data-sent-resolve]'), 'focus on its Resolve');
  expect(posted.some((path) => path.includes(`${sent}/resolve`))).toBe(false);
  expect(archivedFoot(el)).toBe(false);
  expect(await storedArchived(sent)).toBe(false);

  act(() => box()!.querySelector<HTMLButtonElement>('[data-sent-resolve]')!.click());
  // Resolved with nothing open under it: its box folds to one "Resolved" line.
  await until(() => box()?.hasAttribute('data-sent-folded') === true, 'the comment resolved and its box folded');
  expect(box()!.hasAttribute('data-sent-resolved')).toBe(true);
  const item = await archiveItem(el);
  expect(item.hasAttribute('data-thread-archive-held')).toBe(false);
  expect(item.textContent).toContain('Archive thread');
  await act(async () => item.click());
  // Archived, the thread closes (upstream's archiveLeave.ts).
  await until(() => !window.location.hash.includes('thread='), 'the thread closed');
  expect(await storedArchived(sent)).toBe(true);
}, 30_000);

test.skipIf(!hasDom)("on: an open comment on a file holds it too, and the item opens the file at its card and its box under its passage", async () => {
  await keepSentComments(true);
  await postJson('/api/inbox/annotations', { attachment_id: world.attachment, version: 'current', annotation: words('guard-file-1', 'The plan, in short.', 'Say more.') });
  await postJson(`/api/inbox/messages/${world.filed}/reply`, { idempotency_key: 'k-guard-file', feedback: '# Feedback', annotation_ids: ['guard-file-1'] });
  const el = await renderApp(`#thread=${world.filed}`);
  const card = () => document.querySelector(`[data-annotation-id="guard-file-1"]`);
  // A Markdown file draws the thread as a box under the block its words are in (the pane sits beside the thread).
  const box = () => document.querySelector<HTMLElement>(`[data-sent-comments] [data-sent-comment="guard-file-1"]`);
  expect(card()).toBeNull();

  const held = await archiveItem(el);
  expect(held.textContent).toContain('1 comment thread still open');
  await act(async () => held.click());
  await until(() => card() !== null, "the file open at the comment's card");
  await until(() => box()?.classList.contains('ib-q-target') === true, "the comment's box rung in the file");
  expect(box()!.closest('[data-sent-lost]') === null).toBe(true);
  await until(() => document.activeElement === box()!.querySelector('[data-sent-resolve]'), 'focus on its Resolve');
  expect(posted.some((path) => path.includes(`${world.filed}/resolve`))).toBe(false);
  expect(await storedArchived(world.filed)).toBe(false);
}, 30_000);

test.skipIf(!hasDom)("on: a resolved comment opened again by the agent's reply or the person's draft reply holds it too", async () => {
  await keepSentComments(true);
  const { sent } = await command<{ sent: string }>({ send: { project: world.project, session: 'ses_guard_again', body: 'Deploys run at night, with a pager.' } });
  await postJson(`/api/inbox/messages/${sent}/annotations`, { annotation: words('again-1', 'at night', 'Who watches?', 'block-0') });
  await postJson(`/api/inbox/messages/${sent}/annotations`, { annotation: words('again-2', 'with a pager', 'Which pager?', 'block-0') });
  await postJson(`/api/inbox/messages/${sent}/reply`, { idempotency_key: 'k-again', feedback: '# Feedback', annotation_ids: ['again-1', 'again-2'] });
  await postJson('/api/inbox/annotations/again-1/resolve', { resolved: true });
  await postJson('/api/inbox/annotations/again-2/resolve', { resolved: true });
  await command({ commentReply: { comment: 'again-1', session: 'ses_guard_again', text: 'The on-call person.' } });
  await postJson('/api/inbox/annotations/again-2/replies', { annotation: { id: 'again-draft', text: 'And the backup?' } });

  const el = await renderApp(`#thread=${sent}`);
  await until(() => el.querySelector(`[data-message-article="${sent}"]`) !== null, 'the thread');
  const article = el.querySelector<HTMLElement>(`[data-message-article="${sent}"]`)!;
  if (article.hasAttribute('data-folded')) act(() => article.querySelector<HTMLButtonElement>('[data-fold-head]')!.click());
  // Both drawn open again under the message: the thread's files came.
  await until(() => el.querySelectorAll('[data-sent-comments] [data-sent-comment^="again-"]:not([data-sent-resolved])').length === 2, 'both comments open again');
  const held = await archiveItem(el);
  expect(held.getAttribute('data-thread-archive-held')).toBe('2');
}, 30_000);

test.skipIf(!hasDom)("on: a list row's Archive, held by an open comment thread, says why and opens the thread", async () => {
  await keepSentComments(true);
  const sent = await commentedMessage('ses_guard_row', 'guard-row-1');
  const el = await renderApp('');
  const rowOf = () => el.querySelector<HTMLElement>(`.ib-lbody [data-thread-id="${sent}"]`);
  await until(() => rowOf() !== null, 'the row');
  await act(async () => {
    rowOf()!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 200 }));
  });
  await until(() => document.querySelector('[data-row-menu] [data-row-action="archive"]') !== null, 'the row menu');
  await act(async () => document.querySelector<HTMLElement>('[data-row-menu] [data-row-action="archive"]')!.click());
  await until(() => window.location.hash === `#thread=${sent}`, 'the thread opened');
  // Deliberate: the refusal says how many, as the ⋯ item does.
  expect(document.querySelector('[data-inbox-toast]')?.textContent).toContain('1 comment thread still open');
  expect(await storedArchived(sent)).toBe(false);
}, 30_000);

test.skipIf(!hasDom)('on: Archive all keeps the thread an open comment thread holds, and its toast says so', async () => {
  await keepSentComments(true);
  const sent = await commentedMessage('ses_guard_all', 'guard-all-1');
  const el = await renderApp('');
  const projectRow = () => el.querySelector<HTMLElement>(`.ib-projrow[data-project="${world.project}"]`);
  await until(() => projectRow() !== null, 'the project in the sidebar');
  await press(projectRow()!.querySelector<HTMLElement>('.ib-pmore')!);
  await until(() => document.querySelector(`[data-project-menu="${world.project}"] [data-project-action="archive"]`) !== null, 'the project menu');
  await act(async () => document.querySelector<HTMLElement>(`[data-project-menu="${world.project}"] [data-project-action="archive"]`)!.click());
  await until(() => document.querySelector('[data-inbox-toast]') !== null, 'the toast');
  // Deliberate: the kept thread is said beside what the toast already says.
  expect(document.querySelector('[data-inbox-toast]')!.textContent).toContain('Kept 1 thread');
  expect(await storedArchived(sent)).toBe(false);
  expect(await storedArchived(world.filed)).toBe(true);
}, 30_000);

test.skipIf(!hasDom)('off: Archive archives the thread, open comments or not', async () => {
  await keepSentComments(false);
  const sent = await commentedMessage('ses_guard_off', 'guard-off-1');
  const el = await renderApp(`#thread=${sent}`);
  await until(() => el.querySelector(`[data-message-article="${sent}"]`) !== null, 'the thread');
  const item = await archiveItem(el);
  expect(item.hasAttribute('data-thread-archive-held')).toBe(false);
  expect(item.textContent).toContain('Archive thread');
  await act(async () => item.click());
  // Archived, the thread closes (upstream's archiveLeave.ts).
  await until(() => !window.location.hash.includes('thread='), 'the thread closed');
  expect(await storedArchived(sent)).toBe(true);
}, 30_000);
