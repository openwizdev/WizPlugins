import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { BoardState, parseArgs, serve } from "./server.ts";

test("serves usage once per refresh and retries failed probes without writing state", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "wiz-usage-"));
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const opts = parseArgs(["--home", home, "--refresh", "60"]);
  const server = serve(new BoardState(opts));
  const path = process.env.PATH;
  process.env.PATH = home + delimiter + path;
  t.after(async () => {
    process.env.PATH = path;
    server.close();
    await rm(home, { force: true, recursive: true });
  });
  const reading = {
    schema: "openwiz.usage.v1",
    lanes: [{ lane: "local:claude:demo", driver: "local", label: "demo", source: "openwiz usage",
      status: "signed-in", windows: [{ label: "week", used_percent: 28, resets_at: null }],
      checked_at: "2030-01-01T00:00:00Z" }],
  };
  const fixture = JSON.stringify(reading);
  const input = join(home, "reading.json");
  const mode = join(home, "mode");
  const log = join(home, "args");
  await writeFile(input, fixture);
  await writeFile(mode, "ok");
  await writeFile(join(home, "openwiz"), `#!/bin/sh
printf '%s\\n' "$*" >> args
case "$(cat mode)" in
  fail) cat reading.json; exit 1 ;;
  timeout) exec sleep 10 ;;
  invalid) echo '{'; exit ;;
  malformed) echo '{"schema":"openwiz.usage.v1","lanes":[{"label":"test@example.com"}]}'; exit ;;
esac
cat reading.json
`, { mode: 0o700 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const get = (host = "localhost", method = "GET") => new Promise<{ status: number; body: string }>((ok, fail) => {
    const req = request({ host: "127.0.0.1", port: address.port, path: "/api/usage", method,
      headers: { host } }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (text) => { body += text; });
      res.on("end", () => ok({ status: res.statusCode!, body }));
    });
    req.on("error", fail);
    req.end();
  });
  assert.equal((await get("example.com")).status, 403);
  assert.equal((await get("localhost", "POST")).status, 405);
  for (const reply of await Promise.all([get(), get()])) {
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body), reading);
  }
  assert.equal(await readFile(log, "utf8"), "usage --json\n");

  for (const failure of ["fail", "timeout", "invalid", "malformed"]) {
    now += 60_000;
    await writeFile(mode, failure);
    const reply = await get();
    assert.equal(reply.status, 503, failure);
    assert.deepEqual(JSON.parse(reply.body), { status: "unavailable", reason: "probe-failed" });
    assert.equal(await readFile(input, "utf8"), fixture);
  }
  now += 60_000;
  await writeFile(mode, "ok");
  assert.deepEqual(JSON.parse((await get()).body), reading);
  assert.equal(await readFile(log, "utf8"), "usage --json\n".repeat(6));
});
