const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/;

export function isAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") || path.startsWith("\\") || WINDOWS_ABSOLUTE.test(path)
  );
}

export function normalizePath(path: string): string {
  const posix = path.replaceAll("\\", "/");
  const absolute = posix.startsWith("/");
  const segments: string[] = [];
  for (const segment of posix.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
    } else {
      segments.push(segment);
    }
  }
  const joined = segments.join("/");
  if (absolute) {
    return `/${joined}`;
  }
  return joined || ".";
}

export function resolvePath(root: string, target: string): string {
  return normalizePath(isAbsolutePath(target) ? target : `${root}/${target}`);
}
