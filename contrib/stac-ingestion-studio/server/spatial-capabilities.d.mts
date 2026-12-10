export type GeometryMeaning = "camera-location" | "coverage/extent" | "unknown";
export type ImageryDisplayReason =
  | "camera-location-is-not-an-imagery-layer"
  | "point-geometry-is-not-an-imagery-layer"
  | "coverage-or-extent-geometry-required"
  | "assets-required"
  | "data-or-visual-asset-role-required"
  | "asset-href-and-media-type-required"
  | "cloud-optimized-geotiff-required"
  | "projected-crs-required"
  | "stable-tif-url-required";
export interface SpatialCapabilities {
  geometryMeaning: GeometryMeaning;
  imageryDisplay: {
    eligible: boolean;
    reasons: ImageryDisplayReason[];
    links: string[];
  };
}
export interface SpatialContext {
  geometrySource?: "imported" | "extracted" | "manual";
  category?: "imagery" | "photo" | "video" | "lidar";
}
export function spatialCapabilities(item: unknown, context?: SpatialContext): SpatialCapabilities;
