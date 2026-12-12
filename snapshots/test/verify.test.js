import assert from "assert/strict";
import { describe, it } from "node:test";
import { BigNumber, utils } from "ethers";
import { CHAINS } from "../src/config.js";
import { executionSteps } from "../src/seeding.js";
import { verifySnapshots } from "../src/verify.js";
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
   * holds each chain's drop and has approved exactly that, or by the accounts in config.js, as today, if `safe` is
   * false. By chain ID, `balance` and `allowance` change what the owner holds and has approved, `token` replaces
   * functions of the chain's token, and `seeded` lists the chains whose week already holds the file's root.
   */
  const chainsWith = ({ safe = true, balance = {}, allowance = {}, token = {}, seeded = [] } = {}) => {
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
        allowances: { [owner]: { [utils.getAddress(chain.merkleRedeem)]: allowance[chainId] ?? amount } },
        functions: token[chainId],
      });
      if (safe) fakeSafe(provider, SAFE, { threshold: 3, owners, nonce });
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

  // whether anything asked a chain what pays for its seeding: its token, or an eth_call from anyone
  const askedAboutFunds = ({ chains, providers }) =>
    chains.some(
      ({ chainId, token }) =>
        providers[chainId].calls.some(({ to }) => to.toLowerCase() === token.toLowerCase()) ||
        providers[chainId].sent.some(([, [transaction]]) => transaction.from !== undefined)
    );
  const ready = (chainId, approved) => {
    const { week, amount } = drops[chainId];
    const held = `${utils.formatEther(amount)} ${chainId === 1 ? "PNK" : "stPNK"}`;
    return (
      `  ✓ Chain ${chainId}: the Safe ${SAFE} holds ${held} and has approved ${approved ?? held}, and seeding week ` +
      `${week} succeeds when simulated from it`
    );
  };

  it("writes the Safe's batch file and prints its steps once the Safe holds and has approved the drop", async () => {
    const chains = chainsWith();
    const run = verify(chains, [1]);
    await run.done;
    assert.ok(run.logged.includes(ready(1)));
    assert.deepEqual(
      run.written.map(({ path }) => path),
      [".cache/safe-ethereum-2026-11.json"]
    );
    const [{ contractInputsValues }] = JSON.parse(run.written[0].contents).transactions;
    assert.deepEqual(contractInputsValues, {
      _week: "69",
      _merkleRoot: snapshots[1].merkleTree.root,
      _totalAllocation: "2754101425474972269659722",
    });
    assert.ok(run.logged.includes("Execution Steps:"));
    assert.ok(run.logged.some((line) => line.startsWith("           safeTxHash:   0x")));
    // and both chains' files at once
    const both = verify(chainsWith());
    await both.done;
    assert.deepEqual(
      both.written.map(({ path }) => path),
      [".cache/safe-ethereum-2026-11.json", ".cache/safe-gnosis-2026-11.json"]
    );
  });

  it("stops, before writing or printing anything to sign, until the Safe can pay, and says what it lacks", async () => {
    const run = verify(chainsWith({ allowance: { 1: drops[1].amount.sub(1) } }), [1]);
    await assert.rejects(run.done, (error) => {
      assert.equal(
        error.message,
        [
          "The files passed every check above, but a Safe can't seed yet:",
          `  Chain 1: the Safe ${SAFE} has approved 2754101.425474972269659721 PNK to MerkleRedeem ` +
            `${CHAINS[0].merkleRedeem}, less than the 2754101.425474972269659722 PNK that seeding week 69 takes.`,
          "Fund it, and execute anything it sends itself first (a top-up's bridging on Ethereum and wrap on Gnosis, or a",
          "new approval), as each takes the next nonce of that chain's Safe.",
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
    // Gnosis's Safe holds and has approved its drop, but its token refuses the transfer
    const refusing = () => {
      throw new Revert();
    };
    const run = verify(chainsWith({ token: { 100: { transferFrom: refusing } } }));
    await assert.rejects(run.done, (error) => {
      assert.equal(
        error.message,
        [
          "The files passed every check above, but a Safe can't seed yet:",
          `  Chain 100: seeding week 64 reverts when simulated from the Safe ${SAFE} (execution reverted): find out ` +
            "why before anyone signs.",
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

  it("checks no funds when an account seeds, as today, and prints the account's steps only", async () => {
    // the accounts hold nothing, which the seeding page checks when they sign
    const chains = chainsWith({ safe: false, balance: { 1: 0, 100: 0 }, allowance: { 1: 0, 100: 0 } });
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
});
