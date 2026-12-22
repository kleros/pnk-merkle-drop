import assert from "assert/strict";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "url";
import { slackMessage } from "../src/slack-message.js";

describe("the Slack message", () => {
  const urls = [
    "https://cdn.kleros.link/ipfs/QmNmzmJmf5HAMTFNrMDJjVASx8zaebSTez46yB8iB16b4S/snapshot-2026-11.json",
    "https://cdn.kleros.link/ipfs/QmeQbdmoKao5SzAeyuM7XLZ8AX4evrL2Vep96Zsp13riCQ/xdai-snapshot-2026-11.json",
  ];
  const run = {
    snapshotResult: "success",
    generated: true,
    period: "2026-11",
    runUrl: "https://github.com/kleros/pnk-merkle-drop/actions/runs/1",
    repoUrl: "https://github.com/kleros/pnk-merkle-drop",
    urls,
  };
  // the report's chains (see reportOf in src/verify.js), with `ethereum` and `gnosis` changed
  const account = { period: "2026-11", seeded: false, seeder: "account" };
  const safe = {
    period: "2026-11",
    seeded: false,
    seeder: "safe",
    threshold: 3,
    owners: 7,
    builder: "https://app.safe.global/apps/open?safe=eth:0x86&appUrl=x",
    warnings: 0,
    problem: null,
    missing: null,
  };
  const chains = (kind, { ethereum, gnosis } = {}) => [
    {
      chainId: 1,
      network: "Ethereum",
      symbol: "PNK",
      week: 69,
      amount: "2754101.425474972269659722",
      ...kind,
      ...ethereum,
    },
    {
      chainId: 100,
      network: "Gnosis",
      symbol: "stPNK",
      week: 64,
      amount: "306011.269497219141073302",
      ...kind,
      ...gnosis,
    },
  ];
  const hashes = { 1: `0x${"1a".repeat(32)}`, 100: `0x${"2b".repeat(32)}` };
  const ready = { ethereum: { nonce: 110, safeTxHash: hashes[1] }, gnosis: { nonce: 11, safeTxHash: hashes[100] } };
  const batches = { 1: `${run.runUrl}/artifacts/7`, 100: `${run.runUrl}/artifacts/8` };
  const message = (report, changes = {}) => slackMessage({ ...run, report, ...changes });
  const first = (text) => text.split("\n")[0];
  const command =
    "```\ngit switch master &amp;&amp; git pull &amp;&amp;\nYARN_ENABLE_SCRIPTS=false yarn install --immutable &amp;&amp;\n" +
    `cd snapshots &amp;&amp;\nnode verify-snapshot.js \\\n  ${urls[0]} \\\n  ${urls[1]}\n\`\`\``;

  const everything = {
    account: message({ status: "passed", chains: chains(account) }),
    safe: message({ status: "passed", chains: chains(safe, ready) }, { batches }),
    unfunded: message({
      status: "unfunded",
      chains: chains(safe, { gnosis: { problem: "funds", missing: "1234567.001000000000000001" } }),
    }),
    blocked: message({ status: "blocked", chains: chains(safe, { gnosis: { problem: "reverts" } }) }),
    seeded: message({ status: "passed", chains: chains({ ...account, seeded: true }) }),
    unverified: message(undefined),
    unfinished: message(undefined, { snapshotResult: "failure" }),
    failed: message(undefined, { snapshotResult: "failure", generated: false }),
    cancelled: message(undefined, { snapshotResult: "cancelled", generated: false, period: "" }),
  };

  it("gives the drops and the command to check them, whoever seeds", () => {
    for (const text of [everything.account, everything.safe]) {
      assert.match(
        first(text),
        /^:white_check_mark: \*The PNK snapshots for 2026-11 are generated, pinned and verified\*/
      );
      assert.ok(text.includes(`• Ethereum, week 69: *2,754,101.42 PNK* (<${urls[0]}|snapshot>)`));
      assert.ok(text.includes(`• Gnosis, week 64: *306,011.26 stPNK* (<${urls[1]}|snapshot>)`));
      assert.ok(text.includes(command));
    }
    assert.ok(!/Safe|safeTxHash/.test(everything.account));
  });

  it("gives each Safe's file, nonce and hash, and asks a signer to run the check first", () => {
    const text = everything.safe;
    assert.ok(text.includes(`• Ethereum: <${batches[1]}|safe-ethereum-2026-11.json> into`));
    assert.ok(text.includes(`nonce 110, safeTxHash\n      \`${hashes[1]}\``));
    assert.ok(text.includes(`• Gnosis: <${batches[100]}|safe-gnosis-2026-11.json> into`));
    assert.ok(text.includes(`nonce 11, safeTxHash\n      \`${hashes[100]}\``));
    assert.ok(text.includes("3 of 7 on Ethereum and 3 of 7 on Gnosis"));
    assert.ok(text.indexOf(command) < text.indexOf(hashes[1]));
    // every signer compares with what a signer's own machine printed, not with the message's own hashes
    assert.ok(
      text.includes("posts here the three hashes it prints for each chain (domain hash, message hash, safeTxHash)")
    );
    assert.ok(
      text.includes(
        "Every signer, that one included, compares with the hashes *posted in step 2*, and signs only if they match: " +
          "the safeTxHash in Safe, and the domain and message hashes on their device."
      )
    );
    assert.ok(text.includes("don't pay the fee from the Safe"));
    assert.ok(text.includes("*Don't skip step 2.* The hashes above were worked out on GitHub"));
    assert.ok(text.includes("It doesn't show that the files themselves are right"));
    // without the uploaded files, the ones that command writes
    const noFiles = message({ status: "passed", chains: chains(safe, ready) });
    assert.ok(noFiles.includes("• Ethereum: `safe-ethereum-2026-11.json` into"));
  });

  it("leaves out what is seeded already", () => {
    const text = message({
      status: "passed",
      chains: chains(safe, { ethereum: { seeded: true }, gnosis: ready.gnosis }),
    });
    assert.ok(text.includes("snapshot>), already seeded"));
    assert.ok(!text.includes("safe-ethereum"));
    assert.ok(text.includes(hashes[100]));
    assert.ok(everything.seeded.includes("there is nothing to sign"));
    assert.ok(!everything.seeded.includes("verify-snapshot.js"));
  });

  it("asks for what the Safe lacks, rounded up, and gives nothing to sign until then", () => {
    assert.match(first(everything.unfunded), /^:warning: .*but the Safe needs funding\*/);
    assert.ok(everything.unfunded.includes("*Missing:* 1,234,567.01 stPNK in the Safe on Gnosis"));
    assert.ok(everything.unfunded.includes("2. Fund the Safe on Gnosis, and"));
    assert.ok(everything.unfunded.includes("re-run the `verify` job"));
    for (const text of [everything.unfunded, everything.blocked]) {
      assert.ok(!/safeTxHash|Transaction Builder|verify-snapshot\.js/.test(text));
    }
    assert.match(first(everything.blocked), /^:x: .*the Safe can't seed them/);
  });

  it("warns of a Safe's module or guard", () => {
    const text = message({
      status: "passed",
      chains: chains(safe, { ...ready, gnosis: { ...ready.gnosis, warnings: 1 } }),
    });
    assert.ok(text.includes(":warning: The Safe on Gnosis has a module or a transaction guard"));
    assert.ok(!text.includes("The Safe on Ethereum has a module"));
  });

  it("asks nobody to seed what wasn't verified, and says how a run that failed is run again", () => {
    assert.match(first(everything.unverified), /^:x: .*NOT verified: don't seed them\*/);
    assert.match(first(everything.unfinished), /^:warning: .*the run did not finish\*/);
    assert.match(first(everything.failed), /^:x: .*failed\*/);
    assert.match(
      first(everything.cancelled),
      /^:warning: \*The PNK snapshot run for an unresolved period was cancelled\*/
    );
    for (const name of ["unverified", "unfinished", "failed", "cancelled"]) {
      assert.ok(!/seeds the drops|What to do now/.test(everything[name]), name);
    }
  });

  it("is well-formed for Slack: short enough to come as one message, its links whole, nothing left to escape", () => {
    for (const [name, text] of Object.entries(everything)) {
      assert.ok(text.length < 4000, `${name}: ${text.length} characters`);
      const rest = text.replace(/<https:\/\/[^<>|\s]+\|[^<>|\n]+>/g, "");
      assert.ok(!/[<>]/.test(rest), `${name}: ${rest}`);
      assert.ok(!/&(?!amp;|lt;|gt;)/.test(text), name);
      assert.ok(!/undefined|null|NaN/.test(text), name);
    }
  });

  it("is printed as the payload, from what the workflow's last job sets, with no dependency to install", () => {
    const script = fileURLToPath(new URL("../slack-message.js", import.meta.url));
    const report = { status: "passed", chains: chains(safe, ready) };
    const print = (changes) => {
      const env = {
        SNAPSHOT_RESULT: "success",
        GENERATED: "success",
        PERIOD: "2026-11",
        IPFS_URLS: `${urls.join(" ")} `,
        REPORT: JSON.stringify(report),
        ETHEREUM_BATCH_URL: batches[1],
        GNOSIS_BATCH_URL: batches[100],
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "kleros/pnk-merkle-drop",
        GITHUB_RUN_ID: "1",
        ...changes,
      };
      const { stdout, status } = spawnSync(process.execPath, [script], { encoding: "utf8", env });
      assert.equal(status, 0);
      return JSON.parse(stdout);
    };
    assert.deepEqual(print(), { text: everything.safe });
    assert.deepEqual(print({ REPORT: "" }), { text: everything.unverified });
    // a snapshot job that failed, after generating and before
    const failed = { SNAPSHOT_RESULT: "failure", REPORT: "", IPFS_URLS: "" };
    assert.deepEqual(print(failed), { text: everything.unfinished });
    assert.deepEqual(print({ ...failed, GENERATED: "failure" }), { text: everything.failed });
    for (const file of ["../slack-message.js", "../src/slack-message.js"]) {
      const imports = [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/^import .* from "(.*)";$/gm)];
      assert.ok(
        imports.every(([, from]) => from === "./src/slack-message.js"),
        file
      );
    }
  });
});
