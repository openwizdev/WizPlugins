import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));

it.each(["test_audit.py", "audit.py"])("runs the offline egress check %s", (script) => {
  const result = spawnSync("python3", ["-I", "-B", `tools/egress-audit/${script}`], {
    cwd: repository,
    encoding: "utf8",
    timeout: 4_000,
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
});
