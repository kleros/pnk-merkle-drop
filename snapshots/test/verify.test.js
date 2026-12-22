import assert from "assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it } from "node:test";
import { BigNumber, constants, utils } from "ethers";
import { CHAINS } from "../src/config.js";
import { transactionBuilderLink } from "../src/safe.js";
import { executionSteps } from "../src/seeding.js";
import { verifySnapshots, writingReport } from "../src/verify.js";
import { FakeChain, Revert, fakeMerkleRedeem, fakeSafe, fakeToken } from "./support/fake-chain.js";
import { buildSnapshot } from "./support/snapshot.js";

describe("verify-snapshot.js", () => {
  const SAFE = "0x86eAD908FB5d6F900ff109C9e26f79300f99271A";
  const owners = ["0xD77cfFa8D196242D95a7F48e9B02f21a5e8d3A1A", "0x0C120205a493ea0BBD71256073298ED2Ba629338"];
  const period = "2026-11";
  const startDate = new Date("2026-11-01T00:00:00.000Z");
  const endDate = new Date("2026-12-01T00:00:00.000Z");
  // each chain's last block before the period's end
  const blockHeight = 1000;
  // The November 2026 drops, the chains' shares of one reward, seeded as Ethereum's week 69 and Gnosis's week 64,
  // with the treasury Safe's nonces on each chain then. The jurors are made up.
  const drops = {
    1: { week: 69, amount: BigNumber.from("2754101425474972269659722"), nonce: 110 },
    100: { week: 64, amount: BigNumber.from("306011269497219141073302"), nonce: 11 },
  };
  const jurors = Array.from({ length: 5 }, (_, i) => utils.getAddress(utils.hexZeroPad(utils.hexlify(0x2000 + i), 20)));
  const stakes = Object.fromEntries(jurors.map((juror, i) => [juror, utils.parseEther(String(1000 + 357 * i))]));
  const snapshots = Object.fromEntries(
    Object.entries(drops).map(([chainId, { amount }]) => [
      chainId,
      buildSnapshot({
        stakes,
        droppedAmount: amount,
        startDate,
        endDate,
        blockHeight,
        adjustedSupply: BigNumber.from("754579065710379852839143679"),
      }),
    ])
  );
  const files = { 1: ".cache/snapshot-2026-11.json", 100: ".cache/xdai-snapshot-2026-11.json" };
  // snapshots.json, which ends with October's files: November's are appended as the next weeks
  const index = {
    1: [...Array(68).fill("Qm/older.json"), "Qm/snapshot-2026-10.json"],
    100: [...Array(63).fill("Qm/older.json"), "Qm/xdai-snapshot-2026-10.json"],
  };

  /**
   * Both chains right before the seedings, the previous weeks seeded. The MerkleRedeems are owned by a Safe 1.4.1 that
   * holds each chain's drop and has approved nothing, or by the accounts in config.js, as today, if `safe` is false.
   * By chain ID, `balance` changes what the owner holds and `allowance` what it has approved, `token` replaces
   * functions of the chain's token, `modules` gives the Safe modules and `guard` a guard, and `seeded` lists the
   * chains whose week already holds the file's root.
   */
  const chainsWith = ({
    safe = true,
    balance = {},
    allowance = {},
    token = {},
    modules = {},
    guard = {},
    seeded = [],
  } = {}) => {
    const chains = CHAINS.map((chain) => ({ ...chain, owner: safe ? SAFE : chain.owner }));
    const providers = {};
    for (const chain of chains) {
      const { chainId, owner } = chain;
      const { week, amount, nonce } = drops[chainId];
      // a block a second, `blockHeight` the last before the period's end
      const timestampOf = (number) => endDate.getTime() / 1000 - 1 + number - blockHeight;
      const provider = new FakeChain({ chainId, head: blockHeight + 10, timestampOf });
      const roots = { [week - 1]: utils.keccak256("0xbb") };
      if (seeded.includes(chainId)) roots[week] = snapshots[chainId].merkleTree.root;
      fakeMerkleRedeem(provider, chain.merkleRedeem, { token: chain.token, owner, roots });
      fakeToken(provider, chain.token, {
        balances: { [owner]: balance[chainId] ?? amount },
        allowances: { [owner]: { [utils.getAddress(chain.merkleRedeem)]: allowance[chainId] ?? 0 } },
        functions: token[chainId],
      });
      if (safe) {
        fakeSafe(provider, SAFE, { threshold: 3, owners, nonce, modules: modules[chainId], guard: guard[chainId] });
      }
      // each JSON-RPC request, in `sent`
      const send = provider.send.bind(provider);
      provider.sent = [];
      provider.send = (...request) => {
        provider.sent.push(request);
        return send(...request);
      };
      providers[chainId] = provider;
    }
    return { chains, providers };
  };

  // verify-snapshot.js given the files of `chainIds`: `done` settles once it has, `written` and `logged` say what it did
  const verify = ({ chains, providers }, chainIds = [1, 100]) => {
    const run = { written: [], logged: [] };
    run.done = verifySnapshots({
      files: chainIds.map((chainId) => files[chainId]),
      index,
      chains,
      providerFor: (chain) => providers[chain.chainId],
      read: (file) => JSON.stringify(snapshots[Object.keys(files).find((chainId) => files[chainId] === file)]),
      write: (path, contents) => run.written.push({ path, contents }),
      log: (text) => run.logged.push(...text.split("\n")),
    });
    return run;
  };

  // whether anything asked a chain what pays for its seeding: its token, or the Safe to simulate anything
  const askedAboutFunds = ({ chains, providers }) =>
    chains.some(
      ({ chainId, token }) =>
        providers[chainId].calls.some(({ to }) => to.toLowerCase() === token.toLowerCase()) ||
        providers[chainId].sent.some(([, [transaction]]) => transaction.to.toLowerCase() === SAFE.toLowerCase())
    );
  const ready = (chainId) => {
    const { week, amount } = drops[chainId];
    const held = `${utils.formatEther(amount)} ${chainId === 1 ? "PNK" : "stPNK"}`;
    return (
      `  ✓ Chain ${chainId}: the Safe ${SAFE} holds ${held}, and the batch that approves it and seeds week ${week} ` +
      "succeeds when simulated as the Safe"
    );
  };

  it("writes the Safe's batch file and prints its steps once the Safe holds the drop, whatever it has approved", async () => {
    const chains = chainsWith();
    const run = verify(chains, [1]);
    await run.done;
    assert.ok(run.logged.includes(ready(1)));
    assert.ok(askedAboutFunds(chains));
    assert.deepEqual(
      run.written.map(({ path }) => path),
      [".cache/safe-ethereum-2026-11.json"]
    );
    // the approval of exactly the drop to the MerkleRedeem, then the seeding
    assert.deepEqual(
      JSON.parse(run.written[0].contents).transactions.map(({ to, contractInputsValues }) => [
        to,
        contractInputsValues,
      ]),
      [
        [
          utils.getAddress(CHAINS[0].token),
          { _spender: utils.getAddress(CHAINS[0].merkleRedeem), _amount: "2754101425474972269659722" },
        ],
        [
          utils.getAddress(CHAINS[0].merkleRedeem),
          { _week: "69", _merkleRoot: snapshots[1].merkleTree.root, _totalAllocation: "2754101425474972269659722" },
        ],
      ]
    );
    assert.ok(run.logged.includes("Execution Steps:"));
    assert.ok(run.logged.some((line) => line.startsWith("           safeTxHash:   0x")));
    assert.ok(!run.logged.some((line) => line.includes("module")));
    // and both chains' files at once, the same whatever the Safe had approved before: a wei, or all there is
    const both = verify(chainsWith());
    await both.done;
    assert.deepEqual(
      both.written.map(({ path }) => path),
      [".cache/safe-ethereum-2026-11.json", ".cache/safe-gnosis-2026-11.json"]
    );
    for (const approved of [1, constants.MaxUint256]) {
      const again = verify(chainsWith({ allowance: { 1: approved, 100: approved } }));
      await again.done;
      assert.deepEqual(again.written, both.written);
    }
  });

  it("stops, before writing or printing anything to sign, until the Safe can pay, and says what it lacks", async () => {
    const run = verify(chainsWith({ balance: { 1: drops[1].amount.sub(1) } }), [1]);
    await assert.rejects(run.done, (error) => {
      assert.equal(
        error.message,
        [
          "The files passed every check above, but a Safe can't seed yet:",
          `  Chain 1: the Safe ${SAFE} holds 2754101.425474972269659721 PNK, less than the ` +
            "2754101.425474972269659722 PNK that seeding week 69 takes.",
          "Fund it, and execute anything it sends itself first (a top-up's bridging on Ethereum and wrap on Gnosis), as",
          "each takes the next nonce of that chain's Safe.",
          "Then run verify-snapshot.js again. A chain's file can be verified alone, so one chain needn't wait for the other.",
        ].join("\n")
      );
      return true;
    });
    assert.deepEqual(run.written, []);
    assert.ok(!run.logged.includes("Execution Steps:"));
    assert.ok(!run.logged.some((line) => line.includes("✓ Chain 1: the Safe")));
  });

  it("writes no chain's batch file while one chain's Safe can't seed, and has a revert looked into", async () => {
    // Gnosis's Safe holds its drop, but its token refuses the transfer
    const refusing = () => {
      throw new Revert();
    };
    const run = verify(chainsWith({ token: { 100: { transferFrom: refusing } } }));
    await assert.rejects(run.done, (error) => {
      assert.equal(
        error.message,
        [
          "The files passed every check above, but a Safe can't seed yet:",
          `  Chain 100: seeding week 64 reverts when simulated as the Safe ${SAFE} (its batch gives no reason: the ` +
            "token refuses the approval or the transfer, or the MerkleRedeem the seeding): find out why before anyone " +
            "signs.",
          "Then run verify-snapshot.js again. A chain's file can be verified alone, so one chain needn't wait for the other.",
        ].join("\n")
      );
      return true;
    });
    // Ethereum's Safe could pay, but nothing is written or printed to sign until both can
    assert.ok(run.logged.includes(ready(1)));
    assert.deepEqual(run.written, []);
    assert.ok(!run.logged.includes("Execution Steps:"));
  });

  it("warns of a Safe's module and of its guard above its steps, without stopping", async () => {
    const module = "0x0DA0C3e52C977Ed3cBc641fF02DD271c3ED55aFe";
    const run = verify(chainsWith({ modules: { 100: [module] }, guard: { 1: module } }));
    await run.done;
    const warnings = [
      `  ⚠ Chain 1: the Safe ${SAFE} has a transaction guard, ${module}, which can refuse a seeding that succeeds ` +
        "when simulated",
      `  ⚠ Chain 100: the Safe ${SAFE} has 1 module(s), ${module}, which can make it send any transaction without ` +
        "its owners' signatures",
    ];
    assert.deepEqual(
      run.logged.filter((line) => /module|guard/.test(line)),
      warnings
    );
    assert.ok(run.logged.indexOf(warnings[1]) < run.logged.indexOf("Execution Steps:"));
    assert.equal(run.written.length, 2);
  });

  it("checks no funds when an account seeds, as today, and prints the account's steps only", async () => {
    // the accounts hold nothing, which the seeding page checks when they sign
    const chains = chainsWith({ safe: false, balance: { 1: 0, 100: 0 } });
    const run = verify(chains);
    await run.done;
    assert.ok(!askedAboutFunds(chains));
    assert.deepEqual(run.written, []);
    const seedings = chains.chains.map((chain) => ({
      ...chain,
      week: drops[chain.chainId].week,
      root: snapshots[chain.chainId].merkleTree.root,
      amount: drops[chain.chainId].amount,
      status: "unseeded",
      file: files[chain.chainId],
      seeder: { kind: "account" },
    }));
    assert.deepEqual(run.logged.slice(run.logged.indexOf("All checks passed. 2026-11:") + 1), [
      ...executionSteps(seedings, { period }),
    ]);
    assert.ok(run.logged.includes("      node sign.js .cache/snapshot-2026-11.json .cache/xdai-snapshot-2026-11.json"));
    assert.ok(!run.logged.some((line) => line.includes("the Safe")));
  });

  it("checks no funds for a week already seeded with the file's root, which has nothing left to sign", async () => {
    // the Safe holds nothing any more, having paid for it
    const chains = chainsWith({ seeded: [1], balance: { 1: 0 } });
    const run = verify(chains, [1]);
    await run.done;
    assert.ok(run.logged.includes("  ✓ week 69 is already seeded with this root"));
    assert.ok(!askedAboutFunds(chains));
    assert.deepEqual(run.written, []);
    assert.ok(!run.logged.includes("Execution Steps:"));
  });

  describe("report", () => {
    const passed = {
      1: { chainId: 1, network: "Ethereum", symbol: "PNK", week: 69, amount: "2754101.425474972269659722" },
      100: { chainId: 100, network: "Gnosis", symbol: "stPNK", week: 64, amount: "306011.269497219141073302" },
    };
    const bySafe = (chainId, changes = {}) => ({
      ...passed[chainId],
      period,
      seeded: false,
      seeder: "safe",
      threshold: 3,
      owners: 2,
      nonce: drops[chainId].nonce,
      builder: transactionBuilderLink(chainId === 1 ? "eth" : "gno", SAFE),
      warnings: 0,
      problem: null,
      missing: null,
      ...changes,
    });
    const hashOf = (run, name) =>
      run.logged
        .slice(run.logged.findIndex((line) => line.includes(`on ${name}, as the Safe`)))
        .find((line) => line.startsWith("           safeTxHash:"))
        .split(" ")
        .pop();

    it("has each drop, and the hash printed for each Safe's seeding", async () => {
      const run = verify(chainsWith({ guard: { 1: SAFE } }));
      assert.deepEqual(await run.done, {
        status: "passed",
        chains: [
          bySafe(1, { warnings: 1, safeTxHash: hashOf(run, "Ethereum") }),
          bySafe(100, { safeTxHash: hashOf(run, "Gnosis") }),
        ],
      });
    });

    it("has nothing of a Safe when an account seeds, and says which weeks are seeded", async () => {
      const { status, chains } = await verify(chainsWith({ safe: false, seeded: [1] })).done;
      assert.equal(status, "passed");
      assert.deepEqual(chains, [
        { ...passed[1], period, seeded: true, seeder: "account" },
        { ...passed[100], period, seeded: false, seeder: "account" },
      ]);
    });

    const reportOf = (options) =>
      verify(chainsWith(options)).done.then(
        () => assert.fail("it should have stopped"),
        (error) => error.report
      );

    it("tells a Safe that only lacks funds, with how much, and gives no hash to sign", async () => {
      assert.deepEqual(await reportOf({ balance: { 100: drops[100].amount.sub(5) } }), {
        status: "unfunded",
        chains: [bySafe(1), bySafe(100, { problem: "funds", missing: "0.000000000000000005" })],
      });
    });

    it("is of a blocked seeding as soon as one would fail for anything else, funds missing or not", async () => {
      const refusing = () => {
        throw new Revert();
      };
      const report = await reportOf({ balance: { 1: 0 }, token: { 100: { transferFrom: refusing } } });
      assert.equal(report.status, "blocked");
      assert.deepEqual(
        report.chains.map(({ problem }) => problem),
        ["funds", "reverts"]
      );
    });

    it("is written whether a Safe can seed or not, but never for files that don't pass, a stale one included", async () => {
      const dir = mkdtempSync(join(tmpdir(), "report-"));
      const path = join(dir, "report.json");
      const written = () => JSON.parse(readFileSync(path, "utf8"));
      try {
        const passing = await writingReport(path, () => verify(chainsWith()).done);
        assert.equal(passing.status, "passed");
        assert.deepEqual(written(), passing);
        const unfunded = () => verify(chainsWith({ balance: { 1: 0 } })).done;
        await assert.rejects(writingReport(path, unfunded), /a Safe can't seed yet/);
        assert.equal(written().status, "unfunded");
        // without a path, the outcome is the same and nothing is written
        writeFileSync(path, "stale");
        await assert.rejects(writingReport(undefined, unfunded), /a Safe can't seed yet/);
        assert.equal(readFileSync(path, "utf8"), "stale");
        await assert.rejects(
          writingReport(path, async () => {
            throw new Error("wrong file");
          }),
          /wrong file/
        );
        assert.throws(written, /ENOENT/);
      } finally {
        rmSync(dir, { recursive: true });
      }
    });

    it("isn't given for files that don't pass", async () => {
      const chains = chainsWith();
      chains.chains[1].owner = CHAINS[1].owner;
      const failed = verify(chains).done;
      await assert.rejects(failed, (error) => error.name === "InvariantError" && error.report === undefined);
    });
  });
});
