import { exportBatch, validateUrl, isObject, type Draft } from "./domain.ts";

export function proAccessHandoff(drafts: Draft[], collection: string, stacApi?: string) {
  if (stacApi && (validateUrl(stacApi) || new URL(stacApi).search))
    throw new Error("Use a stable HTTPS STAC API URL without credentials or query parameters.");
  const batch = exportBatch(drafts, collection);
  const assets = batch.features.flatMap(item => {
    if (!isObject(item.assets)) throw new Error("Collection item assets are missing.");
    return Object.entries(item.assets).map(([key, asset]) => {
      if (!isObject(asset) || typeof asset.href !== "string" || validateUrl(asset.href))
        throw new Error("Every handoff asset requires a stable HTTPS URL without credentials.");
      return {
        itemId: item.id, assetKey: key, href: asset.href,
        ...(typeof asset.type === "string" ? { type: asset.type } : {}),
        ...(Array.isArray(asset.roles) && asset.roles.every(role => typeof role === "string")
          ? { roles: [...asset.roles] } : {})
      };
    });
  });
  return {
    version: 1, collectionId: collection, assetReferenceScope: "canonical-source-assets",
    ...(stacApi ? { stacApi } : {}),
    assetOrigins: [...new Set(assets.map(asset => new URL(asset.href).origin))].sort(),
    assets,
    accessVerified: false,
    instructions: [
      stacApi ? "Add the STAC API URL in ArcGIS Pro and select this collection."
        : "This export is a static catalog, not a hosted STAC API. Publish separately to obtain an API URL.",
      "Authenticate to the catalog separately if required; compatibility depends on Geoportal and ArcGIS Pro versions.",
      "For private cloud assets, associate your own ArcGIS Cloud Storage (.acs) connection with the STAC connection.",
      "Configure storage authorization for each relevant account/container or bucket. Portal sign-in does not grant storage access.",
      "Keep credentials and .acs files outside catalog metadata and exports. Server registration does not transfer credentials to Pro.",
      "This manifest lists canonical source assets; generated thumbnails packaged in the ZIP may use local relative links instead.",
      "HTTPS origins alone do not identify storage accounts, containers or authorization methods; verify those with the storage administrator.",
      "For NAS assets, cloud .acs connections are not applicable; a supported reachable asset endpoint or separate file-share access is required.",
      "Browser viewing/downloads need their own authorized asset path. This handoff neither grants access nor provisions a gateway."
    ]
  };
}
