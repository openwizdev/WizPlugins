import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "./package.json";

// The plugin is distributed on its own: `npm pack ./wizbar` and the marketplace
// entry's `subdir: "wizbar"` both ship this folder without the repository root.
// So every licence the manifest declares, and every notice it must keep, has to
// be inside this folder.
const pluginDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(pluginDir, "..");

const APACHE = "LICENSE-APACHE-2.0";
const NOTICE = "NOTICE";
const MIT_YONG = "LICENSE";
const MIT_HOOD = "THIRD_PARTY_LICENSES/LICENSE-MIT-sawyer-hood";
const required = [APACHE, NOTICE, MIT_YONG, MIT_HOOD];

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function read(relative: string): string {
  const path = join(pluginDir, relative);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

describe("WizBar standalone licence files", () => {
  it("declares the Apache-2.0 and MIT split", () => {
    expect(manifest.license).toBe("Apache-2.0 AND MIT");
  });

  it("keeps every declared licence and notice inside the plugin folder (marketplace subdir route)", () => {
    const missing = required.filter((file) => !existsSync(join(pluginDir, file)));
    expect(missing).toEqual([]);
  });

  it("ships every declared licence and notice in the npm package (npm pack route)", () => {
    const out = execFileSync(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: pluginDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const packed = new Set<string>(
      (JSON.parse(out) as { files: { path: string }[] }[])[0].files.map((file) => file.path),
    );
    const missing = required.filter((file) => !packed.has(file));
    expect(missing).toEqual([]);
  }, 60_000);

  it("carries the standard Apache-2.0 text, the same bytes as the repository root", () => {
    const text = read(APACHE);
    expect(text).toContain("Apache License");
    expect(text).toContain("Version 2.0, January 2004");
    expect(text).toContain("END OF TERMS AND CONDITIONS");
    expect(existsSync(join(pluginDir, APACHE)) && sha256(join(pluginDir, APACHE))).toBe(
      sha256(join(repoRoot, "LICENSE")),
    );
  });

  it("keeps both upstream MIT notices unchanged", () => {
    expect(sha256(join(pluginDir, MIT_YONG))).toBe(
      "d10816aa30183af920bdd789a81b16847bcf3e287e1b3419dd7d85f6e3e8e7b0",
    );
    expect(read(MIT_HOOD)).toContain("Copyright (c) 2026 Sawyer Hood");
    expect(existsSync(join(pluginDir, MIT_HOOD)) && sha256(join(pluginDir, MIT_HOOD))).toBe(
      "8f5af179ec30a8bf55461d301ef7154fe40224deb3cd898ba202f8f6e5a57f82",
    );
  });

  it("has a NOTICE and a README that point only at copies inside the plugin folder", () => {
    const notice = read(NOTICE);
    for (const file of [APACHE, MIT_YONG, MIT_HOOD]) {
      expect(notice).toContain(file);
    }
    expect(notice).toContain("Copyright (c) 2026 Sawyer Hood");
    expect(notice).toContain("Copyright (c) 2026 Michael Yong");

    const readme = read("README.md");
    const section = readme.slice(readme.indexOf("## Credit and licence"));
    expect(section).not.toBe("");
    for (const file of [APACHE, NOTICE, MIT_YONG, MIT_HOOD]) {
      expect(section).toContain(`](${file})`);
    }
    // A link out of the folder is dead in the standalone package.
    const outside = [...section.matchAll(/\]\((\.\.\/[^)]*)\)/g)]
      .map((match) => match[1])
      .filter((target) => /LICENSE|NOTICE/.test(target));
    expect(outside).toEqual([]);
  });
});
