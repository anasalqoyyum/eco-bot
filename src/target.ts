export type Target =
  | { readonly type: "request"; readonly machine: string; readonly project?: string; readonly prompt: string }
  | { readonly type: "unknown-machine"; readonly alias: string }
  | { readonly type: "empty" };

/** Reads `[<alias>[/<project>]:] <prompt>`. No language model, so a prompt cannot change the machine. */
export function parseTarget(
  text: string,
  machines: Readonly<Record<string, string>>,
  defaultMachine: string,
): Target {
  const trimmed = text.trim();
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
  return { type: "request", machine: defaultMachine, prompt: trimmed };
}
