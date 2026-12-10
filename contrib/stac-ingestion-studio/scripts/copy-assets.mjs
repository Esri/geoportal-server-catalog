import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
const root = join(process.env.STUDIO_DIST || ".build", "assets", "calcite");
await mkdir(root, { recursive: true });
await cp("node_modules/@esri/calcite-components/dist/cdn/assets", join(root, "assets"), { recursive: true });
const arcgis = join(process.env.STUDIO_DIST || ".build", "assets", "arcgis");
await mkdir(arcgis, { recursive: true });
await cp("node_modules/@arcgis/core/assets", join(arcgis, "core"), { recursive: true });
await cp("node_modules/@arcgis/map-components/dist/cdn/assets", join(arcgis, "map-components", "assets"), { recursive: true });
const swaggerUi = join(process.env.STUDIO_DIST || ".build", "assets", "swagger-ui");
await mkdir(swaggerUi, { recursive: true });
for (const file of ["swagger-ui.css", "swagger-ui-bundle.js", "swagger-ui-standalone-preset.js"])
  await cp(join("node_modules/swagger-ui-dist", file), join(swaggerUi, file));
