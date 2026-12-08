export function fileURLToPath(u) {
  const s = String(u || "");
  if (s.startsWith("file://")) return s.slice(7);
  return "/app/src/index.js";
}

export default { fileURLToPath };
