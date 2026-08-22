import { existsSync, lstatSync, mkdirSync, readlinkSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packagesDir = join(root, "packages");
const scope = process.argv[2];

if (scope !== "local" && scope !== "global") {
  console.error("Usage: node scripts/symlink-extensions.mjs <local|global>");
  process.exit(1);
}

const extensionsDir = scope === "local"
  ? join(root, ".pi", "extensions")
  : join(homedir(), ".pi", "agent", "extensions");

mkdirSync(extensionsDir, { recursive: true });

const sources = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(packagesDir, entry.name, "src"))
  .filter((src) => existsSync(join(src, "index.ts")));

let failed = false;

for (const src of sources) {
  const destination = join(extensionsDir, basename(dirname(src)));
  const linkTarget = scope === "local" ? relative(extensionsDir, src) : src;

  try {
    const existing = lstatSync(destination);
    if (!existing.isSymbolicLink()) {
      console.error(`Refusing to replace non-symlink: ${destination}`);
      failed = true;
      continue;
    }

    if (resolve(extensionsDir, readlinkSync(destination)) === src) {
      console.log(`Already linked: ${destination}`);
      continue;
    }

    unlinkSync(destination);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  symlinkSync(linkTarget, destination, "dir");
  console.log(`Linked: ${destination} -> ${linkTarget}`);
}

if (failed) process.exitCode = 1;
