export const nodeWarning = "Dispatch hook: Node 22.18+ required";

export function supportsHooks(version) {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 18);
}

export function checkHookNode() {
  if (supportsHooks(process.versions.node)) return;
  console.error(nodeWarning);
  process.exit(0);
}
