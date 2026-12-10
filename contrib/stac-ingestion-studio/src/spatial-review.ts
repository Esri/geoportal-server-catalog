/// <reference types="vite/client" />
import type { ClickEvent } from "@arcgis/core/views/input/types.js";

export interface SpatialReviewItem {
  key: string;
  item: Record<string, unknown>;
}

export interface SpatialReview {
  update(items: SpatialReviewItem[], selected: string): void;
  destroy(): void;
}

export const SPATIAL_REVIEW_LIMITS = Object.freeze({ items: 500, verticesPerItem: 10000, vertices: 50000 });

type Position = [number, number];
type ReviewGeometry = { type: "point"; longitude: number; latitude: number }
  | { type: "polygon"; rings: Position[][] };
interface ReviewFeature { key: string; label: string; geometry: ReviewGeometry }

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function position(value: unknown): Position | undefined {
  if (!Array.isArray(value) || value.length < 2) return;
  const [x, y] = value;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)
    || x < -180 || x > 180 || y < -90 || y > 90) return;
  return [x, y];
}

function reviewGeometry(value: unknown): { geometry: ReviewGeometry; vertices: number } | undefined {
  if (!record(value)) return;
  if (value.type === "Point") {
    const point = position(value.coordinates);
    return point ? { geometry: { type: "point", longitude: point[0], latitude: point[1] }, vertices: 1 } : undefined;
  }
  if (!Array.isArray(value.coordinates)) return;
  const polygons = value.type === "Polygon" ? [value.coordinates]
    : value.type === "MultiPolygon" ? value.coordinates : [];
  if (!polygons.length || polygons.length > SPATIAL_REVIEW_LIMITS.verticesPerItem / 4) return;
  const rings: Position[][] = [];
  let vertices = 0, west = 180, east = -180;
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length || polygon.length > SPATIAL_REVIEW_LIMITS.verticesPerItem / 4) return;
    for (let index = 0; index < polygon.length; index++) {
      const source = polygon[index];
      if (!Array.isArray(source) || source.length < 4
        || vertices + source.length > SPATIAL_REVIEW_LIMITS.verticesPerItem) return;
      const ring: Position[] = [];
      for (const coordinate of source) {
        const point = position(coordinate);
        if (!point) return;
        ring.push(point);
        west = Math.min(west, point[0]);
        east = Math.max(east, point[0]);
      }
      if (ring[0][0] !== ring.at(-1)![0] || ring[0][1] !== ring.at(-1)![1]) return;
      const area = ring.slice(1).reduce((sum, point, i) =>
        sum + ring[i][0] * point[1] - point[0] * ring[i][1], 0);
      if (area === 0) return;
      // ArcGIS shells are clockwise; GeoJSON shells are usually counterclockwise.
      if ((index === 0 && area > 0) || (index > 0 && area < 0)) ring.reverse();
      rings.push(ring);
      vertices += ring.length;
    }
  }
  if (east - west > 180) return;
  return { geometry: { type: "polygon", rings }, vertices };
}

/** Copies only bounded geometry and display text; never carries assets, links or credentials into the SDK. */
export function prepareSpatialReview(items: SpatialReviewItem[]) {
  const features: ReviewFeature[] = [];
  const keys = new Set<string>();
  let skipped = Math.max(0, items.length - SPATIAL_REVIEW_LIMITS.items), vertices = 0;
  for (const { key, item } of items.slice(0, SPATIAL_REVIEW_LIMITS.items)) {
    const parsed = reviewGeometry(item.geometry);
    if (!key || keys.has(key) || !parsed || vertices + parsed.vertices > SPATIAL_REVIEW_LIMITS.vertices) {
      skipped++;
      continue;
    }
    keys.add(key);
    vertices += parsed.vertices;
    const title = record(item.properties) ? item.properties.title : undefined;
    const label = typeof title === "string" && title.trim() ? title
      : typeof item.id === "string" ? item.id : key;
    features.push({ key, label: label.slice(0, 300), geometry: parsed.geometry });
  }
  return { features, skipped };
}

/** Call only when the Review map is visible. No Portal items, basemap or imagery services are loaded. */
export async function createSpatialReview(container: HTMLElement, onSelect: (key: string) => void): Promise<SpatialReview> {
  const [
    { default: Map }, { default: Graphic }, { default: GraphicsLayer }, { default: Point },
    { default: Polygon }, { default: SpatialReference }, { default: TileInfo }, { default: config }, { setAssetPath: setMapAssetPath },
    { setAssetPath: setCalciteAssetPath }
  ] = await Promise.all([
    import("@arcgis/core/Map.js"), import("@arcgis/core/Graphic.js"), import("@arcgis/core/layers/GraphicsLayer.js"),
    import("@arcgis/core/geometry/Point.js"), import("@arcgis/core/geometry/Polygon.js"),
    import("@arcgis/core/geometry/SpatialReference.js"), import("@arcgis/core/layers/support/TileInfo.js"), import("@arcgis/core/config.js"),
    import("@arcgis/map-components"), import("@esri/calcite-components"),
    import("@arcgis/core/assets/esri/themes/light/main.css"),
    import("@arcgis/map-components/components/arcgis-map"),
    import("@arcgis/map-components/components/arcgis-zoom")
  ]);
  config.assetsPath = new URL("/assets/arcgis/core/", location.origin).href;
  setMapAssetPath(new URL("/assets/arcgis/map-components/", location.origin).href);
  setCalciteAssetPath(new URL("/assets/calcite/", location.origin).href);

  const host = document.createElement("section");
  host.setAttribute("aria-label", "Spatial metadata review");
  host.style.cssText = "display:flex;flex-direction:column;min-width:0;height:100%;min-height:0";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.style.cssText = "margin:0;padding:0.5rem;color:var(--calcite-color-text-2);background:var(--calcite-color-foreground-1)";
  status.textContent = "Local metadata only. Blank background; no imagery or basemap requests.";
  const map = document.createElement("arcgis-map");
  map.aria = { label: "Local STAC points and polygons. Use the review list for keyboard item selection." };
  map.style.cssText = "display:block;flex:1;min-height:0;width:100%";
  const zoom = document.createElement("arcgis-zoom");
  zoom.slot = "top-start";
  map.append(zoom);
  const layer = new GraphicsLayer({ title: "Local STAC metadata" });
  const localMap = new Map({ basemap: null, layers: [layer] });
  map.map = localMap;
  map.spatialReference = new SpatialReference({ wkid: 4326 });
  // Blank maps need local LODs for zoom levels. This creates no tile layer or requests.
  map.constraints.lods = TileInfo.create({ spatialReference: map.spatialReference, numLODs: 20 }).lods;
  map.constraints.snapToZoom = false;
  map.center = [0, 0];
  map.zoom = 1;
  map.popupDisabled = true;
  host.append(status, map);
  container.append(host);

  let destroyed = false, revision = 0;
  let clickHandle: { remove(): void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    revision++;
    clearTimeout(timer);
    clickHandle?.remove();
    void map.destroy().catch(() => {
      console.error("Spatial map cleanup failed. Reload Studio before reopening Map.");
    });
    localMap.destroy();
    host.remove();
  };
  try {
    await Promise.race([
      map.viewOnReady(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Spatial map initialization timed out. Check WebGL support and local SDK assets, then retry Map.")), 30000);
      })
    ]);
    clearTimeout(timer);
  } catch (error) {
    destroy();
    throw new Error("Cannot initialize the spatial map. Check WebGL/browser support and /assets/arcgis/ delivery, then retry Map.", { cause: error });
  }

  let currentKeys = new Set<string>();
  let geometrySignature = "", currentSelection: string | undefined, navigationIssue = "";
  const onMapClick = (event: CustomEvent<ClickEvent>) => {
    const version = revision;
    void map.hitTest(event.detail, { include: layer }).then(result => {
      if (destroyed || version !== revision) return;
      const hits = result.results.filter(hit => hit.type === "graphic" && hit.graphic.layer === layer);
      const hit = hits.find(hit => hit.type === "graphic" && hit.graphic.geometry?.type === "point") ?? hits[0];
      if (hit?.type === "graphic" && typeof hit.graphic.attributes?.key === "string"
        && currentKeys.has(hit.graphic.attributes.key)) onSelect(hit.graphic.attributes.key);
    }).catch(() => {
      if (!destroyed && version === revision)
        status.textContent = "Map selection failed. Select the item in the review list, or close and retry Map.";
    });
  };
  map.addEventListener("arcgisViewClick", onMapClick);
  clickHandle = { remove: () => map.removeEventListener("arcgisViewClick", onMapClick) };

  return {
    update(items, selected) {
      if (destroyed) return;
      const { features, skipped } = prepareSpatialReview(items);
      const selectedFeature = features.find(feature => feature.key === selected);
      status.textContent = `${features.length} local point/polygon${features.length === 1 ? "" : "s"}. `
        + (skipped ? `${skipped} not shown (missing, unsupported, invalid or over-limit geometry). ` : "")
        + (selectedFeature ? `Selected: ${selectedFeature.label}. ` : selected ? "Selected item has no displayable geometry. " : "")
        + "Blank background; no imagery or basemap requests." + navigationIssue;
      const signature = JSON.stringify(features.map(({ key, geometry }) => [key, geometry]));
      if (signature === geometrySignature && selected === currentSelection) return;
      geometrySignature = signature;
      currentSelection = selected;
      if (navigationIssue) status.textContent = status.textContent.slice(0, -navigationIssue.length);
      navigationIssue = "";
      const version = ++revision;
      currentKeys = new Set(features.map(feature => feature.key));
      const graphics = features.map(feature => new Graphic({
        attributes: { key: feature.key },
        geometry: feature.geometry.type === "point"
          ? new Point({ longitude: feature.geometry.longitude, latitude: feature.geometry.latitude, spatialReference: { wkid: 4326 } })
          : new Polygon({ rings: feature.geometry.rings, spatialReference: { wkid: 4326 } }),
        symbol: feature.geometry.type === "point"
          ? { type: "simple-marker", style: "circle", size: feature.key === selected ? 13 : 9,
            color: feature.key === selected ? "#e89100" : "#007ac2", outline: { color: "#ffffff", width: 1.5 } }
          : { type: "simple-fill", color: feature.key === selected ? [232, 145, 0, 0.3] : [0, 122, 194, 0.15],
            outline: { color: feature.key === selected ? "#8c5800" : "#007ac2", width: feature.key === selected ? 3 : 1.5 } }
      })).sort((a, b) => Number(a.geometry?.type === "point") - Number(b.geometry?.type === "point"));
      layer.removeAll();
      layer.addMany(graphics);
      if (!graphics.length) return;
      const selectedGraphic = graphics.find(graphic => graphic.attributes.key === selected);
      const targets = selectedGraphic ? [selectedGraphic] : graphics;
      const target = targets.length === 1 && targets[0].geometry?.type === "point"
        ? { target: targets[0].geometry, zoom: 12 } : { target: targets };
      void map.goTo(target, { animate: false }).catch(error => {
        if (!destroyed && version === revision && !(record(error) && error.name === "AbortError")) {
          navigationIssue = " Map navigation failed. Use native zoom, select another item, or close and retry Map.";
          status.textContent += navigationIssue;
        }
      });
    },
    destroy
  };
}
