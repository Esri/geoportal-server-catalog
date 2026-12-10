import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = await mkdtemp(join(tmpdir(), "studio-browser-installation-"));
const child = spawn(process.execPath, ["server.mjs"], {
  stdio: "inherit",
  env: { ...process.env, STUDIO_IDENTITY_CONFIG: join(directory, "identity.json") }
});
let stopping = false, finished = false;
async function finish(code) {
  if (finished) return;
  finished = true;
  await rm(directory, { recursive: true, force: true });
  process.exitCode = code;
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  stopping = true;
  child.kill(signal);
});
child.once("error", error => { console.error(error.message); void finish(1); });
child.once("exit", code => { void finish(code ?? (stopping ? 0 : 1)); });
