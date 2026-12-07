export const districtPigment = "district pigment";

export const inks = {
  coastFrame: "#5a4a2e",
  coastPen: "#7a6a50",
  coastRule: "#c9a443",
  crossing: "#580490",
  declaration: "#4a4233",
  declarationBlocker: "#963f32",
  departure: "#681049",
  departureLine: "#5e0d42",
  domain: "#1e6ccc",
  domainName: "#125ecc",
  enteredRing: "#4f4634",
  evidence: "#875222",
  files: {
    config: "#894215",
    other: "#575447",
    source: "#624427",
    story: "#4c4485",
    test: "#2f5e75",
  },
  focusHalo: "#faf4e4",
  folder: "#5f5980",
  folderLine: "#8975a3",
  grid: "#6c6852",
  gridReference: "#614821",
  gridReferenceHalo: "#f6efdc",
  hover: "#9a5512",
  inspectionLink: "#874b37",
  inspectionRelated: "#587575",
  inspectionWarning: "#963f32",
  label: "#665e50",
  labelCaption: "#6a6254",
  labelHalo: "#f5efdf",
  landContour: "#806c4f",
  marsh: "#697855",
  paper: "#f1ead9",
  proximity: "#6b70b8",
  ripple: "#a8873c",
  scale: "#57523f",
  seaCaption: "#64786b",
  seaContour: "#487f78",
  selection: "#361b05",
  selectionGlow: "#f5cc80",
  stream: "#537d78",
  streamBank: "#605b47",
  streamGlint: "#fff5da",
  tracedImport: "#8a5a31",
  trade: "#875222",
} as const;

export function channels(hex: string): [number, number, number] {
  const channel = (start: number) =>
    Number.parseInt(hex.slice(start, start + 2), 16);
  return [channel(1), channel(3), channel(5)];
}
