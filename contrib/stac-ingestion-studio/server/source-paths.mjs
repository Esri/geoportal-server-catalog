import path from "node:path";

export function canonicalFolder(value, paths = path) {
  return typeof value === "string" && value.length <= 2000
    && !/[\u0000-\u001f\u007f]/.test(value) && !/^\\\\[?.]\\/.test(value)
    && paths.isAbsolute(value) && paths.resolve(value) === value;
}

export function folderRelative(root, location, paths = path) {
  if (!canonicalFolder(root, paths) || !canonicalFolder(location, paths)) return null;
  const relative = paths.relative(root, location);
  if (paths.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + paths.sep)) return null;
  return relative.split(paths.sep).join("/");
}
