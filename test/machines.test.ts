import assert from "node:assert/strict";
import { test } from "node:test";
import { listMachines } from "../src/machines.ts";
import { HUB, WSL } from "./fixtures.ts";

const id = (digit: number) => `00000000-0000-4000-8000-00000000000${digit}`;

test("lists every machine, whatever state the others are in", async () => {
  const links = (
    [
      [WSL, "reachable"],
      [id(3), "unreachable"],
      [id(4), "expired"],
      [id(5), "reachable"],
    ] as const
  ).map(([environmentId, status]) => ({ environmentId, status, label: "", expiresAt: "" }));
  const asked: (string | undefined)[] = [];
  const text = await listMachines(
    {
      links: async () => ({ environmentId: HUB, links }),
      async projects(environmentId) {
        asked.push(environmentId);
        if (environmentId === id(5)) throw new Error("timed out");
        return environmentId === HUB ? [{ id: "1", title: "web" }, { id: "2", title: "api" }] : [];
      },
    },
    {
      defaultMachine: "en",
      machines: { en: HUB, wsl: WSL, real: id(3), old: id(4), slow: id(5), new: id(6) },
    },
  );
  assert.deepEqual(asked, [HUB, WSL, id(5)]);
  assert.equal(
    text,
    [
      "**en** (default): online\n- api\n- web",
      "**wsl**: online\n- no projects",
      "**real**: offline",
      "**old**: link expired",
      "**slow**: online, but it did not list its projects",
      "**new**: not linked",
    ].join("\n\n"),
  );
});
