import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { activateRelease } from "./activate-release.mjs";

export async function prepareContainerAssets(imageDirectory, assetDirectory) {
  const live = join(assetDirectory, "live");
  const result = await activateRelease(imageDirectory, live, join(assetDirectory, "history"));
  return { ...result, live };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await prepareContainerAssets("/app/dist", "/assets");
  process.env.STUDIO_DIST = result.live;
  console.log(`Activated public release ${result.id}; retained ${result.retainedFileCount} previous files.`);
  await import("../server.mjs");
}
