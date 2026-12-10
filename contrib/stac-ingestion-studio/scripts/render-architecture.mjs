import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const escape = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const colors = { ink: "#263746", muted: "#667780", line: "#84959f", blue: "#007ac2", teal: "#00838a" };
const nodes = [
  { id: "publisher", title: "Publisher", detail: "Review & publish in Studio", icon: "user", x: 60, y: 240, w: 240, h: 110 },
  { id: "viewer", title: "Viewer", detail: "Browse & download in Geoportal", icon: "web", x: 60, y: 460, w: 240, h: 110 },
  { id: "proxy", title: "Nginx", detail: "One HTTPS origin", icon: "server", x: 390, y: 350, w: 220, h: 110 },
  { id: "geoportal", title: "Geoportal", detail: "STAC catalog & viewer", icon: "collection", x: 710, y: 230, w: 280, h: 120, color: colors.blue },
  { id: "studio", title: "Studio", detail: "Publish metadata · Stream assets", icon: "gear", x: 710, y: 470, w: 280, h: 120, color: colors.teal },
  { id: "portal", title: "Enterprise Portal", detail: "Identity & group membership", icon: "organization", x: 1120, y: 230, w: 270, h: 120, color: colors.blue },
  { id: "blob", title: "Private Blob Storage", detail: "Imagery & thumbnails", icon: "cloud", x: 1120, y: 470, w: 270, h: 120, color: colors.teal }
];
const states = [
  { id: "public", title: "Public / signed out", icon: "web", x: 60, color: colors.muted,
    lines: ["Metadata per catalog visibility", "Blank private thumbnails", "No imagery or downloads"] },
  { id: "authorized", title: "Signed in · authorized", icon: "user", x: 510, color: colors.teal,
    lines: ["Publisher or selected same-org group", "Private previews + imagery", "Original-file downloads"] },
  { id: "denied", title: "Signed in · no access", icon: "lock", x: 960, color: colors.muted,
    lines: ["Outside the approved audience", "Blank private thumbnails", "No imagery or downloads"] }
];
const edges = [
  { id: "publisher-proxy", from: "publisher", to: "proxy", points: [[300, 295], [345, 295], [345, 380], [390, 380]] },
  { id: "viewer-proxy", from: "viewer", to: "proxy", points: [[300, 515], [345, 515], [345, 430], [390, 430]] },
  { id: "proxy-catalog", from: "proxy", to: "geoportal", points: [[610, 380], [660, 380], [660, 290], [710, 290]] },
  { id: "proxy-assets", from: "proxy", to: "studio", points: [[610, 430], [660, 430], [660, 530], [710, 530]] },
  { id: "credential", from: "geoportal", to: "studio", points: [[750, 350], [750, 470]], label: "Browser → Studio", lx: 762, ly: 383, auth: true },
  { id: "publish", from: "studio", to: "geoportal", points: [[950, 470], [950, 350]], label: "STAC + signed links", lx: 819, ly: 449 },
  { id: "sign-in", from: "geoportal", to: "portal", points: [[990, 275], [1120, 275]], label: "Sign in", lx: 1020, ly: 259, auth: true },
  { id: "verify", from: "studio", to: "portal", points: [[990, 500], [1055, 500], [1055, 325], [1120, 325]], label: "Verify access", lx: 1070, ly: 406, auth: true, vertical: true },
  { id: "read", from: "studio", to: "blob", points: [[990, 555], [1120, 555]], label: "Read bytes", lx: 1014, ly: 580, color: colors.teal }
];
const copyright = "Calcite icons © Esri. Used under the Esri Master License Agreement. https://js.arcgis.com/5.0/LICENSE.txt";
const iconNames = [...new Set(nodes.map(node => node.icon).concat("key", "lock"))];
const icons = new Map(await Promise.all(iconNames.map(async name => {
  const data = JSON.parse(await readFile(new URL(`node_modules/@esri/calcite-components/dist/cdn/assets/icon/${name}32.json`, root), "utf8"));
  const paths = (Array.isArray(data) ? data : [data]).map(path => `<path d="${escape(typeof path === "string" ? path : path.d)}"/>`).join("");
  return [name, paths];
})));
const icon = (name, x, y, color = colors.ink, size = 32) =>
  `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 32 32" fill="${color}">${icons.get(name)}</svg>`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="1050" viewBox="0 0 1440 1050" role="img" aria-labelledby="title desc">
<title id="title">Private imagery architecture</title>
<desc id="desc">Publisher and viewer browsers access Geoportal and Studio through Nginx. Enterprise Portal verifies identity and groups. Studio publishes STAC and reads private Blob assets with its own encrypted connection.</desc>
<!-- ${copyright} -->
<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L8 4L0 8Z" fill="context-stroke"/></marker></defs>
<style>text{font-family:"Avenir Next","Segoe UI",Arial,sans-serif;fill:${colors.ink}}.title{font-size:30px;font-weight:600}.heading{font-size:19px;font-weight:600}.detail{font-size:14px;fill:${colors.muted}}.label{font-size:13px;fill:${colors.muted}}.lane{font-size:12px;letter-spacing:1.6px;fill:${colors.muted}}</style>
<rect width="1440" height="1050" fill="white"/>
<text x="60" y="68" class="title">Private imagery architecture</text>
<text x="60" y="99" class="detail">Geoportal + Studio</text>
<text x="1380" y="68" text-anchor="end" class="detail">AGE · November 2026</text>
<path d="M60 130H1380" stroke="#dce3e7"/>
<rect x="365" y="190" width="650" height="455" fill="#f7f9fa" stroke="#dce3e7"/>
<text x="60" y="170" class="lane">BROWSERS</text>
<text x="390" y="170" class="lane">GEOPORTAL VM</text>
<text x="1120" y="170" class="lane">IDENTITY &amp; STORAGE</text>
${edges.map(edge => `<path d="${edge.points.map(([x, y], i) => `${i ? "L" : "M"}${x} ${y}`).join("")}" fill="none" stroke="${edge.color || (edge.auth ? colors.blue : colors.line)}" stroke-width="1.5" ${edge.auth ? 'stroke-dasharray="5 4"' : ""} marker-end="url(#arrow)"/>`).join("\n")}
${nodes.map(node => `<g><rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" fill="${node.inactive ? "#fafafa" : "white"}" stroke="${node.inactive ? "#d9dfe3" : node.color || "#c6d1d8"}" ${node.inactive ? 'stroke-dasharray="4 4"' : ""}/>
${icon(node.icon, node.x + 18, node.y + 20, node.inactive ? "#929fa7" : node.color || colors.ink, node.inactive ? 24 : 32)}
<text x="${node.x + (node.inactive ? 55 : 62)}" y="${node.y + 41}" class="heading" ${node.inactive ? 'style="font-size:16px;fill:#788892"' : ""}>${escape(node.title)}</text>
<text x="${node.x + 18}" y="${node.y + (node.inactive ? 68 : 79)}" class="detail">${escape(node.detail)}</text></g>`).join("\n")}
${edges.filter(edge => edge.label).map(edge => `<text x="${edge.lx}" y="${edge.ly}" class="label" ${edge.vertical ? `transform="rotate(-90 ${edge.lx} ${edge.ly})"` : ""}>${escape(edge.label)}</text>`).join("\n")}
<text x="762" y="406" class="label">Portal token</text>
<text x="762" y="425" class="label">Asset session</text>
${icon("key", 720, 608, colors.muted, 20)}<text x="750" y="624" class="label">Publisher's encrypted storage connection</text>
<text x="60" y="710" class="heading">What viewers see</text>
${states.map(state => `<g><rect x="${state.x}" y="735" width="420" height="205" fill="${state.id === "authorized" ? "#f2f8f8" : "#fafbfc"}" stroke="#dce3e7"/>
${icon(state.icon, state.x + 22, 757, state.color, 28)}
<text x="${state.x + 64}" y="780" class="heading">${escape(state.title)}</text>
${state.lines.map((line, index) => `<text x="${state.x + 24}" y="${827 + index * 31}" class="detail">${escape(line)}</text>`).join("")}</g>`).join("\n")}
<text x="60" y="972" class="detail">Signed links are not authorization. Portal identity and group access are checked on every read.</text>
<path d="M60 1000H1380" stroke="#dce3e7"/>
<text x="60" y="1025" class="label">Solid: application &amp; data requests</text><path d="M360 1020H400" stroke="${colors.blue}" stroke-dasharray="5 4"/><text x="412" y="1025" class="label">Dashed: identity</text>
</svg>`;

const cells = ['<mxCell id="0"/><mxCell id="1" parent="0"/>'];
function cell(id, value, style, x, y, w, h) {
  cells.push(`<mxCell id="${id}" value="${escape(value)}" style="${escape(style)}" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry"/></mxCell>`);
}
cell("title", "Private imagery architecture", "text;align=left;fontSize=30;fontStyle=1;fontColor=#263746;", 60, 30, 950, 48);
cell("subtitle", "Geoportal + Studio", "text;align=left;fontSize=15;fontColor=#667780;", 60, 84, 500, 28);
cell("date", "AGE · November 2026", "text;align=right;fontSize=15;fontColor=#667780;", 1120, 40, 260, 30);
cell("vm", "", "rounded=0;fillColor=#f7f9fa;strokeColor=#dce3e7;", 365, 190, 650, 455);
for (const [id, label, x, w] of [["browser-lane", "BROWSERS", 60, 240], ["vm-lane", "GEOPORTAL VM", 390, 500], ["identity-lane", "IDENTITY & STORAGE", 1120, 270]])
  cell(id, label, "text;align=left;fontSize=12;fontColor=#667780;", x, 146, w, 30);
for (const node of nodes) {
  cell(node.id, "", `rounded=0;fillColor=${node.inactive ? "#fafafa" : "#ffffff"};strokeColor=${node.inactive ? "#d9dfe3" : node.color || "#c6d1d8"};${node.inactive ? "dashed=1;" : ""}`, node.x, node.y, node.w, node.h);
  const color = node.inactive ? "#929fa7" : node.color || colors.ink;
  const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="${color}"><!-- ${copyright} -->${icons.get(node.icon)}</svg>`;
  const image = "data:image/svg+xml," + encodeURIComponent(iconSvg);
  const size = node.inactive ? 24 : 32;
  cell(node.id + "-icon", "", `shape=image;image=${image};imageAspect=0;aspect=fixed;`, node.x + 18, node.y + 20, size, size);
  cell(node.id + "-title", node.title, `text;align=left;fontSize=${node.inactive ? 16 : 19};fontStyle=1;fontColor=#263746;`, node.x + (node.inactive ? 55 : 62), node.y + 17, node.w - (node.inactive ? 60 : 66), 33);
  cell(node.id + "-detail", node.detail, "text;align=left;fontSize=14;fontColor=#667780;", node.x + 18, node.y + (node.inactive ? 49 : 60), node.w - 24, 28);
}
for (const edge of edges) {
  const first = edge.points[0], last = edge.points.at(-1);
  const style = `edgeStyle=none;rounded=0;strokeColor=${edge.color || (edge.auth ? colors.blue : colors.line)};strokeWidth=1.5;endArrow=block;endSize=7;${edge.auth ? "dashed=1;" : ""}`;
  cells.push(`<mxCell id="${edge.id}" style="${style}" edge="1" parent="1"><mxGeometry relative="1" as="geometry"><mxPoint x="${first[0]}" y="${first[1]}" as="sourcePoint"/><mxPoint x="${last[0]}" y="${last[1]}" as="targetPoint"/><Array as="points">${edge.points.slice(1, -1).map(([x, y]) => `<mxPoint x="${x}" y="${y}"/>`).join("")}</Array></mxGeometry></mxCell>`);
  if (edge.label) cell(edge.id + "-label", edge.label, `text;align=left;fontSize=13;fontColor=#667780;${edge.vertical ? "rotation=270;" : ""}`, edge.lx - (edge.vertical ? 45 : 0), edge.ly - (edge.vertical ? 55 : 19), 125, 25);
}
cell("browser-token", "Portal token", "text;align=left;fontSize=13;fontColor=#667780;", 762, 387, 160, 25);
cell("browser-session", "Asset session", "text;align=left;fontSize=13;fontColor=#667780;", 762, 406, 160, 25);
cell("storage-key", "Publisher's encrypted storage connection", "text;align=left;fontSize=13;fontColor=#667780;", 720, 602, 290, 30);
cell("access-title", "What viewers see", "text;align=left;fontSize=19;fontStyle=1;fontColor=#263746;", 60, 683, 500, 36);
for (const state of states) {
  cell(state.id + "-panel", "", `rounded=0;fillColor=${state.id === "authorized" ? "#f2f8f8" : "#fafbfc"};strokeColor=#dce3e7;`, state.x, 735, 420, 205);
  const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="${state.color}"><!-- ${copyright} -->${icons.get(state.icon)}</svg>`;
  cell(state.id + "-icon", "", `shape=image;image=data:image/svg+xml,${encodeURIComponent(iconSvg)};imageAspect=0;aspect=fixed;`, state.x + 22, 757, 28, 28);
  cell(state.id + "-title", state.title, "text;align=left;fontSize=19;fontStyle=1;fontColor=#263746;", state.x + 64, 756, 345, 32);
  state.lines.forEach((line, index) => cell(state.id + "-line-" + index, line, "text;align=left;fontSize=14;fontColor=#667780;", state.x + 24, 807 + index * 31, 370, 28));
}
cell("metadata", "Signed links are not authorization. Portal identity and group access are checked on every read.", "text;align=left;fontSize=14;fontColor=#667780;", 60, 952, 1200, 28);
cell("legend", "Solid: application & data requests     |     Dashed: identity", "text;align=left;fontSize=13;fontColor=#667780;", 60, 1005, 650, 30);
const drawio = `<mxfile host="app.diagrams.net" type="device"><diagram id="private-imagery" name="Architecture"><mxGraphModel grid="1" gridSize="10" page="1" pageScale="1" pageWidth="1440" pageHeight="1050"><root>${cells.join("\n")}</root></mxGraphModel></diagram></mxfile>`;
await Promise.all([
  writeFile(new URL("docs/private-imagery-architecture.svg", root), svg),
  writeFile(new URL("docs/private-imagery-architecture.drawio", root), drawio)
]);
console.log("Updated SVG and editable diagram with embedded Calcite icons.");
