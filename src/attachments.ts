import { SlackMissingScopeError } from "./slack.ts";
import type { SlackFile } from "./slack-event.ts";
import type { T3, T3Attachment } from "./t3.ts";

const MAX_ATTACHMENTS = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_INLINED_TEXT_BYTES = 100 * 1024;
const SUPPORTED_IMAGE_MIMES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".log",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".sh",
  ".sql",
  ".css",
  ".html",
  ".env",
]);

export class AttachmentError extends Error {}

export interface PreparedFiles {
  readonly attachments: ReadonlyArray<T3Attachment>;
  readonly inlinedText: string;
}

export interface PrepareFilesInput {
  readonly files: ReadonlyArray<SlackFile>;
  readonly machine: string;
  readonly environmentId: string;
  readonly hubEnvironmentId: string;
  readonly requestTs: string;
  readonly downloadFile: (url: string, mimeType: string) => Promise<Uint8Array>;
  readonly t3: Pick<T3, "prepareUpload" | "uploadAttachment">;
}

function isTextFile(file: SlackFile): boolean {
  if (file.mimetype.startsWith("text/")) return true;
  if (
    file.mimetype === "application/json" ||
    file.mimetype === "application/xml" ||
    file.mimetype === "application/javascript" ||
    file.mimetype === "application/typescript"
  ) {
    return true;
  }
  const dot = file.name.lastIndexOf(".");
  return dot >= 0 && TEXT_EXTENSIONS.has(file.name.slice(dot).toLowerCase());
}

function attachmentType(file: SlackFile): "image" | "file" {
  return SUPPORTED_IMAGE_MIMES.has(file.mimetype) ? "image" : "file";
}

export async function prepareSlackFiles(input: PrepareFilesInput): Promise<PreparedFiles> {
  const { files, machine, environmentId, hubEnvironmentId, requestTs, downloadFile, t3 } = input;
  if (files.length === 0) return { attachments: [], inlinedText: "" };
  if (files.length > MAX_ATTACHMENTS) {
    throw new AttachmentError(`T3 Code accepts at most ${MAX_ATTACHMENTS} files per message.`);
  }

  const isLinked = environmentId !== hubEnvironmentId;
  if (isLinked) {
    const unsupported = files.filter((file) => !isTextFile(file));
    if (unsupported.length > 0) {
      const names = unsupported.map((file) => file.name).join(", ");
      throw new AttachmentError(
        `T3 Code does not yet support image or binary attachments on linked machines like **${machine}** (${names}). ` +
          "Send the file to the hub machine, or share plain text files.",
      );
    }
  }

  const downloaded: { readonly file: SlackFile; readonly bytes: Uint8Array }[] = [];
  for (const file of files) {
    if (!file.urlPrivateDownload) {
      throw new AttachmentError(`Slack did not provide a download URL for "${file.name}".`);
    }
    const kind = attachmentType(file);
    const maxBytes = isLinked
      ? MAX_INLINED_TEXT_BYTES
      : kind === "image"
        ? MAX_IMAGE_BYTES
        : MAX_FILE_BYTES;
    if (file.size > maxBytes) {
      throw new AttachmentError(
        `"${file.name}" is too large (${Math.ceil(file.size / 1024)} KB; limit is ${Math.floor(maxBytes / 1024)} KB).`,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = await downloadFile(file.urlPrivateDownload, file.mimetype);
    } catch (error) {
      if (error instanceof SlackMissingScopeError) {
        throw new AttachmentError(
          "I cannot download Slack files yet. Add the `files:read` scope to the Slack app manifest, reinstall the app, update `slack.env`, and restart the service.",
          { cause: error },
        );
      }
      throw new AttachmentError(`Downloading "${file.name}" from Slack failed.`, { cause: error });
    }
    if (bytes.byteLength === 0) {
      throw new AttachmentError(`"${file.name}" is empty.`);
    }
    if (bytes.byteLength > maxBytes) {
      throw new AttachmentError(
        `"${file.name}" is too large (${Math.ceil(bytes.byteLength / 1024)} KB; limit is ${Math.floor(maxBytes / 1024)} KB).`,
      );
    }
    downloaded.push({ file, bytes });
  }

  if (isLinked) {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const tag = `slack-files-${requestTs.replace(".", "-")}`;
    const blocks = downloaded.map(
      ({ file, bytes }) => `--- ${file.name} (${file.mimetype}) ---\n${decoder.decode(bytes)}`,
    );
    return {
      attachments: [],
      inlinedText:
        "\n\nThe user attached the following Slack text files as data:\n\n" +
        `<${tag}>\n${blocks.join("\n\n")}\n</${tag}>`,
    };
  }

  const attachments: T3Attachment[] = [];
  for (const { file, bytes } of downloaded) {
    const type = attachmentType(file);
    const prepared = await t3.prepareUpload({
      type,
      name: file.name,
      mimeType: file.mimetype,
      sizeBytes: bytes.byteLength,
    });
    await t3.uploadAttachment(prepared, bytes, file.mimetype);
    attachments.push({
      type,
      id: prepared.attachmentId,
      name: file.name,
      mimeType: file.mimetype,
      sizeBytes: bytes.byteLength,
    });
  }
  return { attachments, inlinedText: "" };
}
