import { isObject, validDatetime, type JsonObject } from "./domain.ts";

const codeList = "https://standards.iso.org/iso/19139/resources/gmxCodelists.xml";
export function xmlText(value: unknown): string {
  const text = String(value);
  if (/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text))
    throw new Error("Metadata contains characters that cannot be represented in XML 1.0.");
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
const character = (name: string, value: unknown) => `<gmd:${name}><gco:CharacterString>${xmlText(value)}</gco:CharacterString></gmd:${name}>`;
const code = (name: string, type: string, value: string) =>
  `<gmd:${name}><gmd:${type} codeList="${codeList}#${type}" codeListValue="${value}">${value}</gmd:${type}></gmd:${name}>`;
const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && !!entry.trim()) : [];
/** Known STAC/COG media types mapped to the ISO MD_Format name Geoportal displays; unmapped types pass through verbatim. */
const formatNames: Record<string, string> = {
  "image/tiff; application=geotiff; profile=cloud-optimized": "Cloud Optimized GeoTIFF",
  "image/tiff; application=geotiff": "GeoTIFF", "image/vnd.stac.geotiff; cloud-optimized=true": "Cloud Optimized GeoTIFF",
  "image/png": "PNG", "image/jpeg": "JPEG", "image/jp2": "JPEG 2000", "image/webp": "WebP",
  "application/x-hdf5": "HDF5", "application/x-hdf": "HDF", "application/x-netcdf": "NetCDF",
  "application/geo+json": "GeoJSON", "application/json": "JSON", "application/xml": "XML",
  "application/vnd.laszip+copc": "Cloud Optimized Point Cloud", "application/vnd.las": "LAS"
};
const sourceDate = (value: unknown): string | null => typeof value === "string" && validDatetime(value) ? value : null;
function responsibleParty(provider: JsonObject): string {
  const roles = texts(provider.roles);
  const role = roles.includes("producer") ? "originator" : roles.includes("processor") ? "processor"
    : roles.includes("host") ? "distributor" : roles.includes("licensor") ? "resourceProvider" : null;
  const online = typeof provider.url === "string" ? `<gmd:contactInfo><gmd:CI_Contact><gmd:onlineResource><gmd:CI_OnlineResource><gmd:linkage><gmd:URL>${xmlText(provider.url)}</gmd:URL></gmd:linkage></gmd:CI_OnlineResource></gmd:onlineResource></gmd:CI_Contact></gmd:contactInfo>` : "";
  return `<gmd:pointOfContact><gmd:CI_ResponsibleParty>${character("organisationName", provider.name)}${online}${role ? code("role", "CI_RoleCode", role) : '<gmd:role gco:nilReason="missing"/>'}</gmd:CI_ResponsibleParty></gmd:pointOfContact>`;
}

/** ISO 19139 companion derived only from reviewed STAC, not a second extraction. */
export function isoMetadata(item: JsonObject): string {
  if (item.type !== "Feature" || typeof item.id !== "string" || !isObject(item.properties)
    || !isObject(item.assets) || !Array.isArray(item.bbox) || item.bbox.length !== 4
    || !item.bbox.every(value => typeof value === "number" && Number.isFinite(value)))
    throw new Error("ISO metadata requires a reviewed STAC item with geographic bounds.");
  const props = item.properties;
  const providers = Array.isArray(props.providers) ? props.providers.filter(provider => isObject(provider)
    && typeof provider.name === "string" && !!provider.name.trim()) : [];
  const providerContacts = providers.map(provider => responsibleParty(provider as JsonObject)).join("");
  const publisher = typeof props["studio:publisher"] === "string" && props["studio:publisher"].trim() ? props["studio:publisher"] : null;
  const contact = publisher
    ? `<gmd:contact><gmd:CI_ResponsibleParty>${character("individualName", publisher)}${code("role", "CI_RoleCode", "publisher")}</gmd:CI_ResponsibleParty></gmd:contact>`
    : '<gmd:contact gco:nilReason="missing"/>';
  const bounds = item.bbox;
  const title = typeof props.title === "string" ? props.title : item.id;
  const description = typeof props.description === "string" ? props.description : title;
  const crs = typeof props["proj:code"] === "string" ? props["proj:code"]
    : typeof props["proj:epsg"] === "number" ? `EPSG:${props["proj:epsg"]}` : null;
  const reference = crs ? `<gmd:referenceSystemInfo><gmd:MD_ReferenceSystem><gmd:referenceSystemIdentifier><gmd:RS_Identifier>${character("code", crs)}</gmd:RS_Identifier></gmd:referenceSystemIdentifier></gmd:MD_ReferenceSystem></gmd:referenceSystemInfo>` : "";
  const bbox = ["westBoundLongitude", "southBoundLatitude", "eastBoundLongitude", "northBoundLatitude"]
    .map((name, index) => `<gmd:${name}><gco:Decimal>${bounds[index]}</gco:Decimal></gmd:${name}>`);
  const date = typeof props.datetime === "string" ? props.datetime : null;
  const start = date || (typeof props.start_datetime === "string" ? props.start_datetime : null);
  const end = date || (typeof props.end_datetime === "string" ? props.end_datetime : null);
  const temporal = start && end ? `<gmd:temporalElement><gmd:EX_TemporalExtent><gmd:extent><gml:TimePeriod gml:id="acquisition"><gml:beginPosition>${xmlText(start)}</gml:beginPosition><gml:endPosition>${xmlText(end)}</gml:endPosition></gml:TimePeriod></gmd:extent></gmd:EX_TemporalExtent></gmd:temporalElement>` : "";
  const keywords = [...new Set([...texts(props.keywords),
    ...["platform", "constellation"].flatMap(key => typeof props[key] === "string" ? [props[key] as string] : []),
    ...texts(props.instruments)])];
  const keywordXml = keywords.length ? `<gmd:descriptiveKeywords><gmd:MD_Keywords>${keywords.map(value => character("keyword", value)).join("")}</gmd:MD_Keywords></gmd:descriptiveKeywords>` : "";
  const preview = Object.values(item.assets).find(asset => isObject(asset)
    && Array.isArray(asset.roles) && asset.roles.includes("thumbnail") && typeof asset.href === "string");
  const graphic = isObject(preview)
    ? `<gmd:graphicOverview><gmd:MD_BrowseGraphic>${character("fileName", preview.href)}${character("fileDescription", preview.title || "Imagery preview")}</gmd:MD_BrowseGraphic></gmd:graphicOverview>` : "";
  const license = typeof props.license === "string" && props.license.trim() ? `STAC license: ${props.license}.`
    : "License and usage rights have not been supplied. This generated metadata grants no usage rights.";
  const rightsLinks = Array.isArray(item.links) ? item.links.filter(link => isObject(link) && link.rel === "license" && typeof link.href === "string") : [];
  const rights = rightsLinks.map(link => isObject(link) ? character("otherConstraints", `License document: ${link.href}`) : "").join("");
  const resolution = typeof props.gsd === "number" && Number.isFinite(props.gsd) && props.gsd > 0
    ? `<gmd:spatialResolution><gmd:MD_Resolution><gmd:distance><gco:Distance uom="m">${props.gsd}</gco:Distance></gmd:distance></gmd:MD_Resolution></gmd:spatialResolution>` : "";
  const citationDate = sourceDate(props.created);
  const citation = citationDate ? `<gmd:date><gmd:CI_Date><gmd:date><gco:DateTime>${xmlText(citationDate)}</gco:DateTime></gmd:date>${code("dateType", "CI_DateTypeCode", "creation")}</gmd:CI_Date></gmd:date>` : '<gmd:date gco:nilReason="unknown"/>';
  // Acquisition is an extent, not a metadata/citation creation date.
  const metadataDate = sourceDate(props.updated) || citationDate;
  const stamp = metadataDate ? `<gmd:dateStamp><gco:DateTime>${xmlText(metadataDate)}</gco:DateTime></gmd:dateStamp>` : '<gmd:dateStamp gco:nilReason="unknown"/>';
  const content = Object.entries(item.assets).flatMap(([name, asset]) => {
    if (!isObject(asset)) return [];
    const bandLists = [asset["raster:bands"], asset["eo:bands"], asset.bands].filter(Array.isArray);
    const bands = Array.from({ length: Math.max(0, ...bandLists.map(list => list.length)) }, (_, index) =>
      Object.assign({}, ...bandLists.map(list => isObject(list[index]) ? list[index] : {})));
    if (!bands.length) return [];
    const dimensions = bands.map((band, index) => {
      const value = isObject(band) ? band : {};
      const bandName = typeof value.name === "string" ? value.name : `${name} band ${index + 1}`;
      const description = [value.description, value.common_name, value["eo:common_name"],
        typeof value.center_wavelength === "number" ? `Center wavelength: ${value.center_wavelength} micrometres` : "",
        typeof value["eo:center_wavelength"] === "number" ? `Center wavelength: ${value["eo:center_wavelength"]} micrometres` : "",
        value.data_type, value["raster:data_type"]].filter(entry => typeof entry === "string" && entry).join("; ");
      return `<gmd:dimension><gmd:MD_Band><gmd:sequenceIdentifier><gco:MemberName><gco:aName><gco:CharacterString>${xmlText(bandName)}</gco:CharacterString></gco:aName><gco:attributeType><gco:TypeName><gco:aName><gco:CharacterString>band</gco:CharacterString></gco:aName></gco:TypeName></gco:attributeType></gco:MemberName></gmd:sequenceIdentifier>${description ? character("descriptor", description) : ""}</gmd:MD_Band></gmd:dimension>`;
    }).join("");
    return [`<gmd:contentInfo><gmd:MD_CoverageDescription><gmd:attributeDescription><gco:RecordType>${xmlText(name)}</gco:RecordType></gmd:attributeDescription>${code("contentType", "MD_CoverageContentTypeCode", "image")}${dimensions}</gmd:MD_CoverageDescription></gmd:contentInfo>`];
  }).join("");
  const assets = Object.entries(item.assets).map(([name, asset]) => {
    if (!isObject(asset) || typeof asset.href !== "string") throw new Error("ISO metadata requires valid asset references.");
    const assetDescription = [asset.description, asset.type, ...texts(asset.roles)].filter(value => typeof value === "string").join("; ");
    return `<gmd:onLine><gmd:CI_OnlineResource><gmd:linkage><gmd:URL>${xmlText(asset.href)}</gmd:URL></gmd:linkage>${character("name", asset.title || name)}${assetDescription ? character("description", assetDescription) : ""}</gmd:CI_OnlineResource></gmd:onLine>`;
  }).join("");
  // Distinct asset media types, named via the known-format table above (falls back to the raw media type, never fabricated).
  const formats = [...new Set(Object.values(item.assets).map(asset => isObject(asset) && typeof asset.type === "string" ? asset.type : null)
    .filter((value): value is string => !!value))];
  const formatXml = formats.map(type => `<gmd:distributionFormat><gmd:MD_Format>${character("name", formatNames[type] || type)}<gmd:version gco:nilReason="unknown"/></gmd:MD_Format></gmd:distributionFormat>`).join("");
  const details = JSON.stringify({ stac_version: item.stac_version, stac_extensions: item.stac_extensions,
    collection: item.collection, geometry: item.geometry, properties: props, assets: item.assets }, null, 2);
  return `<?xml version="1.0" encoding="UTF-8"?>
<gmd:MD_Metadata xmlns:gmd="http://www.isotc211.org/2005/gmd" xmlns:gco="http://www.isotc211.org/2005/gco" xmlns:gml="http://www.opengis.net/gml/3.2">
${character("fileIdentifier", item.id)}
${character("language", "eng")}
${code("characterSet", "MD_CharacterSetCode", "utf8")}
${code("hierarchyLevel", "MD_ScopeCode", "dataset")}
${contact}
${stamp}
${character("metadataStandardName", "ISO 19115 / ISO 19139")}
${character("metadataStandardVersion", "2007")}
${reference}
<gmd:identificationInfo><gmd:MD_DataIdentification>
<gmd:citation><gmd:CI_Citation>${character("title", title)}${citation}<gmd:identifier><gmd:MD_Identifier>${character("code", item.id)}</gmd:MD_Identifier></gmd:identifier></gmd:CI_Citation></gmd:citation>
${character("abstract", description)}
${providerContacts}
${graphic}
${keywordXml}
<gmd:resourceConstraints><gmd:MD_LegalConstraints>${character("useLimitation", license)}${rights ? `${code("useConstraints", "MD_RestrictionCode", "otherRestrictions")}${rights}` : ""}</gmd:MD_LegalConstraints></gmd:resourceConstraints>
${code("spatialRepresentationType", "MD_SpatialRepresentationTypeCode", "grid")}
${resolution}
<gmd:language gco:nilReason="unknown"/>
<gmd:topicCategory><gmd:MD_TopicCategoryCode>imageryBaseMapsEarthCover</gmd:MD_TopicCategoryCode></gmd:topicCategory>
<gmd:extent><gmd:EX_Extent><gmd:geographicElement><gmd:EX_GeographicBoundingBox>${bbox[0]}${bbox[2]}${bbox[1]}${bbox[3]}</gmd:EX_GeographicBoundingBox></gmd:geographicElement>${temporal}</gmd:EX_Extent></gmd:extent>
${character("supplementalInformation", `Reviewed STAC metadata (technical fields, geometry, assets and extraction limitations):\n${details}`)}
</gmd:MD_DataIdentification></gmd:identificationInfo>
${content}
<gmd:distributionInfo><gmd:MD_Distribution>${formatXml}<gmd:transferOptions><gmd:MD_DigitalTransferOptions>${assets}</gmd:MD_DigitalTransferOptions></gmd:transferOptions></gmd:MD_Distribution></gmd:distributionInfo>
<gmd:dataQualityInfo><gmd:DQ_DataQuality><gmd:scope><gmd:DQ_Scope>${code("level", "MD_ScopeCode", "dataset")}</gmd:DQ_Scope></gmd:scope><gmd:lineage><gmd:LI_Lineage>${character("statement", [
  "Generated by STAC Ingestion Studio from reviewed STAC. Technical values and source limitations are retained in supplemental information. Unknown contacts, citation dates and metadata dates remain missing or unknown; no accuracy or footprint validation is implied.",
  ...texts(props["studio:extraction_facts"]), ...texts(props["studio:extraction_warnings"]),
  ...texts(props["studio:missing_metadata"]).map(field => `Extraction gap: ${field}.`)
].join(" "))}</gmd:LI_Lineage></gmd:lineage></gmd:DQ_DataQuality></gmd:dataQualityInfo>
</gmd:MD_Metadata>\n`;
}
