import { randomUUID } from "node:crypto";
import { fileDocument } from "./document-store.mjs";

// Proposals are inert text. Only the operator's separate trust confirmation can add a destination.
// The queue lives in a document: a private file path (legacy) or an encrypted vault document.
export function destinationRequests(source) {
  const document = typeof source === "string" ? fileDocument(source) : source;
  let queue = Promise.resolve();
  function run(action) {
    const result = queue.then(async () => {
      const entries = (await document.read()) ?? [];
      if (!Array.isArray(entries) || entries.length > 100) throw new Error("Cannot read pending Geoportal requests.");
      const updated = action(entries);
      if (updated) await document.write(updated);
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
