import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBot, type SlackReply } from "../src/bot.ts";
import { acceptEvent } from "../src/slack-event.ts";
import { SlackMissingScopeError } from "../src/slack.ts";
import { Store } from "../src/store.ts";
import type { LaunchInput, T3Attachment } from "../src/t3.ts";
import { ALLOWED, CONFIG, mention, stubT3 } from "./fixtures.ts";

const pngFile = {
  id: "F1",
  name: "shot.png",
  mimetype: "image/png",
  size: 4,
  url_private_download: "https://files.slack.com/shot.png",
};

const txtFile = {
  id: "F2",
  name: "notes.txt",
  mimetype: "text/plain",
  size: 11,
  url_private_download: "https://files.slack.com/notes.txt",
};

test("acceptEvent accepts file_share direct messages with or without caption text", () => {
  const msg = acceptEvent(
    mention("", {
      type: "message",
      channel_type: "im",
      subtype: "file_share",
      channel: "D1",
      files: [pngFile],
    }),
    ALLOWED,
  );
  assert.deepEqual(msg, {
    channel: "D1",
    ts: "100.1",
    threadTs: "100.1",
    text: "",
    files: [
      {
        id: "F1",
        name: "shot.png",
        mimetype: "image/png",
        size: 4,
        urlPrivateDownload: "https://files.slack.com/shot.png",
      },
    ],
  });
});

function setup(
  t: TestContext,
  downloadFile: (url: string, mime?: string) => Promise<Uint8Array> = async () =>
    new Uint8Array([137, 80, 78, 71]),
) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const launches: LaunchInput[] = [];
  const uploaded: { name: string; bytes: Uint8Array }[] = [];
  const sentAttachments: { threadId: string; attachments: ReadonlyArray<T3Attachment>; message?: string }[] = [];
  const replies: SlackReply[] = [];
  const t3 = stubT3({
    launch: async (input) => {
      launches.push(input);
      return { threadId: "thread-1", projectId: "p", runId: "run-1", status: "queued" };
    },
    sendAttachments: async (input) => {
      sentAttachments.push({
        threadId: input.threadId,
        attachments: input.attachments,
        ...(input.message === undefined ? {} : { message: input.message }),
      });
      return { threadId: input.threadId, runId: "run-2", delivery: "started" };
    },
    prepareUpload: async (upload) => ({
      attachmentId: `pending:${upload.name}`,
      relativeUrl: `/api/attachments/upload/${upload.name}`,
      uploadUrl: `http://localhost:3773/api/attachments/upload/${upload.name}`,
    }),
    uploadAttachment: async (prepared, bytes) => {
      uploaded.push({ name: prepared.attachmentId, bytes });
    },
    read: async () => ({
      thread: { status: "completed", pendingRequestCount: 0 },
      recentRuns: [],
      items: [
        {
          position: 1,
          runId: "run-1",
          type: "assistant_message",
          status: "completed",
          text: "I see the file.",
          textTruncated: false,
        },
        {
          position: 2,
          runId: "run-2",
          type: "assistant_message",
          status: "completed",
          text: "Got the second file.",
          textTruncated: false,
        },
      ],
      earlierPosition: null,
    }),
  });
  const bot = createBot({
    config: CONFIG,
    t3,
    store,
    reply: async (r) => replies.push(r),
    readThread: async () => [],
    downloadFile,
    log: () => {},
  });
  return { bot, launches, uploaded, sentAttachments, texts: () => replies.map((r) => r.text) };
}

test("uploads a Slack screenshot and launches on the hub, then sends follow-up attachment", async (t) => {
  const { bot, launches, uploaded, sentAttachments, texts } = setup(t);
  await bot.handle(
    mention("en: what is in this screenshot?", {
      type: "message",
      channel_type: "im",
      subtype: "file_share",
      files: [pngFile],
    }),
  );
  assert.equal(uploaded.length, 1);
  assert.deepEqual(launches[0]?.attachments, [
    { type: "image", id: "pending:shot.png", name: "shot.png", mimeType: "image/png", sizeBytes: 4 },
  ]);
  assert.equal(texts().at(-1), "I see the file.");

  await bot.handle(
    mention("and this one?", {
      type: "message",
      channel_type: "im",
      subtype: "file_share",
      ts: "100.2",
      thread_ts: "100.1",
      files: [pngFile],
    }),
  );
  assert.equal(sentAttachments.length, 1);
  assert.equal(sentAttachments[0]?.attachments.length, 1);
  assert.equal(texts().at(-1), "Got the second file.");
});

test("inlines plain text files for linked machines and rejects binary attachments on linked machines", async (t) => {
  const { bot, launches, uploaded, texts } = setup(
    t,
    async () => new TextEncoder().encode("hello world"),
  );
  await bot.handle(
    mention("wsl: read this", {
      type: "message",
      channel_type: "im",
      subtype: "file_share",
      files: [txtFile],
    }),
  );
  assert.equal(uploaded.length, 0);
  assert.equal(launches.length, 1);
  assert.match(launches[0]!.message, /notes\.txt/);
  assert.match(launches[0]!.message, /hello world/);

  await bot.handle(
    mention("wsl: check shot", {
      type: "message",
      channel_type: "im",
      subtype: "file_share",
      ts: "100.2",
      files: [pngFile],
    }),
  );
  assert.equal(launches.length, 1);
  assert.match(texts().at(-1)!, /linked machines like \*\*wsl\*\*/);
});

test("explains missing files:read scope cleanly", async (t) => {
  const { bot, launches, texts } = setup(t, async () => {
    throw new SlackMissingScopeError("403");
  });
  await bot.handle(
    mention("", {
      type: "message",
      channel_type: "im",
      subtype: "file_share",
      files: [pngFile],
    }),
  );
  assert.equal(launches.length, 0);
  assert.match(texts()[0]!, /files:read/);
});
