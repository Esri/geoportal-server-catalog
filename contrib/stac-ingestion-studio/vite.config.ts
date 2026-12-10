import { defineConfig } from "vite";
import { resolve, sep } from "node:path";

const outDir = process.env.STUDIO_DIST || ".build";
const live = resolve("dist");
if (resolve(outDir) === live || resolve(outDir).startsWith(live + sep))
  throw new Error("Build outside live dist. Use .build or .validation-dist, then explicitly activate the verified release.");

export default defineConfig({
  build: {
    outDir,
    // Preserve Calcite's native light-dark() tokens instead of lowering them to unset proxy variables.
    cssTarget: ["chrome123", "firefox120", "safari17.5"]
  }
});
