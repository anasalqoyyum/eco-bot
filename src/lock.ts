import { DatabaseSync } from "node:sqlite";

export interface Lock {
  release(): void;
}

/** Throws when another process holds the lock. The system releases it when this process ends. */
export function acquireLock(path: string): Lock {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    throw new Error("Another copy of eco-bot is running. Stop it first.", { cause: error });
  }
  return { release: () => db.close() };
}
