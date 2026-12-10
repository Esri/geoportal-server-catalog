import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

// Proposals are inert text. Only the operator's separate trust confirmation can add a destination.
export function destinationRequests(file) {
  let queue = Promise.resolve();
  function run(action) {
    const result = queue.then(async () => {
      let entries;
      try { entries = JSON.parse(await readFile(file, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; entries = []; }
      if (!Array.isArray(entries) || entries.length > 100) throw new Error("Cannot read pending Geoportal requests.");
      const updated = action(entries);
      if (updated) {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(updated), { mode: 0o600, flag: "wx" });
          await rename(tmp, file);
        } finally { await rm(tmp, { force: true }); }
      }
      return updated || entries;
    });
    queue = result.catch(() => {});
    return result;
  }
  return {
    list: () => run(() => null),
    async propose(account, username, label, target) {
      await run(entries => {
        const others = entries.filter(entry => entry.account !== account);
        if (others.length >= 100) throw Object.assign(new Error("The operator's request queue is full."), { status: 409 });
        return [...others, { id: randomUUID(), account, username, label, target }];
      });
    },
    dismiss: id => run(entries => entries.filter(entry => entry.id !== id))
  };
}
