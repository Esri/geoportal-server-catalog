export function assetGroupIds(value: unknown = []): string[] {
  if (!Array.isArray(value) || value.length > 20
    || value.some(id => typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id))
    || new Set(value).size !== value.length)
    throw new Error("Choose up to 20 distinct ArcGIS Portal groups.");
  return [...value];
}
