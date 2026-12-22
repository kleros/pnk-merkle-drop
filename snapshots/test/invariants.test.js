import assert from "assert/strict";
import { describe, it } from "node:test";
import { BigNumber, constants, utils } from "ethers";
import { CHAINS, KIP_86_EXCLUDED_ADDRESSES } from "../src/config.js";
import {
  InvariantError,
  assertClaimableOnChain,
  assertDropSplit,
  assertPinnedBlock,
  assertReward,
  assertSeeder,
  assertSeedingWeek,
  assertSnapshotIntegrity,
  assertStakesAsPublished,
  claimLeaf,
  safeReadinessReport,
  safeSeedingReadiness,
  safeWarnings,
  scheduledTarget,
  verifyMerkleProof,
} from "../src/invariants.js";
import { periodDates } from "../src/period.js";
import { MULTI_SEND_CALL_ONLY as MULTI_SEND_ADDRESS, safeTransaction } from "../src/safe.js";
import { safeSeedingCalls } from "../src/seeding.js";
import {
  FakeChain,
  GUARD_STORAGE_SLOT,
  MULTI_SEND_CALL_ONLY,
  Revert,
  RpcFailure,
  failedAs,
  fakeMerkleRedeem,
  fakeSafe,
  fakeToken,
  revertWith,
  withoutRetryDelays,
} from "./support/fake-chain.js";
import { buildSnapshot } from "./support/snapshot.js";

const wei = (value) => BigNumber.from(value);
// a BigNumber as it reads in an uploaded snapshot
const json = (value) => JSON.parse(JSON.stringify(wei(value)));

const violates = (pattern) => (error) => error instanceof InvariantError && pattern.test(error.message);

const startDate = new Date("2026-09-01T00:00:00.000Z");
const endDate = new Date("2026-10-01T00:00:00.000Z");
const endBlock = 26093737;
const adjustedSupply = wei("754579065710379852839143679");
const droppedAmount = wei("3119959493871731907175751");
const jurors = Array.from({ length: 9 }, (_, i) =>
  utils.getAddress(utils.hexZeroPad(utils.hexlify(0x1000 + i * 7919), 20))
);
const stakesOf = (addresses) =>
  Object.fromEntries(
    addresses.map((address, i) => [
      address,
      wei(10)
        .pow(18)
        .mul(1000 + i * 3571),
    ])
  );

const snapshotOf = (addresses = jurors) =>
  buildSnapshot({
    stakes: stakesOf(addresses),
    droppedAmount,
    startDate,
    endDate,
    blockHeight: endBlock,
    adjustedSupply,
  });
const options = {
  chainId: 1,
  startDate,
  endDate,
  endBlock,
  adjustedSupply,
  excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
};
const check = (snapshot, overrides = {}) => assertSnapshotIntegrity(snapshot, { ...options, ...overrides });

describe("snapshot integrity", () => {
  it("accepts a snapshot built the way createSnapshot builds them", () => {
    const { claims, dust } = check(snapshotOf());
    assert.equal(claims, jurors.length);
    assert.ok(dust.lt(jurors.length));
  });

  it("stops on a claim that isn't its pro-rata share of the drop", () => {
    const snapshot = snapshotOf();
    const claim = snapshot.merkleTree.claims[jurors[0]];
    claim.value = json(wei(claim.value).add(1));
    assert.throws(() => check(snapshot), violates(/pro-rata share/));
  });

  it("stops when the drop or the total stake doesn't match the claims", () => {
    const moreDropped = snapshotOf();
    moreDropped.droppedAmount = json(droppedAmount.add(1000000));
    assert.throws(() => check(moreDropped), violates(/pro-rata share/));
    const moreStaked = snapshotOf();
    moreStaked.averageTotalStaked = json(wei(moreStaked.averageTotalStaked).mul(2));
    assert.throws(() => check(moreStaked), violates(/pro-rata share|average stakes add up/));
  });

  it("stops on a node that isn't the claim's leaf", () => {
    const snapshot = snapshotOf();
    snapshot.merkleTree.claims[jurors[0]].node = snapshot.merkleTree.claims[jurors[1]].node;
    assert.throws(() => check(snapshot), violates(/node is not keccak256/));
  });

  it("stops on a proof MerkleRedeem would reject", () => {
    const altered = snapshotOf();
    const proof = altered.merkleTree.claims[jurors[2]].proof;
    proof[0] = `0x${proof[0].slice(2, 65)}${proof[0][65] === "0" ? "1" : "0"}`;
    assert.throws(() => check(altered), violates(/does not verify against root/));

    const truncated = snapshotOf();
    truncated.merkleTree.claims[jurors[2]].proof.pop();
    assert.throws(() => check(truncated), violates(/does not verify against root/));

    const otherRoot = snapshotOf();
    otherRoot.merkleTree.root = utils.keccak256(otherRoot.merkleTree.root);
    assert.throws(() => check(otherRoot), violates(/does not verify against root/));
  });

  it("stops on a claim slipped in with another claim's proof", () => {
    const snapshot = snapshotOf();
    const intruder = utils.getAddress(utils.hexZeroPad("0xbad", 20));
    const original = snapshot.merkleTree.claims[jurors[0]];
    // its amount is a valid share and its node a valid leaf, but no proof can tie it to the root
    snapshot.merkleTree.claims[intruder] = {
      ...original,
      node: claimLeaf(intruder, wei(original.value)),
    };
    assert.throws(() => check(snapshot), violates(new RegExp(`${intruder}'s proof does not verify`)));
  });

  it("stops when the root commits to claims the snapshot doesn't list", () => {
    const missing = snapshotOf();
    delete missing.merkleTree.claims[jurors[4]];
    assert.throws(() => check(missing), violates(/does not commit to exactly/));

    const wider = snapshotOf();
    wider.merkleTree.width += 1;
    assert.throws(() => check(wider), violates(/does not commit to exactly/));
  });

  it("stops when the claims don't add up to totalClaimable", () => {
    const snapshot = snapshotOf();
    snapshot.totalClaimable = json(wei(snapshot.totalClaimable).add(1));
    assert.throws(() => check(snapshot), violates(/totalClaimable/));
  });

  it("stops on a claim for a KIP-86 address", () => {
    const cooperative = utils.getAddress(KIP_86_EXCLUDED_ADDRESSES[4]);
    assert.throws(() => check(snapshotOf([...jurors, cooperative])), violates(/KIP-86 excluded address/));
  });

  it("stops on a claim the Court frontend can't find, or for the zero address", () => {
    const lowercase = snapshotOf();
    const claims = lowercase.merkleTree.claims;
    claims[jurors[3].toLowerCase()] = claims[jurors[3]];
    delete claims[jurors[3]];
    assert.throws(() => check(lowercase), violates(/not a checksummed, non-zero address/));

    assert.throws(
      () => check(snapshotOf([...jurors, constants.AddressZero])),
      violates(/not a checksummed, non-zero address/)
    );
  });

  it("stops on a snapshot of another period, block or supply", () => {
    const snapshot = snapshotOf();
    assert.throws(() => check(snapshot, { startDate: new Date("2026-08-01T00:00:00.000Z") }), violates(/covers/));
    assert.throws(() => check(snapshot, { endDate: new Date("2026-11-01T00:00:00.000Z") }), violates(/covers/));
    assert.throws(() => check(snapshot, { endBlock: endBlock + 1 }), violates(/read up to block/));
    assert.throws(() => check(snapshot, { adjustedSupply: adjustedSupply.add(1) }), violates(/adjusted supply/));
  });

  it("stops on an empty or malformed snapshot", () => {
    const empty = snapshotOf();
    empty.merkleTree.claims = {};
    assert.throws(() => check(empty), violates(/has no claims/));
    const noRoot = snapshotOf();
    noRoot.merkleTree.root = "0x";
    assert.throws(() => check(noRoot), violates(/no valid merkle tree/));
    const nothingDropped = buildSnapshot({
      stakes: stakesOf(jurors),
      droppedAmount: wei(0),
      startDate,
      endDate,
      blockHeight: endBlock,
      adjustedSupply,
    });
    assert.throws(() => check(nothingDropped), violates(/drops 0 wei/));
  });
});

describe("reward", () => {
  // the September 2026 run
  const september = {
    period: "2026-09",
    totalSupply: wei("915528222079312772774086827"),
    cooperativePNK: wei("160949156368932919934943148"),
    adjustedSupply,
    totalPNKStaked: wei("318677498394732788487783457"),
    lastamount: wei("3720848084298438935337425"),
    target: wei(354000000),
    fullReward: wei("3466621659857479896861946"),
  };

  it("accepts the September 2026 run", () => {
    assertReward(september);
  });

  it("stops on a target that isn't the one scheduled for the period", () => {
    assert.throws(() => assertReward({ ...september, target: wei(352000000) }), violates(/schedule sets 354000000/));
  });

  it("stops when the exclusions or the stake don't fit in the supply", () => {
    const { totalSupply } = september;
    assert.throws(
      () => assertReward({ ...september, cooperativePNK: totalSupply, adjustedSupply: wei(0) }),
      violates(/not less than the total supply/)
    );
    assert.throws(
      () => assertReward({ ...september, adjustedSupply: adjustedSupply.sub(1) }),
      violates(/is not the total supply/)
    );
    assert.throws(() => assertReward({ ...september, totalPNKStaked: adjustedSupply }), violates(/not a share/));
    assert.throws(() => assertReward({ ...september, totalPNKStaked: wei(0) }), violates(/not a share/));
  });

  it("stops on a reward the formula can't give", () => {
    const { lastamount } = september;
    const ceiling = lastamount.mul(1354000000).div(1000000000);
    assertReward({ ...september, fullReward: ceiling });
    assert.throws(
      () => assertReward({ ...september, fullReward: ceiling.add(1) }),
      violates(/outside what the formula/)
    );
    assert.throws(() => assertReward({ ...september, fullReward: wei(0) }), violates(/outside what the formula/));
  });

  it("schedules a target of 33% for 2025-09, 0.2 points more each period, up to 50%", () => {
    const expected = {
      "2025-09": 330000000,
      "2025-12": 336000000,
      "2026-08": 352000000,
      "2026-09": 354000000,
      "2032-10": 500000000,
      "2032-11": 500000000,
      "2040-01": 500000000,
    };
    for (const [period, target] of Object.entries(expected)) assert.equal(scheduledTarget(period).toNumber(), target);
    for (const period of ["2025-08", "2026-13", "26-09", "2026-9"]) {
      assert.throws(() => scheduledTarget(period), InvariantError, period);
    }
  });

  it("agrees with the floating-point target the run computes, for every period", () => {
    // the target the run takes from periodDates, so the check can't stop a correct run in some later month
    const later = new Date(Date.UTC(2100, 0, 1));
    for (let periods = 0; periods < 300; periods++) {
      const period = new Date(Date.UTC(2025, 8 + periods, 1)).toISOString().slice(0, 7);
      assert.equal(scheduledTarget(period).toString(), periodDates(period, later).target.toString(), period);
    }
  });
});

describe("stake", () => {
  // the August 2026 snapshots, whose stakes the September 2026 reward used
  const published = [
    {
      chainId: 1,
      droppedAmount: wei("3348763275868595041803683"),
      averageTotalStaked: wei("278744141653280234976278729"),
    },
    {
      chainId: 100,
      droppedAmount: wei("372084808429843893533742"),
      averageTotalStaked: wei("39933356741452553511504728"),
    },
  ];
  const stakes = [
    { chainId: 100, averageTotalStaked: wei("39933356741452553511504728") },
    { chainId: 1, averageTotalStaked: wei("278744141653280234976278729") },
  ];

  it("accepts each chain's stake as its published snapshot records it", () => {
    assertStakesAsPublished({ period: "2026-08", stakes, published });
  });

  it("stops on a chain whose stake reads a wei off the published one", () => {
    for (const delta of [1, -1]) {
      const off = [stakes[0], { ...stakes[1], averageTotalStaked: stakes[1].averageTotalStaked.add(delta) }];
      assert.throws(
        () => assertStakesAsPublished({ period: "2026-08", stakes: off, published }),
        violates(/Chain 1: the 2026-08 average stake reads .* but its published snapshot records/),
        `a stake ${delta} wei off`
      );
    }
  });

  it("stops on a chain without a published snapshot", () => {
    assert.throws(
      () => assertStakesAsPublished({ period: "2026-08", stakes, published: [published[0]] }),
      violates(/Chain 100 has no published 2026-08 snapshot/)
    );
  });
});

describe("drop split", () => {
  const [mainnet, gnosis] = CHAINS;
  const fullReward = wei("3466621659857479896861946");
  const drops = [
    { chainId: 1, pnkDropRatio: mainnet.pnkDropRatio, droppedAmount: wei("3119959493871731907175751") },
    { chainId: 100, pnkDropRatio: gnosis.pnkDropRatio, droppedAmount: wei("346662165985747989686194") },
  ];

  it("accepts each chain dropping its share of the reward", () => {
    assertDropSplit({ fullReward, drops });
  });

  it("stops when the ratios don't add up to the whole reward", () => {
    const short = [drops[0], { ...drops[1], pnkDropRatio: gnosis.pnkDropRatio.sub(1) }];
    assert.throws(() => assertDropSplit({ fullReward, drops: short }), violates(/add up to 999999999/));
  });

  it("stops on a chain dropping more or less than its share", () => {
    for (const delta of [1, -1]) {
      const off = [drops[0], { ...drops[1], droppedAmount: drops[1].droppedAmount.add(delta) }];
      assert.throws(
        () => assertDropSplit({ fullReward, drops: off }),
        violates(/its share of the reward/),
        `a drop ${delta} wei off its share`
      );
    }
  });
});

describe("pinned block", () => {
  // a block every 12 seconds: block 100 is the first at 1200
  const chain = new FakeChain({ timestampOf: (number) => number * 12 });
  const date = new Date(1200 * 1000);

  it("accepts the last block before the date", async () => {
    await assertPinnedBlock({ provider: chain, chainId: 1, blockTag: 99, date });
  });

  it("stops on any other block", async () => {
    for (const blockTag of [98, 100]) {
      await assert.rejects(
        assertPinnedBlock({ provider: chain, chainId: 1, blockTag, date }),
        violates(/is not the last one before/)
      );
    }
  });
});

describe("seeding", () => {
  const [mainnet] = CHAINS;
  const rootA = utils.keccak256("0xaa");
  const rootB = utils.keccak256("0xbb");
  const week = 67;

  const merkleRedeem = (roots, token = mainnet.token) => {
    const chain = new FakeChain();
    fakeMerkleRedeem(chain, mainnet.merkleRedeem, { token, roots });
    return chain;
  };
  const seeding = (provider, root = rootA) =>
    assertSeedingWeek({
      provider,
      chainId: 1,
      merkleRedeem: mainnet.merkleRedeem,
      token: mainnet.token,
      week,
      root,
    });

  it("accepts the week right after the last seeded one", async () => {
    assert.equal(await seeding(merkleRedeem({ 66: rootB })), "unseeded");
  });

  it("reports a week already seeded with this exact root", async () => {
    assert.equal(await seeding(merkleRedeem({ 66: rootB, 67: rootA })), "seeded");
  });

  it("stops on a week seeded with another root", async () => {
    await assert.rejects(
      seeding(merkleRedeem({ 66: rootB, 67: rootB })),
      violates(/week 67 is already seeded with root 0x[0-9a-f]{64}, but this run generated/)
    );
  });

  it("stops when the previous week isn't seeded", async () => {
    await assert.rejects(seeding(merkleRedeem({ 65: rootB })), violates(/week 66 has no root/));
  });

  it("stops when MerkleRedeem distributes another token", async () => {
    await assert.rejects(seeding(merkleRedeem({ 66: rootB }, CHAINS[1].token)), violates(/distributes/));
  });

  it("stops on a root an earlier week already holds, even when this week holds it too, in capitals or not", async () => {
    const twice = (earlier, root = rootA) =>
      violates(
        new RegExp(
          `week ${earlier} of MerkleRedeem ${mainnet.merkleRedeem} is already seeded with root ${root}: ` +
            "seeded again, it would pay its claims twice"
        )
      );
    // the first week, one in between, and the previous one
    for (const earlier of [0, 12, 66]) {
      await assert.rejects(seeding(merkleRedeem({ 66: rootB, [earlier]: rootA })), twice(earlier), `week ${earlier}`);
    }
    await assert.rejects(seeding(merkleRedeem({ 12: rootA, 66: rootB, 67: rootA })), twice(12));
    const upper = `0x${rootA.slice(2).toUpperCase()}`;
    await assert.rejects(seeding(merkleRedeem({ 12: rootA, 66: rootB }), upper), twice(12, upper));
  });

  it("still accepts the week, or reports it seeded with this root, when every earlier week holds another root", async () => {
    const earlier = Object.fromEntries([...Array(week).keys()].map((n) => [n, utils.keccak256(utils.hexlify(n + 1))]));
    assert.equal(await seeding(merkleRedeem(earlier)), "unseeded");
    assert.equal(await seeding(merkleRedeem({ ...earlier, [week]: rootA })), "seeded");
  });
});

describe("a Safe's seeding", () => {
  const [mainnet] = CHAINS;
  const SAFE = "0x86eAD908FB5d6F900ff109C9e26f79300f99271A";
  const merkleRedeem = utils.getAddress(mainnet.merkleRedeem);
  // the November 2026 drop on Ethereum, seeded as week 69
  const week = 69;
  const root = "0xac9372b1dbac9641b364f1ffacc074e9cc791489ac66fdfac70fefb007fbf1d1";
  const amount = wei("2754101425474972269659722");
  const previous = { 68: utils.keccak256("0xbb") };
  const safeInterface = new utils.Interface([
    "function simulateAndRevert(address targetContract, bytes calldataPayload)",
  ]);
  // what a Safe's simulateAndRevert reverts with: whether the delegatecall succeeded, then what it returned
  const outcome = (success, returned = "0x") =>
    utils.hexConcat([
      utils.defaultAbiCoder.encode(["bool", "uint256"], [success, utils.hexDataLength(returned)]),
      returned,
    ]);

  /**
   * The chain right before the seeding: the Safe owns the MerkleRedeem and holds the drop, has approved nothing, and
   * week 68 is the last seeded, unless `balance`, `owner` or `roots` say otherwise. `token` replaces any of the
   * token's functions, `simulateAndRevert` the Safe's, and `sent` gets each JSON-RPC request.
   */
  const chainWith = ({ balance = amount, owner = SAFE, roots = previous, token, simulateAndRevert, sent } = {}) => {
    const chain = new FakeChain();
    fakeToken(chain, mainnet.token, { balances: { [SAFE]: balance }, functions: token });
    fakeMerkleRedeem(chain, merkleRedeem, { token: mainnet.token, owner, roots });
    const safe = fakeSafe(chain, SAFE, { threshold: 3, owners: [SAFE], nonce: 110 });
    if (simulateAndRevert)
      chain.contracts.get(safe.address.toLowerCase()).functions.simulateAndRevert = simulateAndRevert;
    const send = chain.send.bind(chain);
    chain.send = (...request) => {
      sent?.push(request);
      return send(...request);
    };
    return chain;
  };
  const readiness = (provider) =>
    safeSeedingReadiness({ provider, chainId: 1, token: mainnet.token, merkleRedeem, safe: SAFE, week, root, amount });
  const reverts = (reason) => `Chain 1: seeding week 69 reverts when simulated as the Safe ${SAFE} (${reason})`;
  const noReason =
    "its batch gives no reason: the token refuses the approval or the transfer, or the MerkleRedeem the seeding";
  const unread = (got) =>
    `Chain 1: the Safe ${SAFE} ${got} when asked to simulate seeding week 69, which doesn't say whether the ` +
    "seeding would succeed";

  it("is ready when the Safe holds the drop, and the batch that approves and seeds it succeeds, simulated as the Safe", async () => {
    const sent = [];
    const { balance, problem, kind } = await readiness(chainWith({ sent }));
    assert.equal(problem, null);
    assert.equal(kind, null);
    assert.ok(balance.eq(amount));
    // The Safe is asked to simulate the very transaction its owners sign, on the latest state: a delegatecall to
    // MultiSendCallOnly with the batch, whose approval is all the seeding has to go by.
    const batch = safeTransaction(safeSeedingCalls({ token: mainnet.token, merkleRedeem, week, root, amount }));
    assert.equal(batch.to, MULTI_SEND_ADDRESS);
    const data = safeInterface.encodeFunctionData("simulateAndRevert", [batch.to, batch.data]);
    assert.deepEqual(sent, [["eth_call", [{ to: SAFE, data }, "latest"]]]);
  });

  it("says how much the Safe holds when it is less than the drop", async () => {
    const { balance, problem, kind } = await readiness(chainWith({ balance: amount.sub(1) }));
    assert.ok(balance.eq(amount.sub(1)));
    assert.equal(
      problem,
      `Chain 1: the Safe ${SAFE} holds 2754101.425474972269659721 PNK, less than the 2754101.425474972269659722 ` +
        "PNK that seeding week 69 takes"
    );
    assert.equal(kind, "funds");
  });

  it("isn't ready when a call of the batch reverts, simulated once, with the reason if the Safe passes one on", async () => {
    // seeded in the meantime, as by someone executing a seeding signed earlier
    const sent = [];
    const seeded = await readiness(chainWith({ roots: { ...previous, 69: root }, sent }));
    assert.equal(seeded.problem, reverts(noReason));
    assert.equal(seeded.kind, "reverts");
    assert.equal(sent.length, 1);
    const reverting = () => {
      throw new Revert();
    };
    // a token that refuses the approval, or the transfer, by reverting or by answering false; a MerkleRedeem the
    // Safe doesn't own; and an approval of less than the drop, were the batch to make one
    const refused = [
      { token: { approve: reverting } },
      { token: { transferFrom: reverting } },
      { token: { transferFrom: () => false } },
      { owner: mainnet.owner },
      { token: { approve: () => true } },
    ];
    for (const chain of refused) assert.equal((await readiness(chainWith(chain))).problem, reverts(noReason));
    // MultiSendCallOnly gives no reason, but what the Safe passes on of another delegatecall's is given
    const explained = () => {
      throw new Revert(outcome(false, revertWith("GS000").data));
    };
    assert.equal((await readiness(chainWith({ simulateAndRevert: explained }))).problem, reverts("GS000"));
    // and anything else it passes on, as it is
    const panicked = () => {
      throw new Revert(outcome(false, "0x4e487b710000000000000000000000000000000000000000000000000000000000000011"));
    };
    assert.equal(
      (await readiness(chainWith({ simulateAndRevert: panicked }))).problem,
      reverts("with 0x4e487b710000000000000000000000000000000000000000000000000000000000000011")
    );
  });

  it("isn't ready when the Safe's answer doesn't say how the simulation went", async () => {
    const answers = [
      // a contract that returns where a Safe reverts
      [() => [], "returns 0x"],
      // one without simulateAndRevert, which reverts with nothing, or with a reason of its own
      [
        () => {
          throw new Revert();
        },
        "reverts with 0x (execution reverted)",
      ],
      [
        () => {
          throw revertWith("no such method");
        },
        `reverts with ${revertWith("no such method").data} (execution reverted)`,
      ],
      // neither true nor false, or a length that isn't that of what follows
      [
        () => {
          throw new Revert(utils.defaultAbiCoder.encode(["uint256", "uint256"], [2, 0]));
        },
        `reverts with ${utils.defaultAbiCoder.encode(["uint256", "uint256"], [2, 0])} (execution reverted)`,
      ],
      [
        () => {
          throw new Revert(utils.defaultAbiCoder.encode(["bool", "uint256"], [true, 32]));
        },
        `reverts with ${utils.defaultAbiCoder.encode(["bool", "uint256"], [true, 32])} (execution reverted)`,
      ],
    ];
    for (const [simulateAndRevert, got] of answers) {
      const { problem, kind } = await readiness(chainWith({ simulateAndRevert }));
      assert.equal(problem, unread(got));
      assert.equal(kind, "answer");
    }
    // a node that says the call reverted without passing on its data
    const chain = chainWith();
    chain.revertAnswer = () => ({ code: -32000, message: "execution reverted" });
    assert.equal((await readiness(chain)).problem, unread("reverts with no data (execution reverted)"));
  });

  it("reads the simulation from the node's answer, however the node words it and ethers passes it on", async () => {
    const answered = (revertAnswer, transport, chain = {}) => {
      const sent = [];
      const provider = chainWith({ ...chain, sent });
      if (revertAnswer) provider.revertAnswer = revertAnswer;
      if (transport) provider.failedAs = transport;
      return { sent, problem: readiness(provider).then((result) => result.problem) };
    };
    // The Safe's revert is answered once, and known by its code alone, or by its message. Over HTTP 200, as from
    // the RPCs the runs use, or another status, or a WebSocket.
    const cases = [
      [(data) => ({ code: 3, message: "VM execution error.", data }), undefined],
      [(data) => ({ code: -32000, message: "execution reverted", data }), undefined],
      [undefined, failedAs.http500],
      [undefined, failedAs.webSocket],
    ];
    for (const [revertAnswer, transport] of cases) {
      const ready = answered(revertAnswer, transport);
      assert.equal(await ready.problem, null);
      assert.equal(ready.sent.length, 1);
      const seeded = answered(revertAnswer, transport, { roots: { ...previous, 69: root } });
      assert.equal(await seeded.problem, reverts(noReason));
    }
    // any other answer is the RPC failing, tried again, then thrown
    for (const transport of [failedAs.http200, failedAs.http500, failedAs.webSocket]) {
      await withoutRetryDelays(async () => {
        const { sent, problem } = answered(() => ({ code: -32603, message: "internal error" }), transport);
        await assert.rejects(problem);
        assert.equal(sent.length, 4);
      });
    }
  });

  it("throws only when the RPC keeps failing, once it has tried again", async () => {
    let attempts = 0;
    const failing = () => {
      attempts += 1;
      throw new RpcFailure();
    };
    await withoutRetryDelays(() =>
      assert.rejects(readiness(chainWith({ token: { transferFrom: failing } })), /503 Service Unavailable/)
    );
    assert.equal(attempts, 4);
    await withoutRetryDelays(() =>
      assert.rejects(readiness(chainWith({ token: { balanceOf: failing } })), /503 Service Unavailable/)
    );
  });

  // what cli.js and verify-snapshot.js check and print, of a week the Safe seeds unless `seeder` and `status` say
  const safe = { kind: "safe", threshold: 3, owners: [SAFE], nonce: 110, modules: [] };
  const report = (provider, { seeder = safe, status = "unseeded" } = {}) =>
    safeReadinessReport({ provider, chain: { ...mainnet, owner: SAFE }, seeder, status, week, root, amount });

  it("is checked only when a Safe seeds a week that isn't seeded yet", async () => {
    // an account, which the seeding page checks itself, or a week seeded already: nothing is asked of the chain
    const sent = [];
    const chain = chainWith({ sent });
    assert.equal(await report(chain, { seeder: { kind: "account" } }), null);
    assert.equal(await report(chain, { status: "seeded" }), null);
    assert.deepEqual(chain.calls, []);
    assert.deepEqual(sent, []);
  });

  it("prints a ✓ with what the Safe holds, whatever it holds beyond the drop", async () => {
    assert.deepEqual(await report(chainWith()), {
      balance: amount,
      problem: null,
      kind: null,
      line:
        `  ✓ Chain 1: the Safe ${SAFE} holds 2754101.425474972269659722 PNK, and the batch that approves it and ` +
        "seeds week 69 succeeds when simulated as the Safe",
    });
    assert.match(
      (await report(chainWith({ balance: amount.mul(12) }))).line,
      /holds 33049217\.105699667235916664 PNK,/
    );
  });

  it("prints a ⚠ with what keeps the Safe from seeding rather than failing, and to find out why for a revert", async () => {
    const short = await report(chainWith({ balance: wei(0) }));
    assert.equal(short.kind, "funds");
    assert.equal(short.line, `  ⚠ ${short.problem}: verify-snapshot.js stops until that is fixed`);
    const reverting = await report(chainWith({ roots: { ...previous, 69: root } }));
    assert.equal(reverting.kind, "reverts");
    assert.equal(
      reverting.line,
      `  ⚠ ${reverting.problem}: find out why, as verify-snapshot.js stops until that is fixed`
    );
  });
});

describe("seeder", () => {
  const [mainnet] = CHAINS;
  const SAFE = "0x86eAD908FB5d6F900ff109C9e26f79300f99271A";
  const owners = [mainnet.owner, "0x0C120205a493ea0BBD71256073298ED2Ba629338"];
  const MODULE = "0x0DA0C3e52C977Ed3cBc641fF02DD271c3ED55aFe";
  // the chain's MerkleRedeem, owned by `owner`, the contract at `owner` if `safe` gives its functions, and
  // MultiSendCallOnly 1.4.1's code at its address unless `multiSendCode` gives another
  const chainWith = (owner, safe, multiSendCode = MULTI_SEND_CALL_ONLY.code) => {
    const chain = new FakeChain();
    chain.contract(mainnet.merkleRedeem, ["function owner() view returns (address)"], { owner: () => owner });
    if (multiSendCode) chain.setCode(MULTI_SEND_CALL_ONLY.address, multiSendCode);
    if (safe) {
      chain.contract(
        owner,
        [
          "function VERSION() view returns (string)",
          "function getThreshold() view returns (uint256)",
          "function getOwners() view returns (address[])",
          "function nonce() view returns (uint256)",
          "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
        ],
        safe
      );
    }
    return chain;
  };
  const seeder = (provider, owner) => assertSeeder({ provider, chainId: 1, merkleRedeem: mainnet.merkleRedeem, owner });
  const SENTINEL = "0x0000000000000000000000000000000000000001";
  const safe141 = {
    VERSION: () => "1.4.1",
    getThreshold: () => 2,
    getOwners: () => owners,
    nonce: () => 110,
    getModulesPaginated: () => [[], SENTINEL],
  };

  it("is the owner in config.js: an account without code, which seeds on the seeding page", async () => {
    assert.deepEqual(await seeder(chainWith(mainnet.owner), mainnet.owner), { kind: "account" });
    // whatever MultiSendCallOnly's address holds, which only a Safe's seeding goes through
    assert.deepEqual(await seeder(chainWith(mainnet.owner, undefined, null), mainnet.owner), { kind: "account" });
  });

  it("is a Safe 1.4.1 when the owner is one, with its owners, how many sign, its next nonce, modules and guard", async () => {
    assert.deepEqual(await seeder(chainWith(SAFE, safe141), SAFE), {
      kind: "safe",
      threshold: 2,
      owners,
      nonce: 110,
      modules: [],
      moreModules: false,
      guard: null,
    });
    // its modules are asked for from the start of the Safe's list, and a page that doesn't end the list says so
    let asked;
    const withModules = (next) => ({
      ...safe141,
      getModulesPaginated: ([start, pageSize]) => {
        asked = [start, pageSize.toNumber()];
        return [[MODULE], next];
      },
    });
    const one = await seeder(chainWith(SAFE, withModules(SENTINEL)), SAFE);
    assert.deepEqual([one.modules, one.moreModules], [[MODULE], false]);
    assert.deepEqual(asked, [SENTINEL, 10]);
    assert.equal((await seeder(chainWith(SAFE, withModules(MODULE)), SAFE)).moreModules, true);
    // its guard is read from the slot a Safe keeps it in
    const guarded = chainWith(SAFE, safe141);
    guarded.setStorageAt(SAFE, GUARD_STORAGE_SLOT, MODULE);
    assert.equal((await seeder(guarded, SAFE)).guard, MODULE);
  });

  it("warns of a Safe's modules, which need none of its owners' signatures, and of its guard", () => {
    const safe = { kind: "safe", threshold: 2, owners, nonce: 110, modules: [], moreModules: false, guard: null };
    assert.deepEqual(safeWarnings({ chainId: 1, owner: SAFE, seeder: safe }), []);
    assert.deepEqual(safeWarnings({ chainId: 1, owner: mainnet.owner, seeder: { kind: "account" } }), []);
    const modules = (count) =>
      `  ⚠ Chain 100: the Safe ${SAFE} has ${count} module(s), ${MODULE}, which can make it send any transaction ` +
      "without its owners' signatures";
    assert.deepEqual(safeWarnings({ chainId: 100, owner: SAFE, seeder: { ...safe, modules: [MODULE] } }), [
      modules("1"),
    ]);
    assert.deepEqual(
      safeWarnings({ chainId: 100, owner: SAFE, seeder: { ...safe, modules: [MODULE], moreModules: true } }),
      [modules("at least 1")]
    );
    assert.deepEqual(
      safeWarnings({ chainId: 100, owner: SAFE, seeder: { ...safe, modules: [MODULE], guard: MODULE } }),
      [
        modules("1"),
        `  ⚠ Chain 100: the Safe ${SAFE} has a transaction guard, ${MODULE}, which can refuse a seeding that succeeds ` +
          "when simulated",
      ]
    );
  });

  it("stops on a MerkleRedeem owned by anyone but the owner in config.js", async () => {
    await assert.rejects(
      seeder(chainWith(SAFE, safe141), mainnet.owner),
      violates(new RegExp(`is owned by ${SAFE}, not by ${mainnet.owner}, the owner in config.js`))
    );
  });

  it("stops on a Safe whose chain doesn't hold MultiSendCallOnly 1.4.1's code where its seeding delegatecalls", async () => {
    const other = /0x9641d764fc13c8B624c04430C7356C1C7C8102e2 doesn't hold MultiSendCallOnly 1\.4\.1's code/;
    // no code there, or other code, by a byte
    await assert.rejects(seeder(chainWith(SAFE, safe141, null), SAFE), violates(other));
    await assert.rejects(seeder(chainWith(SAFE, safe141, `${MULTI_SEND_CALL_ONLY.code}00`), SAFE), violates(other));
    await assert.rejects(
      seeder(chainWith(SAFE, safe141, MULTI_SEND_CALL_ONLY.code.replace(/.$/, "0")), SAFE),
      violates(other)
    );
  });

  it("stops on an owner with code that isn't a Safe 1.4.1, or whose version the RPC doesn't give", async () => {
    await assert.rejects(
      seeder(chainWith(SAFE, { ...safe141, VERSION: () => "1.3.0" }), SAFE),
      violates(/its VERSION\(\) is 1\.3\.0, while the seeding is only built for Safe 1\.4\.1/)
    );
    await withoutRetryDelays(async () => {
      // a contract without VERSION() reverts, and an RPC that keeps failing fails too: the message names both
      await assert.rejects(
        seeder(chainWith(SAFE, { nonce: () => 3 }), SAFE),
        violates(/VERSION\(\) failed \(.+\): it isn't a Safe, or the RPC failed/)
      );
      const failing = () => {
        throw new RpcFailure("429 Too Many Requests");
      };
      await assert.rejects(
        seeder(chainWith(SAFE, { ...safe141, VERSION: failing }), SAFE),
        violates(/VERSION\(\) failed \(429 Too Many Requests\): it isn't a Safe, or the RPC failed/)
      );
    });
  });
});

describe("claims checked by the deployed contract", () => {
  const [mainnet] = CHAINS;
  const week = 67;

  // MerkleRedeem.verifyClaim against the root in weekMerkleRoots' storage slot, which the run overrides
  const merkleRedeem = ({ rejecting } = {}) => {
    const chain = new FakeChain();
    const slotOf = (n) => utils.keccak256(utils.defaultAbiCoder.encode(["uint256", "uint256"], [n, 2]));
    chain.contract(
      mainnet.merkleRedeem,
      ["function verifyClaim(address, uint256, uint256, bytes32[]) view returns (bool)"],
      {
        verifyClaim: ([address, n, value, proof], { storage }) => {
          if (address === rejecting) throw new Revert();
          const root = storage[`${mainnet.merkleRedeem.toLowerCase()}:${slotOf(n)}`] ?? constants.HashZero;
          return verifyMerkleProof(proof, root, claimLeaf(address, value));
        },
      }
    );
    return chain;
  };
  const claimable = (provider, snapshot) =>
    assertClaimableOnChain({
      provider,
      chainId: 1,
      merkleRedeem: mainnet.merkleRedeem,
      week,
      snapshot,
      batchSize: 4,
    });

  it("accepts a snapshot whose every claim the contract verifies, in batches", async () => {
    assert.equal(await claimable(merkleRedeem(), snapshotOf()), jurors.length);
  });

  it("stops on a claim the contract rejects", async () => {
    const snapshot = snapshotOf();
    const claim = snapshot.merkleTree.claims[jurors[5]];
    claim.value = json(wei(claim.value).sub(1));
    await assert.rejects(claimable(merkleRedeem(), snapshot), violates(new RegExp(`rejects ${jurors[5]}'s claim`)));
  });

  it("stops on a claim whose check reverts", async () => {
    await assert.rejects(
      claimable(merkleRedeem({ rejecting: jurors[8] }), snapshotOf()),
      violates(new RegExp(`rejects ${jurors[8]}'s claim`))
    );
  });

  it("needs a JSON-RPC provider to override the contract's storage", async () => {
    const provider = merkleRedeem();
    provider.send = undefined;
    await assert.rejects(claimable(provider, snapshotOf()), violates(/needs a JSON-RPC provider/));
  });
});
