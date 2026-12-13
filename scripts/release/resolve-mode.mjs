import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTag } from "./changelog-notes.mjs";

/**
 * Picks the release workflow mode.
 * - push: stable tags publish; prerelease tags (-alpha./-beta./-rc.N) run as dry-run.
 *   Tags that fail validation throw (the workflow fails closed).
 * - anything else (workflow_dispatch): the explicit `mode` input is used unchanged.
 */
export function resolveMode({ eventName, tag, inputMode }) {
  if (eventName === "push") {
    return parseTag(tag).prerelease ? "dry-run" : "publish";
  }
  return inputMode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { EVENT_NAME, REF_NAME, INPUT_MODE, INPUT_TAG } = process.env;
  const eventName = EVENT_NAME ?? "";
  const mode = resolveMode({
    eventName,
    tag: eventName === "push" ? (REF_NAME ?? "") : (INPUT_TAG ?? ""),
    inputMode: INPUT_MODE ?? "",
  });
  process.stdout.write(`${mode}\n`);
}
