import { parseCatchupPeriod } from "./catchup.ts";

const DEFAULT_FILE_PROMPT = "Please inspect the attached file.";

export type Target =
  | {
      readonly type: "request";
      readonly machine?: string;
      readonly project?: string;
      readonly model?: string;
      readonly prompt: string;
    }
  | { readonly type: "stop" }
  | { readonly type: "machines" }
  | { readonly type: "catchup"; readonly periodMs?: number; readonly periodLabel?: string }
  | { readonly type: "invalid-catchup"; readonly raw: string }
  | { readonly type: "unknown-machine"; readonly alias: string }
  | { readonly type: "empty" };

/**
 * Reads `stop`, `machines`, `catchup [<period>]`, `@<model>: <prompt>`, or
 * `[<alias>[/<project>][@<model>]:] <prompt>`. No language model, so a prompt cannot change the
 * machine or model.
 */
export function parseTarget(
  text: string,
  machines: Readonly<Record<string, string>>,
  hasFiles = false,
): Target {
  const trimmed = text.trim();
  const command = trimmed.toLowerCase();
  if (!hasFiles) {
    if (command === "stop" || command === "machines") return { type: command };
    if (command === "catchup") return { type: "catchup" };
    if (/^catchup\s+/i.test(trimmed)) {
      const rest = trimmed.slice("catchup".length).trim();
      const parsed = parseCatchupPeriod(rest);
      if (parsed !== undefined) return { type: "catchup", ...parsed };
      return { type: "invalid-catchup", raw: rest };
    }
  }

  // Leading `@<model>: <prompt>` targets the default machine with an explicit model.
  const modelOnly = /^@([^\s:@]+):(.*)$/s.exec(trimmed);
  if (modelOnly !== null) {
    const [, rawModel = "", rest = ""] = modelOnly;
    const prompt = rest.trim() || (hasFiles ? DEFAULT_FILE_PROMPT : "");
    if (prompt === "") return { type: "empty" };
    return { type: "request", model: rawModel.trim(), prompt };
  }

  const match = /^([^\s:/@]+)(\/[^:@\n]*)?(?:@([^\s:@\n]+))?:(.*)$/s.exec(trimmed);
  if (match !== null) {
    const [, rawAlias = "", slashProject, rawModel, rest = ""] = match;
    // Phone keyboards capitalize the first word.
    const machine = rawAlias.toLowerCase();
    if (Object.hasOwn(machines, machine)) {
      const prompt = rest.trim() || (hasFiles ? DEFAULT_FILE_PROMPT : "");
      if (prompt === "") return { type: "empty" };
      const project = slashProject === undefined ? undefined : slashProject.slice(1).trim();
      const model = rawModel === undefined ? undefined : rawModel.trim();
      return {
        type: "request",
        machine,
        ...(project === undefined ? {} : { project }),
        ...(model === undefined ? {} : { model }),
        prompt,
      };
    }
    if (slashProject !== undefined) return { type: "unknown-machine", alias: rawAlias };
  }
  if (trimmed === "") {
    return hasFiles ? { type: "request", prompt: DEFAULT_FILE_PROMPT } : { type: "empty" };
  }
  return { type: "request", prompt: trimmed };
}
