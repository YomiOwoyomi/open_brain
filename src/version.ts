// The version of Open Brain, read one time from package.json (Gate 1 item G42).
//
// The McpServer and the /healthz route of the private door use this one value,
// so the version is not written in two places. package.json is one folder above
// this file both in src/ (tsx) and in dist/ (the build), and the image keeps it.
import { readFileSync } from "node:fs";

function readVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const version = (JSON.parse(raw) as { version?: unknown }).version;
  // A missing or wrong value is a broken build, so the start stops with a clear message.
  if (typeof version !== "string" || version === "") throw new Error("package.json has no version");
  return version;
}

export const VERSION: string = readVersion();
