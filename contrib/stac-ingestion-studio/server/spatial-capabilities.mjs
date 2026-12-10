const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const projected = value => isObject(value) && ["proj:epsg", "proj:code", "proj:wkt2", "proj:projjson"]
  .some(key => value[key] !== undefined && value[key] !== null);
const arealGeometry = geometry => ["Polygon", "MultiPolygon"].includes(geometry?.type);
const cameraMetadata = properties => isObject(properties)
  && Object.keys(properties).some(key => key.startsWith("oi:") || /^studio:camera(?:_|$)/.test(key));

function layerAssetRejection(asset, properties) {
  const reasons = [];
  if (!isObject(asset) || typeof asset.href !== "string" || typeof asset.type !== "string")
    return ["asset-href-and-media-type-required"];

  const type = asset.type.toLowerCase().replace(/\s+/g, "");
  if (!type.startsWith("image/tiff;") || !type.includes("application=geotiff") || !type.includes("profile=cloud-optimized"))
    reasons.push("cloud-optimized-geotiff-required");
  if (!(projected(properties) || projected(asset))) reasons.push("projected-crs-required");
  try {
    const url = new URL(asset.href);
    if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash || !/\.tiff?$/i.test(url.pathname))
      reasons.push("stable-tif-url-required");
  } catch {
    reasons.push("stable-tif-url-required");
  }
  return reasons;
}

/**
 * Describes conservative spatial and Geoportal imagery-display capabilities for a STAC Item.
 * Geometry meaning needs provenance; display eligibility retains the legacy STAC-only gate.
 */
export function spatialCapabilities(item, context = {}) {
  const properties = isObject(item?.properties) ? item.properties : {};
  const geometryType = item?.geometry?.type;
  const camera = cameraMetadata(properties) || context.geometrySource === "extracted"
    && ["photo", "video"].includes(context.category);
  const extent = context.geometrySource === "manual" || context.geometrySource === "extracted"
    && ["imagery", "lidar"].includes(context.category);
  const geometryMeaning = geometryType === "Point" && camera
    ? "camera-location"
    : arealGeometry(item?.geometry) && extent ? "coverage/extent" : "unknown";

  const reasons = new Set();
  const isAreal = arealGeometry(item?.geometry);
  if (!isAreal) {
    reasons.add(geometryMeaning === "camera-location"
      ? "camera-location-is-not-an-imagery-layer"
      : geometryType === "Point" ? "point-geometry-is-not-an-imagery-layer" : "coverage-or-extent-geometry-required");
  }

  const assets = isObject(item?.assets) ? Object.values(item.assets) : [];
  if (!assets.length) reasons.add("assets-required");
  const roleAssets = assets.filter(asset => isObject(asset)
    && Array.isArray(asset.roles) && asset.roles.some(role => role === "data" || role === "visual"));
  if (assets.length && !roleAssets.length) reasons.add("data-or-visual-asset-role-required");

  const eligibleAssets = [];
  for (const asset of roleAssets) {
    const assetReasons = layerAssetRejection(asset, properties);
    if (!assetReasons.length) eligibleAssets.push(asset);
    else assetReasons.forEach(reason => reasons.add(reason));
  }

  const eligible = isAreal && eligibleAssets.length > 0;
  const preferred = eligibleAssets.find(asset => asset.roles.includes("visual")) ?? eligibleAssets[0];
  return {
    geometryMeaning,
    imageryDisplay: {
      eligible,
      reasons: eligible ? [] : [...reasons],
      links: eligible && preferred ? [preferred.href] : []
    }
  };
}
