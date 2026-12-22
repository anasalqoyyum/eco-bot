export type Target =
  | { readonly type: "request"; readonly machine?: string; readonly project?: string; readonly prompt: string }
  | { readonly type: "stop" }
  | { readonly type: "machines" }
  | { readonly type: "unknown-machine"; readonly alias: string }
  | { readonly type: "empty" };

/**
 * Reads `stop`, `machines` or `[<alias>[/<project>]:] <prompt>`, with no machine when the text names none. No
 * language model, so a prompt cannot change the machine.
 */
export function parseTarget(
  text: string,
  machines: Readonly<Record<string, string>>,
): Target {
  const trimmed = text.trim();
  const command = trimmed.toLowerCase();
  if (command === "stop" || command === "machines") return { type: command };
  const match = /^([^\s:/]+)(\/[^:\n]*)?:(.*)$/s.exec(trimmed);
  if (match !== null) {
    const [, rawAlias = "", slashProject, rest = ""] = match;
    // Phone keyboards capitalize the first word.
    const machine = rawAlias.toLowerCase();
    if (Object.hasOwn(machines, machine)) {
      const prompt = rest.trim();
      if (prompt === "") return { type: "empty" };
      if (slashProject === undefined) return { type: "request", machine, prompt };
      return { type: "request", machine, project: slashProject.slice(1).trim(), prompt };
    }
    if (slashProject !== undefined) return { type: "unknown-machine", alias: rawAlias };
  }
  if (trimmed === "") return { type: "empty" };
  return { type: "request", prompt: trimmed };
}
