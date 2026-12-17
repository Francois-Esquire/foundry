import { libraryNotes } from "./site";

interface PackageManifest {
  dependencies?: Record<string, string>;
  description: string;
  devDependencies?: Record<string, string>;
  name: string;
}

const marblesManifests = import.meta.glob<PackageManifest>(
  "../../marbles/package.json",
  { eager: true, import: "default" }
);
const [marblesManifest] = Object.values(marblesManifests);
const manifests = import.meta.glob<PackageManifest>(
  "../../../packages/*/package.json",
  { eager: true, import: "default" }
);
const marbles = {
  ...marblesManifest?.dependencies,
  ...marblesManifest?.devDependencies,
};

const packages = Object.entries(manifests).map(([file, manifest]) => ({
  ...manifest,
  path: file.split("/").at(-2) ?? "",
}));
const order = libraryNotes.map(({ path }) => path);
const rank = (path: string) => {
  const index = order.indexOf(path);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
};

export const allLibraries = packages
  .map(({ name, path, description, dependencies: deps }) => {
    const note = libraryNotes.find((entry) => entry.path === path);
    return {
      description: note?.description ?? description,
      guide: note?.guide,
      inMarbles: Object.hasOwn(marbles, name),
      name,
      path,
      title: note?.title ?? name,
      uses: packages
        .filter((other) => Object.hasOwn(deps ?? {}, other.name))
        .map((other) => other.path),
    };
  })
  .sort((a, b) => rank(a.path) - rank(b.path));

const stack = allLibraries.filter((library) => library.inMarbles);
const stackPaths = new Set(stack.map((library) => library.path));
export const marblesLibraries = stack.map((library) => ({
  ...library,
  usedBy: stack
    .filter((other) => other.uses.includes(library.path))
    .map((other) => other.path),
  uses: library.uses.filter((dependency) => stackPaths.has(dependency)),
}));
