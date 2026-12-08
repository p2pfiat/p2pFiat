import { defineConfig } from "vite";
import { execSync } from "node:child_process";

function buildId() {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "unknown";
  }
}

export default defineConfig({
  // Relative base so the static bundle works cleanly on https://p2pfiat.github.io/,
  // https://p2pfiat.github.io/p2pFiat/, custom domains, and localhost alike.
  base: "./",
  // Lets bug reports say which build they came from.
  define: { __BUILD_ID__: JSON.stringify(buildId()) },
});
