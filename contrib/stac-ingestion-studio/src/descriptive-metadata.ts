import { isObject, validateUrl, type Draft, type JsonObject } from "./domain.ts";

const fields = ["description", "license", "keywords", "platform", "instruments", "providers"] as const;
export function descriptiveMetadata(value: unknown): JsonObject {
  if (!isObject(value) || Object.keys(value).some(key => !fields.includes(key as typeof fields[number])))
    throw new Error("Unsupported descriptive metadata fields.");
  for (const [key, entry] of Object.entries(value)) {
    if (["description", "license", "platform"].includes(key)) {
      if (typeof entry !== "string" || entry.length > 8000) throw new Error(`Invalid ${key} metadata.`);
    } else if (key === "providers") {
      if (!Array.isArray(entry) || entry.length > 50 || entry.some(provider => !isObject(provider)
        || typeof provider.name !== "string" || !provider.name.trim() || provider.name.length > 500
        || Object.keys(provider).some(field => !["name", "roles", "url", "description"].includes(field))
        || provider.roles !== undefined && (!Array.isArray(provider.roles)
          || provider.roles.some(role => !["producer", "processor", "licensor", "host"].includes(String(role))))
        || provider.description !== undefined && (typeof provider.description !== "string" || provider.description.length > 8000)
        || provider.url !== undefined && (typeof provider.url !== "string" || !!validateUrl(provider.url))))
        throw new Error("Invalid provider metadata.");
    } else if (!Array.isArray(entry) || entry.length > 100 || entry.some(text => typeof text !== "string" || text.length > 500))
      throw new Error(`Invalid ${key} metadata.`);
  }
  return structuredClone(value);
}

export function reviewedProperties(draft: Draft): JsonObject {
  return {
    ...(isObject(draft.original?.properties) ? draft.original.properties : draft.metadata?.properties || {}),
    ...draft.descriptive
  };
}

export function metadataGaps(properties: JsonObject): string[] {
  const suppliedText = (value: unknown) => typeof value === "string" && !!value.trim();
  const suppliedList = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(suppliedText);
  return [
    ...(!suppliedText(properties.description) ? ["Description"] : []),
    ...(!suppliedText(properties.license) ? ["License / usage rights"] : []),
    ...(!Array.isArray(properties.providers) || !properties.providers.length
      || !properties.providers.every(provider => isObject(provider) && suppliedText(provider.name)) ? ["Providers"] : []),
    ...(!suppliedList(properties.keywords) ? ["Keywords"] : []),
    ...(!suppliedText(properties.platform) ? ["Platform"] : []),
    ...(!suppliedList(properties.instruments) ? ["Instruments"] : [])
  ];
}
