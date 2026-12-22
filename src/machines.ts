import type { Config } from "./config.ts";
import type { T3 } from "./t3.ts";

/** Lists each machine with its status and projects. A machine that fails does not affect the others. */
export async function listMachines(
  t3: Pick<T3, "links" | "projects">,
  { machines, defaultMachine }: Pick<Config, "machines" | "defaultMachine">,
): Promise<string> {
  const { environmentId: hub, links } = await t3.links();
  const entries = await Promise.all(
    Object.entries(machines).map(async ([alias, environmentId]) => {
      const name = `**${alias}**${alias === defaultMachine ? " (default)" : ""}`;
      const link = links.find((candidate) => candidate.environmentId === environmentId);
      if (environmentId !== hub) {
        if (link === undefined) return `${name}: not linked`;
        if (link.status === "expired") return `${name}: link expired`;
        if (link.status !== "reachable") return `${name}: offline`;
      }
      try {
        const projects = await t3.projects(environmentId);
        const titles = projects.map((project) => `- ${project.title}`).toSorted();
        return [`${name}: online`, ...(titles.length > 0 ? titles : ["- no projects"])].join("\n");
      } catch {
        return `${name}: online, but it did not list its projects`;
      }
    }),
  );
  return entries.join("\n\n");
}
