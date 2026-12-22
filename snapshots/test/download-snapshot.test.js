import assert from "assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { downloadSnapshot, isUrl } from "../src/helpers/download-snapshot.js";

describe("downloading a published snapshot", () => {
  const url = "https://cdn.kleros.link/ipfs/Qm123/xdai-snapshot-2026-11.json";
  const contents = '{ "chainId":100 }\n';
  const answer = (status, body) => ({ ok: status === 200, status, arrayBuffer: async () => Buffer.from(body) });
  let dir;
  let logged;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "snapshot-"));
    logged = [];
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  const download = (answers, { from = url } = {}) => {
    let asked = 0;
    const request = async () => {
      const next = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      if (next instanceof Error) throw next;
      return next;
    };
    const done = downloadSnapshot(from, {
      dir: join(dir, "cache"),
      attempts: 4,
      delay: 0,
      log: (line) => logged.push(line),
      request,
    });
    return done.then((path) => ({ path, asked }));
  };

  it("keeps the file byte for byte under its own name, once the gateway has it", async () => {
    const answers = [answer(504, "no providers"), new Error("timeout"), answer(200, "<html>"), answer(200, contents)];
    const { path, asked } = await download(answers);
    assert.equal(asked, 4);
    assert.equal(path, join(dir, "cache", "xdai-snapshot-2026-11.json"));
    assert.equal(readFileSync(path, "utf8"), contents);
    assert.equal(logged.length, 4);
  });

  it("gives up after its last attempt, and writes nothing", async () => {
    await assert.rejects(download([answer(504, "")]), /Couldn't download https:.*the gateway answered 504/);
    assert.equal(logged.length, 3);
    assert.deepEqual(readdirSync(dir), []);
  });

  it("only takes the https URL of a file named as a snapshot", async () => {
    for (const from of [
      "http://cdn.kleros.link/ipfs/Qm123/snapshot-2026-11.json",
      "https://cdn.kleros.link/ipfs/Qm123/.env",
      "https://cdn.kleros.link/ipfs/Qm123/snapshot-2026-11.json?x=/snapshot-2026-11.json",
      "https://cdn.kleros.link/ipfs/Qm123",
    ]) {
      await assert.rejects(download([answer(200, contents)], { from }), /isn't the https URL of a snapshot/);
    }
    assert.deepEqual(readdirSync(dir), []);
  });

  it("tells a URL from a file", () => {
    assert.ok(isUrl(url));
    assert.ok(isUrl("http://localhost/snapshot-2026-11.json"));
    assert.ok(!isUrl(".cache/snapshot-2026-11.json"));
  });
});
