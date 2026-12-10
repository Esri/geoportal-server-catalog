import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { extname, sep } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const limits = ["--network", "none", "--read-only", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges", "--pids-limit", "128", "--memory", "2g",
  "--cpus", "2", "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m", "--user", "1000:1000"];

export function createSourceWorker(image, run = execute) {
  async function command(args, timeout = 120000) {
    return run("docker", args, { timeout, maxBuffer: 8 * 1024 ** 2, windowsHide: true });
  }
  async function inContainer(args, work, budget = 120000) {
    const name = "stac-extract-" + randomUUID();
    const deadline = Date.now() + budget;
    async function bounded(args, timeout = 120000) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Extraction worker exceeded its time budget.");
      return command(args, Math.min(timeout, remaining));
    }
    let created = false;
    try {
      // No bind mounts: Docker may run on a different host from the Studio process.
      await bounded(["create", "--pull", "never", "--name", name, ...limits, ...args], 20000);
      created = true;
      return await work(name, bounded);
    } finally {
      try { await command(["rm", "--force", "--volumes", name], 20000); }
      catch (error) {
        if (created || !/No such container/i.test(error.stderr || ""))
          throw new Error("Extraction container cleanup could not be confirmed. Ask the deployment administrator to inspect Docker.");
      }
    }
  }
  return {
    async check() {
      return inContainer([image, "python", "-c",
        "import rasterio, PIL, json; from pathlib import Path; assert Path('/app/extract.py').is_file(); assert Path('/app/products.py').is_file(); assert Path('/app/products_vector.py').is_file(); print(json.dumps({'ready': True}))"], async (name, run) => {
        const { stdout } = await run(["start", "--attach", name], 20000);
        const state = await run(["inspect", "--format", "{{.State.ExitCode}}", name], 10000);
        if (state.stdout.trim() !== "0") throw new Error("Worker readiness probe failed.");
        if (JSON.parse(stdout).ready !== true) throw new Error("Worker readiness response is invalid.");
      }, 60000);
    },
    async extract(file, product = false, filename, filenameTimezone) {
      const input = product ? "/input" : `/input/source${extname(file)}`;
      const originalName = filename === undefined ? null : filename.split(/[\\/]/).at(-1);
      if (originalName !== null && (!originalName || originalName.length > 255))
        throw new Error("Extraction source filename is invalid.");
      if (filenameTimezone !== undefined && filenameTimezone !== "UTC")
        throw new Error("Filename timezone must be UTC when configured.");
      return inContainer(["--volume", "/input", image, "python",
        product ? "/app/products.py" : "/app/extract.py", input,
        ...(originalName === null ? [] : [originalName]),
        ...(filenameTimezone === undefined ? [] : [filenameTimezone])], async (name, run) => {
        await run(["cp", product ? file + sep + "." : file, `${name}:${input}`]);
        const { stdout } = await run(["start", "--attach", name]);
        const state = await run(["inspect", "--format", "{{.State.ExitCode}}", name], 10000);
        if (state.stdout.trim() !== "0") throw Object.assign(new Error("Extractor failed."), { stdout });
        return JSON.parse(stdout);
      });
    }
  };
}
