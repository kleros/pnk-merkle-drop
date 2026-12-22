import { BigNumber, Contract, constants, utils } from "ethers";
import { retry } from "./helpers/retry.js";
import { MULTI_SEND_CALL_ONLY, MULTI_SEND_CALL_ONLY_CODE_HASH, safeTransaction } from "./safe.js";
// the name of each chain's token, in what safeSeedingReadiness reports, and the calls it simulates
import { networkOf, safeSeedingCalls } from "./seeding.js";

/*
 * Invariants a run has to satisfy before anything leaves this machine. Each check re-derives what it
 * verifies independently of the code that produced it, or from another source: the merkle checks hash
 * with ethers rather than through @kleros/merkle-tree, the seeding checks ask the deployed contracts,
 * and the stake check holds a fresh reading of the subgraph against the published snapshots. A violation
 * throws an InvariantError, which stops the run before it uploads anything or prints the seeding
 * transactions.
 *
 * Seeding is what makes a mistake permanent: MerkleRedeem can't replace a week's root once set, and it
 * has no way to give tokens back, so PNK seeded against a root nobody can claim from stays locked in it.
 */

export class InvariantError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvariantError";
  }
}

function check(condition, message) {
  if (!condition) throw new InvariantError(message);
}

// The reward formula's fixed point: 1000000000 is 100%.
const ONE = BigNumber.from(1000000000);

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** keccak256(abi.encodePacked(address, uint256)), the leaf MerkleRedeem.verifyClaim hashes for a claim. */
export const claimLeaf = (address, value) => utils.solidityKeccak256(["address", "uint256"], [address, value]);

// OpenZeppelin 3.x's MerkleProof, which MerkleRedeem is compiled with, hashes each pair in ascending order.
// Both sides are lowercase 32-byte hex strings, so comparing them as strings compares them as numbers.
const hashPair = (a, b) => utils.keccak256(a <= b ? utils.concat([a, b]) : utils.concat([b, a]));

/** MerkleProof.verify, as MerkleRedeem runs it. */
export function verifyMerkleProof(proof, root, leaf) {
  const computed = proof.reduce((hash, element) => hashPair(hash, element.toLowerCase()), leaf.toLowerCase());
  return computed === root.toLowerCase();
}

/**
 * The root of the tree @kleros/merkle-tree builds over these leaves: sorted and deduplicated, hashed in
 * pairs, with an odd node out carried up to the next layer as it is.
 */
export function merkleRootOf(leaves) {
  // lowercase 32-byte hex strings, so comparing them as strings orders them as numbers, like Buffer.compare
  let layer = [...new Set(leaves.map((leaf) => leaf.toLowerCase()))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) {
      next.push(i + 1 < layer.length ? hashPair(layer[i], layer[i + 1]) : layer[i]);
    }
    layer = next;
  }
  return layer[0];
}

/**
 * Checks a snapshot exactly as it will be uploaded (the parsed JSON, not the in-memory object) against
 * what MerkleRedeem and the Court frontend need from it:
 *
 *  - every claim is keyed by its checksummed address, which the frontend looks claims up by, belongs
 *    to no KIP-86 address, and has as its `node` the leaf the contract hashes for it;
 *  - every proof verifies against the root under the contract's own MerkleProof, and the root commits
 *    to exactly the listed claims: rebuilt from them alone, it comes out the same;
 *  - every claim is exactly its pro-rata share of the drop, so the claims add up to the drop minus
 *    less than a wei per claim. More, and since MerkleRedeem pays every claim from its whole balance,
 *    the excess would be paid out of other weeks' unclaimed PNK; markedly less, and PNK nobody can
 *    claim would be stuck in the contract;
 *  - it covers the period being generated, read up to the period's pinned block.
 *
 * @returns {{ claims: number, totalClaimed: BigNumber, dust: BigNumber }}
 */
export function assertSnapshotIntegrity(
  snapshot,
  { chainId, startDate, endDate, endBlock, adjustedSupply, excludedAddresses }
) {
  const where = `Chain ${chainId} snapshot`;
  const tree = snapshot.merkleTree;
  check(tree && tree.claims && BYTES32.test(tree.root), `${where} has no valid merkle tree`);
  const claims = Object.entries(tree.claims);
  check(claims.length > 0, `${where} has no claims`);
  const root = tree.root.toLowerCase();

  const droppedAmount = BigNumber.from(snapshot.droppedAmount);
  const averageTotalStaked = BigNumber.from(snapshot.averageTotalStaked);
  check(droppedAmount.gt(0), `${where} drops ${droppedAmount} wei`);
  check(averageTotalStaked.gt(0), `${where} has an average total stake of ${averageTotalStaked} wei`);

  const excluded = new Set(excludedAddresses.map((address) => address.toLowerCase()));
  let totalClaimed = BigNumber.from(0);
  let totalStaked = BigNumber.from(0);
  const leaves = [];
  for (const [address, claim] of claims) {
    check(
      utils.isAddress(address) && utils.getAddress(address) === address && address !== constants.AddressZero,
      `${where}: claim key ${address} is not a checksummed, non-zero address`
    );
    check(!excluded.has(address.toLowerCase()), `${where}: KIP-86 excluded address ${address} has a claim`);

    const value = BigNumber.from(claim.value);
    const averageStake = BigNumber.from(claim.averageStake);
    check(averageStake.gt(0), `${where}: ${address} has a claim with an average stake of ${averageStake} wei`);
    const share = averageStake.mul(droppedAmount).div(averageTotalStaked);
    check(value.eq(share), `${where}: ${address} claims ${value} wei, but its pro-rata share of the drop is ${share}`);

    const leaf = claimLeaf(address, value);
    check(
      String(claim.node).toLowerCase() === leaf,
      `${where}: ${address}'s node is not keccak256(abi.encodePacked(address, value))`
    );
    check(
      Array.isArray(claim.proof) && claim.proof.every((element) => BYTES32.test(element)),
      `${where}: ${address}'s proof is malformed`
    );
    check(
      verifyMerkleProof(claim.proof, root, leaf),
      `${where}: ${address}'s proof does not verify against root ${root}, so MerkleRedeem would reject the claim`
    );

    totalClaimed = totalClaimed.add(value);
    totalStaked = totalStaked.add(averageStake);
    leaves.push(leaf);
  }

  check(
    merkleRootOf(leaves) === root && tree.width === claims.length,
    `${where}: root ${root} does not commit to exactly the ${claims.length} listed claims`
  );
  check(
    totalStaked.eq(averageTotalStaked),
    `${where}: averageTotalStaked is ${averageTotalStaked} wei, but the claims' average stakes add up to ${totalStaked}`
  );
  check(
    BigNumber.from(snapshot.totalClaimable).eq(totalClaimed),
    `${where}: totalClaimable is ${BigNumber.from(
      snapshot.totalClaimable
    )} wei, but the claims add up to ${totalClaimed}`
  );
  // Implied by the shares and the total stake checked above, but these are what the contract depends on:
  // they still hold the line if the way claims are shared out ever changes.
  check(
    totalClaimed.lte(droppedAmount),
    `${where}: the claims add up to ${totalClaimed} wei, more than the ${droppedAmount} wei dropped`
  );
  const dust = droppedAmount.sub(totalClaimed);
  check(dust.lt(claims.length), `${where}: ${dust} wei of the drop can't be claimed by anyone`);

  check(
    snapshot.startDate === startDate.toISOString() && snapshot.endDate === endDate.toISOString(),
    `${where} covers ${snapshot.startDate} → ${
      snapshot.endDate
    }, not ${startDate.toISOString()} → ${endDate.toISOString()}`
  );
  check(
    snapshot.blockHeight === endBlock,
    `${where} was read up to block ${snapshot.blockHeight}, not the period's last block ${endBlock}`
  );
  check(
    BigNumber.from(snapshot.adjustedSupply).eq(adjustedSupply),
    `${where} records an adjusted supply of ${BigNumber.from(snapshot.adjustedSupply)} wei, not ${adjustedSupply}`
  );

  return { claims: claims.length, totalClaimed, dust };
}

/**
 * The KIP-66 staking target for a period: 33% for September 2025, 0.2 points more each period after,
 * capped at 50%. In integers, so that it doesn't depend on how the run derived its own target.
 *
 * @param {string} period The period, as `YYYY-MM`.
 * @returns {BigNumber} The target, where 1000000000 is 100%.
 */
export function scheduledTarget(period) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  check(match, `${period} is not a YYYY-MM period`);
  const periodsSinceStart = (Number(match[1]) - 2025) * 12 + Number(match[2]) - 9;
  check(periodsSinceStart >= 0, `${period} is before 2025-09, where the KIP-66 schedule starts`);
  return BigNumber.from(Math.min(330000000 + 2000000 * periodsSinceStart, 500000000));
}

/**
 * Checks the reward formula's inputs, and that the reward is what the formula allows for them.
 *
 * The KIP-86 exclusions have to leave a positive supply, and the stake has to fit in it: staked PNK
 * sits in the Court's contracts, outside the Cooperative's holdings, so a stake reaching the adjusted
 * supply means the exclusions or the stake history are wrong. The target has to be the one scheduled
 * for the period. With the stake share between 0 and 100%, the reward is positive and at most the last
 * drop × (1 + target).
 */
export function assertReward({
  period,
  totalSupply,
  cooperativePNK,
  adjustedSupply,
  totalPNKStaked,
  lastamount,
  target,
  fullReward,
}) {
  check(
    cooperativePNK.gte(0) && cooperativePNK.lt(totalSupply),
    `KIP-86 excludes ${cooperativePNK} wei, which is not less than the total supply of ${totalSupply} wei`
  );
  check(
    adjustedSupply.eq(totalSupply.sub(cooperativePNK)),
    `The adjusted supply ${adjustedSupply} is not the total supply ${totalSupply} minus the ${cooperativePNK} excluded`
  );
  check(
    totalPNKStaked.gt(0) && totalPNKStaked.lt(adjustedSupply),
    `${totalPNKStaked} wei staked is not a share of the ${adjustedSupply} wei adjusted supply`
  );
  const expectedTarget = scheduledTarget(period);
  check(target.eq(expectedTarget), `The target is ${target}, but the schedule sets ${expectedTarget} for ${period}`);
  check(
    fullReward.gt(0) && fullReward.lte(lastamount.mul(ONE.add(target)).div(ONE)),
    `The reward of ${fullReward} wei is outside what the formula allows for a last drop of ${lastamount} wei`
  );
}

/**
 * Checks the stake the reward formula uses against the snapshots published for that period. The run
 * reads the stake history from the subgraph again, so if the subgraph serves different events from the
 * ones the period was dropped with, the stake would change the reward with no other sign. Only each
 * chain's total is compared, since that is all the formula takes. Read again from the subgraph on
 * 2026-10-07, every period from 2025-10 to 2026-09 matched to the wei.
 *
 * @param {Object} options
 * @param {string} options.period The period the stake was averaged over, as `YYYY-MM`.
 * @param {Array<{ chainId: number, averageTotalStaked: BigNumber }>} options.stakes Each chain's stake, as read now.
 * @param {Array<{ chainId: number, averageTotalStaked: BigNumber }>} options.published The period's published
 *   snapshots.
 */
export function assertStakesAsPublished({ period, stakes, published }) {
  for (const { chainId, averageTotalStaked } of stakes) {
    const snapshot = published.find((it) => Number(it.chainId) === Number(chainId));
    check(snapshot, `Chain ${chainId} has no published ${period} snapshot to check its stake against`);
    check(
      averageTotalStaked.eq(snapshot.averageTotalStaked),
      `Chain ${chainId}: the ${period} average stake reads ${averageTotalStaked} wei from the subgraph now, but ` +
        `its published snapshot records ${snapshot.averageTotalStaked} wei. Either the subgraph serves another ` +
        `stake history now (behind The Graph's gateway another indexer may answer, so run again), the snapshot ` +
        `was published from a wrong one, or KIP_86_EXCLUDED_ADDRESSES or the averaging has changed since that ` +
        `period was dropped. Find out which before going on`
    );
  }
}

/**
 * Checks that the chains' drops are their exact shares of the reward, and the shares add up to all of it.
 *
 * @param {Object} options
 * @param {BigNumber} options.fullReward The reward for the period, in wei.
 * @param {Array<{ chainId: number, pnkDropRatio: BigNumber, droppedAmount: BigNumber }>} options.drops
 */
export function assertDropSplit({ fullReward, drops }) {
  const totalRatio = drops.reduce((sum, { pnkDropRatio }) => sum.add(pnkDropRatio), BigNumber.from(0));
  check(totalRatio.eq(ONE), `The chains' drop ratios add up to ${totalRatio}, not ${ONE}`);
  for (const { chainId, pnkDropRatio, droppedAmount } of drops) {
    const share = fullReward.mul(pnkDropRatio).div(ONE);
    check(
      droppedAmount.eq(share),
      `Chain ${chainId} drops ${droppedAmount} wei, but its share of the reward is ${share}`
    );
  }
}

/**
 * Checks that `blockTag` is the last block before `date`: the period's chain state is read at it, so
 * the next block has to be the first at or after the period's end.
 */
export async function assertPinnedBlock({ provider, chainId, blockTag, date }) {
  const getBlock = (number) =>
    retry(async () => {
      const block = await provider.getBlock(number);
      if (!block) throw new Error(`Chain ${chainId} returned no block ${number}`);
      return block;
    });
  const [block, next] = await Promise.all([getBlock(blockTag), getBlock(blockTag + 1)]);
  const timestamp = Math.floor(date.getTime() / 1000);
  check(
    block.timestamp < timestamp && next.timestamp >= timestamp,
    `Chain ${chainId}: block ${blockTag} (timestamp ${block.timestamp}) is not the last one before ` +
      `${date.toISOString()} (${timestamp}), the next one has timestamp ${next.timestamp}`
  );
}

const MERKLE_REDEEM_ABI = [
  "function owner() view returns (address)",
  "function token() view returns (address)",
  "function weekMerkleRoots(uint256) view returns (bytes32)",
  "function merkleRoots(uint256, uint256) view returns (bytes32[])",
  "function verifyClaim(address, uint256, uint256, bytes32[]) view returns (bool)",
  "function seedAllocations(uint256, bytes32, uint256)",
];

const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];

const SAFE_ABI = [
  "function VERSION() view returns (string)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function nonce() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function simulateAndRevert(address targetContract, bytes calldataPayload)",
];

// Where a Safe's list of modules starts and ends (SENTINEL_MODULES in its ModuleManager), and how many are asked for:
// one is already worth a warning.
const SENTINEL_MODULES = "0x0000000000000000000000000000000000000001";
const MODULES_PAGE = 10;
// Where a Safe keeps its transaction guard: keccak256("guard_manager.guard.address"), GUARD_STORAGE_SLOT in its
// GuardManager.
const GUARD_STORAGE_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";

/**
 * Checks who seeds a chain's drop: the MerkleRedeem's owner, as seedAllocations only takes a drop from its
 * owner, has to be the `owner` in config.js. An account with no code seeds it on the seeding page; a Safe has
 * its owners sign the seeding as a Safe transaction (see src/safe.js), which is only built for Safe 1.4.1, the
 * version the treasury Safe runs and its transaction hashes were checked against. That transaction is a
 * delegatecall to MultiSendCallOnly, which runs its code as the Safe: the chain has to hold, at its address, the
 * code its 1.4.1 deployment has.
 *
 * @returns {Promise<{ kind: "account" } | { kind: "safe", threshold: number, owners: string[], nonce: number,
 *   modules: string[], moreModules: boolean, guard: string | null }>}
 *   For a Safe, its owners, how many of them sign, the nonce of its next transaction, its first modules, each of which
 *   can make the Safe send any transaction without its owners' signatures, whether it has more of them, and its
 *   transaction guard, which can refuse a transaction the run's simulation accepts (see safeWarnings).
 */
export async function assertSeeder({ provider, chainId, merkleRedeem, owner }) {
  const current = await retry(() => new Contract(merkleRedeem, MERKLE_REDEEM_ABI, provider).owner());
  check(
    current.toLowerCase() === owner.toLowerCase(),
    `Chain ${chainId}: MerkleRedeem ${merkleRedeem} is owned by ${current}, not by ${owner}, the owner in config.js`
  );
  if ((await retry(() => provider.getCode(owner))) === "0x") return { kind: "account" };
  const safe = new Contract(owner, SAFE_ABI, provider);
  let version;
  let failure;
  try {
    version = await retry(() => safe.VERSION());
  } catch (error) {
    // a contract that isn't a Safe can't answer, but neither can an RPC that keeps failing: say which it was
    failure = error;
  }
  check(
    version === "1.4.1",
    `Chain ${chainId}: the MerkleRedeem's owner ${owner} has code, but ` +
      (failure
        ? `VERSION() failed (${failure.reason ?? failure.message}): it isn't a Safe, or the RPC failed`
        : `its VERSION() is ${version}, while the seeding is only built for Safe 1.4.1`)
  );
  const [threshold, owners, nonce, [modules, nextModule], guardSlot, multiSendCode] = await Promise.all([
    retry(() => safe.getThreshold()),
    retry(() => safe.getOwners()),
    retry(() => safe.nonce()),
    retry(() => safe.getModulesPaginated(SENTINEL_MODULES, MODULES_PAGE)),
    retry(() => provider.getStorageAt(owner, GUARD_STORAGE_SLOT)),
    retry(() => provider.getCode(MULTI_SEND_CALL_ONLY)),
  ]);
  check(
    utils.keccak256(multiSendCode) === MULTI_SEND_CALL_ONLY_CODE_HASH,
    `Chain ${chainId}: ${MULTI_SEND_CALL_ONLY} doesn't hold MultiSendCallOnly 1.4.1's code, which the Safe's ` +
      "seeding would run as the Safe"
  );
  const guard = utils.getAddress(utils.hexDataSlice(utils.hexZeroPad(guardSlot, 32), 12));
  return {
    kind: "safe",
    threshold: threshold.toNumber(),
    owners,
    nonce: nonce.toNumber(),
    modules: [...modules],
    // a full page that doesn't end the list
    moreModules: nextModule !== SENTINEL_MODULES && nextModule !== constants.AddressZero,
    guard: guard === constants.AddressZero ? null : guard,
  };
}

/**
 * The lines cli.js and verify-snapshot.js print about a Safe whose threshold of owners doesn't decide alone what it
 * sends, none for any other: a module's transactions need none of the owners' signatures, and a guard can refuse a
 * transaction as it is executed, which the simulation of a seeding doesn't go through.
 *
 * @returns {string[]}
 */
export function safeWarnings({ chainId, owner, seeder }) {
  if (seeder.kind !== "safe") return [];
  const lines = [];
  if (seeder.modules.length) {
    const count = `${seeder.moreModules ? "at least " : ""}${seeder.modules.length}`;
    lines.push(
      `  ⚠ Chain ${chainId}: the Safe ${owner} has ${count} module(s), ${seeder.modules.join(", ")}, ` +
        "which can make it send any transaction without its owners' signatures"
    );
  }
  if (seeder.guard) {
    lines.push(
      `  ⚠ Chain ${chainId}: the Safe ${owner} has a transaction guard, ${seeder.guard}, which can refuse a ` +
        "seeding that succeeds when simulated"
    );
  }
  return lines;
}

// MerkleRedeem's storage slot for weekMerkleRoots: Ownable's _owner takes slot 0 and token slot 1, as
// the storageLayout in contracts/deployments shows.
const WEEK_MERKLE_ROOTS_SLOT = 2;

// Multicall3, at the same address on every chain the drop is seeded on.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL3_ABI = [
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)",
];

/**
 * Checks the week a chain's drop would be seeded as against the chain's MerkleRedeem: the contract
 * distributes the chain's token, the previous week is seeded, no earlier week holds this root, and this
 * one either isn't yet or already holds this exact root. The week number comes from the calendar, and the
 * Court frontend reads a snapshot's position in snapshots.json as its week, so a run that is a period off,
 * or comes before the previous drop was seeded, would otherwise only show once a juror's claim failed.
 *
 * @returns {Promise<"unseeded" | "seeded">} "seeded" when the week already holds this root, as when a
 *   seeded period is regenerated with --force.
 */
export async function assertSeedingWeek({ provider, chainId, merkleRedeem, token, week, root }) {
  const contract = new Contract(merkleRedeem, MERKLE_REDEEM_ABI, provider);
  const [distributed, previous, current, earlier] = await Promise.all([
    retry(() => contract.token()),
    retry(() => contract.weekMerkleRoots(week - 1)),
    retry(() => contract.weekMerkleRoots(week)),
    // the roots of weeks 0 to week - 1, in one call
    retry(() => contract.merkleRoots(0, week - 1)),
  ]);
  check(
    distributed.toLowerCase() === token.toLowerCase(),
    `Chain ${chainId}: MerkleRedeem ${merkleRedeem} distributes ${distributed}, not ${token}`
  );
  check(
    previous !== constants.HashZero,
    `Chain ${chainId}: week ${week - 1} has no root in MerkleRedeem ${merkleRedeem}. Seed the previous period ` +
      `before this one, or the week number ${week} is wrong`
  );
  // seeded again under another week, a root would pay its claims a second time
  const seededAs = earlier.findIndex((seeded) => seeded.toLowerCase() === root.toLowerCase());
  check(
    seededAs === -1,
    `Chain ${chainId}: week ${seededAs} of MerkleRedeem ${merkleRedeem} is already seeded with root ${root}: ` +
      "seeded again, it would pay its claims twice"
  );
  if (current === constants.HashZero) return "unseeded";
  check(
    current.toLowerCase() === root.toLowerCase(),
    `Chain ${chainId}: week ${week} is already seeded with root ${current}, but this run generated ${root}`
  );
  return "seeded";
}

/**
 * Runs every claim of a snapshot through the deployed MerkleRedeem's own verifyClaim, as if its week were
 * already seeded with the snapshot's root: an eth_call that overrides the week's storage slot with the
 * root, batched through Multicall3. It is the contract's own answer, before anything is seeded, to
 * whether each juror will be able to claim. Needs an RPC that supports eth_call state overrides, which
 * Alchemy does.
 */
export async function assertClaimableOnChain({ provider, chainId, merkleRedeem, week, snapshot, batchSize = 250 }) {
  check(
    typeof provider.send === "function",
    `Chain ${chainId}: simulating the claims needs a JSON-RPC provider, set the chain's RPC URL in .env`
  );
  const redeem = new utils.Interface(MERKLE_REDEEM_ABI);
  const multicall = new utils.Interface(MULTICALL3_ABI);
  const root = snapshot.merkleTree.root;
  const slot = utils.keccak256(utils.defaultAbiCoder.encode(["uint256", "uint256"], [week, WEEK_MERKLE_ROOTS_SLOT]));
  const stateOverride = { [merkleRedeem]: { stateDiff: { [slot]: root } } };

  const claims = Object.entries(snapshot.merkleTree.claims);
  let accepted = 0;
  for (let start = 0; start < claims.length; start += batchSize) {
    const batch = claims.slice(start, start + batchSize);
    const data = multicall.encodeFunctionData("aggregate3", [
      batch.map(([address, claim]) => ({
        target: merkleRedeem,
        allowFailure: true,
        callData: redeem.encodeFunctionData("verifyClaim", [address, week, BigNumber.from(claim.value), claim.proof]),
      })),
    ]);
    const [results] = multicall.decodeFunctionResult(
      "aggregate3",
      await retry(() => provider.send("eth_call", [{ to: MULTICALL3, data }, "latest", stateOverride]))
    );
    check(
      results.length === batch.length,
      `Chain ${chainId}: Multicall3 answered ${results.length} of ${batch.length}`
    );
    batch.forEach(([address], i) => {
      const { success, returnData } = results[i];
      check(
        success && redeem.decodeFunctionResult("verifyClaim", returnData)[0],
        `Chain ${chainId}: MerkleRedeem ${merkleRedeem} rejects ${address}'s claim for week ${week} against root ${root}`
      );
      accepted += 1;
    });
  }
  // every claim, not just the ones the loop reached
  check(accepted === claims.length, `Chain ${chainId}: only ${accepted} of ${claims.length} claims were simulated`);
  return accepted;
}

// The node's answer to an eth_call that reverted: its JSON-RPC error, when that is code 3 or its message or data says
// it reverted. ethers' JsonRpcProvider fails with it as the error's `error` when the node answers with HTTP 200, and
// with it in the JSON of the error's `body` when it answers with another status; its WebSocketProvider fails with the
// whole answer as the error's `response`. Any other failure, such as an HTTP error, a timeout or another JSON-RPC
// error, is the RPC's.
function revertOf(error) {
  const answer = error?.error ?? [error?.body, error?.response].map(jsonRpcErrorOf).find(Boolean);
  return answer && (answer.code === 3 || /revert/i.test(`${answer.message} ${answer.data}`)) ? answer : undefined;
}

// The `error` of a JSON-RPC answer given as text, if the text is one.
function jsonRpcErrorOf(text) {
  try {
    return JSON.parse(text).error;
  } catch (error) {
    return undefined;
  }
}

// What a revert says: the reason a require() gave it, ABI-encoded as Error(string), or else the node's message.
function reasonOf({ message, data }) {
  if (/^0x08c379a0/i.test(data)) {
    try {
      return utils.defaultAbiCoder.decode(["string"], utils.hexDataSlice(data, 4))[0];
    } catch (error) {
      // not a string after all: the node's message instead
    }
  }
  return message;
}

// What the node passed on of a Safe's simulateAndRevert, which always reverts, with 32 bytes that say whether the
// simulated transaction succeeded, 32 with the length of what it returned, then that: `{ success, returned }`, or
// undefined when the answer's data isn't that.
function simulationOf({ data }) {
  if (typeof data !== "string" || !/^0x([0-9a-f]{2}){64,}$/i.test(data)) return undefined;
  const [success, length] = [0, 32].map((start) => BigNumber.from(utils.hexDataSlice(data, start, start + 32)));
  if (!(success.eq(0) || success.eq(1)) || !length.eq(utils.hexDataLength(data) - 64)) return undefined;
  return { success: success.eq(1), returned: utils.hexDataSlice(data, 64) };
}

/**
 * Whether a Safe can seed a chain's week now: it holds the amount, and its seeding, the batch that approves the amount
 * to the MerkleRedeem and seeds the week, succeeds when simulated as the Safe at the latest block. The Safe simulates
 * it itself: its simulateAndRevert makes the delegatecall to MultiSendCallOnly that executing the transaction makes,
 * without the owners' signatures, the nonce or a guard, then reverts with the outcome, so nothing is kept. Until the Safe can seed, the seeding can't be
 * executed (GS013), and once signed it holds up the Safe's queue at its nonce: anything the Safe has to send first,
 * such as its wrap, then has to take that nonce in its place, and the seeding is signed again after it. Unlike the
 * checks above, it doesn't throw for what the Safe lacks, only when the RPC keeps failing.
 *
 * @returns {Promise<{ balance: BigNumber, problem: string | null, kind: string | null }>} What the Safe holds, and
 *   what keeps it from seeding, or null when nothing does, of the kind "funds" when the Safe holds less than the
 *   amount, else "reverts" when the simulated batch reverts, or "answer" when the simulation's outcome can't be read:
 *   funding the Safe only fixes the first.
 */
export async function safeSeedingReadiness({ provider, chainId, token, merkleRedeem, safe, week, root, amount }) {
  const erc20 = new Contract(token, ERC20_ABI, provider);
  const batch = safeTransaction(safeSeedingCalls({ token, merkleRedeem, week, root, amount }));
  const data = new utils.Interface(SAFE_ABI).encodeFunctionData("simulateAndRevert", [batch.to, batch.data]);
  // Sent as JSON-RPC, since the outcome is in the revert's data, which ethers' call() doesn't give. A revert is the
  // node's answer, so only another failure is tried again.
  const simulate = () =>
    provider.send("eth_call", [{ to: safe, data }, "latest"]).then(
      (answer) => ({ answer }),
      (error) => {
        const reverted = revertOf(error);
        if (!reverted) throw error;
        return { reverted };
      }
    );
  const [balance, { answer, reverted }] = await Promise.all([retry(() => erc20.balanceOf(safe)), retry(simulate)]);

  const { token: symbol } = networkOf(chainId);
  if (balance.lt(amount)) {
    const problem =
      `Chain ${chainId}: the Safe ${safe} holds ${utils.formatEther(balance)} ${symbol}, less than the ` +
      `${utils.formatEther(amount)} ${symbol} that seeding week ${week} takes`;
    return { balance, problem, kind: "funds" };
  }
  const simulation = reverted && simulationOf(reverted);
  if (!simulation) {
    const got = reverted ? `reverts with ${reverted.data ?? "no data"} (${reverted.message})` : `returns ${answer}`;
    const problem =
      `Chain ${chainId}: the Safe ${safe} ${got} when asked to simulate seeding week ${week}, which doesn't say ` +
      "whether the seeding would succeed";
    return { balance, problem, kind: "answer" };
  }
  if (!simulation.success) {
    // MultiSendCallOnly reverts with nothing when one of its calls does, so there is rarely a reason to give
    const reason =
      reasonOf({ data: simulation.returned, message: null }) ??
      (simulation.returned === "0x"
        ? "its batch gives no reason: the token refuses the approval or the transfer, or the MerkleRedeem the seeding"
        : `with ${simulation.returned}`);
    const problem = `Chain ${chainId}: seeding week ${week} reverts when simulated as the Safe ${safe} (${reason})`;
    return { balance, problem, kind: "reverts" };
  }
  return { balance, problem: null, kind: null };
}

/**
 * The check cli.js and verify-snapshot.js make of what pays for a chain's seeding, and the line they print about it.
 * There is none when an account seeds the week, which the seeding page checks itself, or the week is seeded already.
 * Otherwise it is whether the Safe can pay for it (see safeSeedingReadiness), with the line: ✓ with what the Safe
 * holds, or ⚠ with what keeps it from seeding, which verify-snapshot.js stops on.
 *
 * @param {Object} options
 * @param {Object} options.chain The chain, of CHAINS, whose `owner` seeds the week.
 * @param {Object} options.seeder What assertSeeder found the owner to be.
 * @param {"seeded" | "unseeded"} options.status What assertSeedingWeek found the week to be.
 * @returns {Promise<null | { balance: BigNumber, problem: string | null, kind: string | null, line: string }>} What
 *   safeSeedingReadiness found, with the line, or null when no Safe pays for the seeding.
 */
export async function safeReadinessReport({ provider, chain, seeder, status, week, root, amount }) {
  if (seeder.kind !== "safe" || status === "seeded") return null;
  const { chainId, token, merkleRedeem, owner: safe } = chain;
  const { balance, problem, kind } = await safeSeedingReadiness({
    provider,
    chainId,
    token,
    merkleRedeem,
    safe,
    week,
    root,
    amount,
  });
  if (problem) {
    // funding the Safe doesn't fix a seeding that reverts for another reason
    const advice = kind === "funds" ? "" : "find out why, as ";
    return { balance, problem, kind, line: `  ⚠ ${problem}: ${advice}verify-snapshot.js stops until that is fixed` };
  }
  const { token: symbol } = networkOf(chainId);
  return {
    balance,
    problem,
    kind,
    line:
      `  ✓ Chain ${chainId}: the Safe ${safe} holds ${utils.formatEther(balance)} ${symbol}, and the batch that ` +
      `approves it and seeds week ${week} succeeds when simulated as the Safe`,
  };
}
