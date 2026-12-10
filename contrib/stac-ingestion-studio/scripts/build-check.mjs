import { spawn } from "node:child_process";

if (!process.env.npm_execpath) throw new Error("Run this check through npm run build:check.");
const child = spawn(process.execPath, [process.env.npm_execpath, "run", "build"], {
  stdio: "inherit", env: { ...process.env, STUDIO_DIST: ".validation-dist" }
});
child.once("error", error => { console.error(error.message); process.exitCode = 1; });
child.once("exit", code => { process.exitCode = code ?? 1; });
