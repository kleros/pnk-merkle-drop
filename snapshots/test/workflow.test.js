import assert from "assert/strict";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { after, before, describe, it } from "node:test";
import { downloadSnapshot } from "../src/helpers/download-snapshot.js";
import { snapshotFilename } from "../src/helpers/published-snapshots.js";
import { publishSnapshots } from "../src/publish.js";

/*
 * The monthly workflow's scripts, run as GitHub runs them, where one job's output is the next one's input: what
 * cli.js prints is what the verify job downloads, and what that job finds is what Slack is told.
 */

const workflow = readFileSync(new URL("../../.github/workflows/monthly-snapshot.yml", import.meta.url), "utf8");

// The `run: |` script of the step of this name: the lines indented deeper than `run:`.
function scriptOf(name) {
  const lines = workflow.split("\n");
  const step = lines.indexOf(`      - name: ${name}`);
  assert.notEqual(step, -1, `the workflow has no step named "${name}"`);
  const start = lines.indexOf("        run: |", step) + 1;
  const length = lines.slice(start).findIndex((line) => line.trim() && !line.startsWith("          "));
  const script = lines.slice(start, length === -1 ? undefined : start + length);
  return script.map((line) => line.slice(10)).join("\n");
}

describe("the monthly workflow", () => {
  let dir;
  let snapshots;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "workflow-"));
    snapshots = join(dir, "snapshots");
    for (const path of [snapshots, join(snapshots, ".cache"), join(dir, "generated"), join(dir, "bin")])
      mkdirSync(path);
  });
  after(() => rmSync(dir, { recursive: true }));

  const run = (name, { cwd, env = {}, path = process.env.PATH }) => {
    const [output, summary] = ["output", "summary"].map((file) => join(dir, file));
    for (const file of [output, summary]) writeFileSync(file, "");
    const { status, stdout } = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", scriptOf(name)], {
      cwd,
      encoding: "utf8",
      env: { PATH: path, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env },
    });
    return { status, stdout, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8") };
  };

  it("hands the verify job, from what cli.js prints, URLs that it can download", async () => {
    // what @filebase/client answers with: the CID of a directory that holds the file, and not its name
    const cids = ["QmNmzmJmf5HAMTFNrMDJjVASx8zaebSTez46yB8iB16b4S", "QmeQbdmoKao5SzAeyuM7XLZ8AX4evrL2Vep96Zsp13riCQ"];
    const files = [1, 100].map((chainId) => ({ filename: snapshotFilename(chainId, "2026-11"), json: `[${chainId}]` }));
    const printed = ["Checks before publishing:", "  https://cdn.kleros.link/ipfs/not-one-of-them"];
    const uploads = [...cids];
    await publishSnapshots(files, {
      upload: async () => uploads.shift(),
      write: () => {},
      log: (l) => printed.push(l),
    });
    printed.push("", "Execution Steps:", "  https://cdn.kleros.link/ipfs/nor-this");
    writeFileSync(join(snapshots, "run.log"), printed.join("\n"));

    const { status, output } = run("Note the IPFS URLs", { cwd: dir });
    assert.equal(status, 0);
    const urls = files.map(({ filename }, i) => `https://cdn.kleros.link/ipfs/${cids[i]}/${filename}`);
    assert.equal(output, `urls=${urls.join(" ")} \n`);
    for (const [i, url] of urls.entries()) {
      const request = async () => ({ ok: true, arrayBuffer: async () => Buffer.from(files[i].json) });
      const path = await downloadSnapshot(url, { dir: join(snapshots, ".cache"), log: () => {}, request });
      assert.equal(readFileSync(path, "utf8"), files[i].json);
    }
  });

  // the verify step, with a verify-snapshot.js that ends with `code` and leaves this report, if any
  const verify = ({ code, report, published = "{}" }) => {
    writeFileSync(join(dir, "generated", "snapshot-2026-11.json"), "{}");
    writeFileSync(join(snapshots, ".cache", "snapshot-2026-11.json"), published);
    rmSync(join(snapshots, "report.json"), { force: true });
    if (report) writeFileSync(join(snapshots, "report.json"), `${JSON.stringify(report)}\n`);
    const node = `#!/bin/sh\necho "checked $*"\necho "Execution Steps:"\necho "sign this"\nexit ${code}\n`;
    writeFileSync(join(dir, "bin", "node"), node, { mode: 0o755 });
    return run("Verify the published files", {
      cwd: snapshots,
      env: { IPFS_URLS: "https://a https://b " },
      path: `${join(dir, "bin")}:${process.env.PATH}`,
    });
  };

  it("passes what verify-snapshot.js passes, and a Safe short of funds with a warning, and reports both", () => {
    const passed = verify({ code: 0, report: { status: "passed" } });
    assert.equal(passed.status, 0);
    assert.equal(passed.output, 'report={"status":"passed"}\n');
    assert.ok(passed.stdout.includes("checked verify-snapshot.js --report=report.json https://a https://b\n"));
    assert.ok(passed.summary.includes("checked"));
    assert.ok(!passed.summary.includes("sign this"));
    const unfunded = verify({ code: 1, report: { status: "unfunded" } });
    assert.equal(unfunded.status, 0);
    assert.equal(unfunded.output, 'report={"status":"unfunded"}\n');
    assert.match(unfunded.stdout, /^::warning::/m);
  });

  it("fails anything else, and only reports a seeding that is blocked", () => {
    const blocked = verify({ code: 1, report: { status: "blocked" } });
    assert.equal(blocked.status, 1);
    assert.equal(blocked.output, 'report={"status":"blocked"}\n');
    const wrong = verify({ code: 1 });
    assert.equal(wrong.status, 1);
    assert.equal(wrong.output, "");
    const other = verify({ code: 0, report: { status: "passed" }, published: "{ }" });
    assert.equal(other.status, 1);
    assert.equal(other.output, "");
    assert.match(other.stdout, /^::error::/m);
  });
});
