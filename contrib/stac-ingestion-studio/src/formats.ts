export function dataCategory(path: string): "imagery" | "photo" | "video" | "lidar" | null {
  if (/\.(tiff?|jp2|img)$/i.test(path)) return "imagery";
  if (/\.(jpe?g|png)$/i.test(path)) return "photo";
  if (/\.(mp4|mov|m4v|avi)$/i.test(path)) return "video";
  if (/\.(las|laz|e57)$/i.test(path)) return "lidar";
  return null;
}
export function isGeneratedThumbnail(path: string): boolean {
  return /(?:^|\/)thumbnails\/[^/]+_thumbnail\.png$/i.test(path.replace(/\\/g, "/"));
}
const previewSuffix = /^(?:[a-z0-9]+[._-])*(?:thumbnail|thumb|preview|quicklook|browse|overview)\.(?:png|jpe?g|webp)$/i;
// Preview images named after a sibling image (e.g. scene.tif + scene.l2a-thumbnail.jpg) describe that image rather than new items.
export function previewOwners(paths: string[]): Map<string, string> {
  const owners = new Map<string, string>();
  const folder = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const images = paths.filter(path => dataCategory(path));
  for (const path of paths) {
    if (!/\.(png|jpe?g|webp)$/i.test(path)) continue;
    let owner = "";
    for (const image of images) {
      if (image === path) continue;
      const stem = name(image).replace(/\.[^.]+$/, ""), rest = name(path).slice(stem.length);
      const siblingPreview = folder(image) === folder(path) && name(path).startsWith(stem)
        && /^[._-]/.test(rest) && previewSuffix.test(rest.slice(1));
      const thumbnailFolder = folder(path) === `${folder(image)}thumbnails/`
        && name(path) === `${stem}_thumbnail${path.slice(path.lastIndexOf(".")).toLowerCase()}`
        && /\.(png|jpe?g|webp)$/i.test(path);
      if ((siblingPreview || thumbnailFolder) && stem.length > owner.length) owner = image;
    }
    if (owner) owners.set(path, owner);
  }
  return owners;
}
export const dataAccept = ".tif,.tiff,.jp2,.img,.jpg,.jpeg,.png,.mp4,.mov,.m4v,.avi,.las,.laz,.e57";
