import { access, rm } from "node:fs/promises";
import { join } from "node:path";

const rootBraceExpansion = join(
  process.cwd(),
  "node_modules",
  "brace-expansion",
);
const nestedBraceExpansion = join(
  process.cwd(),
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "node_modules",
  "brace-expansion",
);

try {
  await access(rootBraceExpansion);
  await rm(nestedBraceExpansion, { recursive: true, force: true });
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    process.exit(0);
  }
  throw error;
}
