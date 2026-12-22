import { BigNumber, utils } from "ethers";
import { readFileSync, rmSync, writeFileSync } from "fs";
import { basename } from "path";
import { CHAINS, KIP_86_EXCLUDED_ADDRESSES } from "./config.js";
import { snapshotFilename } from "./helpers/published-snapshots.js";
import {
  assertClaimableOnChain,
  assertDropSplit,
  assertPinnedBlock,
  assertSeeder,
  assertSeedingWeek,
  assertSnapshotIntegrity,
  safeWarnings,
  safeReadinessReport,
} from "./invariants.js";
import { transactionBuilderLink } from "./safe.js";
import { executionSteps, networkOf, seedingFiles } from "./seeding.js";

// The week a chain's snapshot of `period` is seeded as: its position in the index, or the next one.
function weekOf(index, chainId, period) {
  const entries = index[String(chainId)] ?? [];
  const listed = entries.findIndex((entry) => entry.endsWith(`/${snapshotFilename(chainId, period)}`));
  if (listed !== -1) return listed;
  const [year, month] = period.split("-").map(Number);
  const previous = snapshotFilename(chainId, new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7));
  if (!entries.length || !entries[entries.length - 1].endsWith(`/${previous}`)) {
    throw new Error(`snapshots.json doesn't end with ${previous}, so the week ${period} would be seeded as is unknown`);
  }
  return entries.length;
}

/**
 * What verify-snapshot.js reports of a chain's checked file, for the workflow's Slack message (see
 * src/slack-message.js): values only, amounts as decimal strings, and nothing an RPC answered with in words, as the
 * message leaves GitHub.
 */
function reportOf({ chain, period, week, status, snapshot, seeder, readiness, warnings }) {
  const { name, token, shortName } = networkOf(chain.chainId);
  const amount = BigNumber.from(snapshot.droppedAmount);
  const report = {
    chainId: chain.chainId,
    network: name,
    symbol: token,
    period,
    week,
    amount: utils.formatEther(amount),
    seeded: status === "seeded",
    seeder: seeder.kind,
  };
  if (seeder.kind !== "safe") return report;
  return {
    ...report,
    threshold: seeder.threshold,
    owners: seeder.owners.length,
    nonce: seeder.nonce,
    builder: transactionBuilderLink(shortName, chain.owner),
    warnings: warnings.length,
    // what keeps the Safe from paying: "funds", with what it is short of, or another kind of safeSeedingReadiness's
    problem: readiness?.kind ?? null,
    missing: readiness?.kind === "funds" ? utils.formatEther(amount.sub(readiness.balance)) : null,
  };
}

/**
 * Runs `verify`, a verifySnapshots call, and writes the report it gives to `path` as JSON, if there is a path: also
 * the one that comes with the error of a Safe that can't seed yet, but none when the files didn't pass, not even one
 * left there from before.
 */
export async function writingReport(path, verify) {
  if (!path) return verify();
  rmSync(path, { force: true });
  const write = (report) => writeFileSync(path, `${JSON.stringify(report)}\n`);
  try {
    const report = await verify();
    write(report);
    return report;
  } catch (error) {
    if (error.report) write(error.report);
    throw error;
  }
}

/**
 * What verify-snapshot.js does with the snapshot files it is given (see there), as a function the suite can run
 * against fake chains. It throws on any failure, and once everything has passed, prints the steps with `log` and
 * writes a Safe's batch files with `write`.
 *
 * It returns a report of what it found, `{ status, chains }`, with each file's chain as reportOf gives it. Its status
 * is "passed", and each seeding a Safe signs has its `safeTxHash`, unless the files passed but a Safe can't seed yet:
 * the error thrown then has the report, of status "unfunded" when funding the Safe is all that is missing, or
 * "blocked". Any other error has none: the files didn't pass, or couldn't be checked.
 *
 * @param {Object} options
 * @param {string[]} options.files The snapshot files, named as they are published.
 * @param {Object} options.index The snapshots index the Court frontend serves, snapshots.json.
 * @param {(chain: Object) => Object} options.providerFor The provider a chain of `chains` is read through.
 * @param {Object[]} [options.chains] The chains the drop is on, CHAINS in config.js.
 * @param {(file: string) => string} [options.read] Reads a snapshot file: readFileSync by default.
 * @param {(path: string, contents: string) => void} [options.write] Writes a batch file: writeFileSync by default.
 * @param {(line: string) => void} [options.log] Prints a line: console.log by default.
 * @returns {Promise<{ status: string, chains: Object[] }>}
 */
export async function verifySnapshots({
  files,
  index,
  providerFor,
  chains = CHAINS,
  read = (file) => readFileSync(file, "utf8"),
  write = writeFileSync,
  log = console.log,
}) {
  const verified = [];
  // what keeps a Safe from paying for its seeding, by chain
  const unready = [];
  for (const file of files) {
    const snapshot = JSON.parse(read(file));
    const period = String(snapshot.startDate).slice(0, 7);
    const chain = chains.find(({ chainId }) => snapshotFilename(chainId, period) === basename(file));
    if (!chain) throw new Error(`${file} isn't named like a ${period} snapshot of any chain the drop is on`);
    // two candidates for one week would each pass, and print a seeding block of its own
    if (verified.some((v) => v.chain.chainId === chain.chainId && v.period === period)) {
      throw new Error(`${file} is a second ${period} snapshot of chain ${chain.chainId}: give one file per chain`);
    }
    const provider = providerFor(chain);
    // the period's bounds come from the calendar, not the file, so a file that doesn't cover the whole month fails
    const [year, month] = period.split("-").map(Number);
    const startDate = new Date(Date.UTC(year, month - 1, 1));
    const endDate = new Date(Date.UTC(year, month, 1));
    const root = snapshot.merkleTree.root;
    log(`${file}: chain ${chain.chainId}, ${period}, root ${root}`);

    const { claims, dust } = assertSnapshotIntegrity(snapshot, {
      chainId: chain.chainId,
      startDate,
      endDate,
      endBlock: snapshot.blockHeight,
      adjustedSupply: BigNumber.from(snapshot.adjustedSupply),
      excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
    });
    log(`  ✓ ${claims} claims, each its pro-rata share, all proving against the root (${dust} wei of dust)`);
    await assertPinnedBlock({ provider, chainId: chain.chainId, blockTag: snapshot.blockHeight, date: endDate });
    log(`  ✓ read up to block ${snapshot.blockHeight}, the last one before ${endDate.toISOString()}`);

    const week = weekOf(index, chain.chainId, period);
    const status = await assertSeedingWeek({
      provider,
      chainId: chain.chainId,
      merkleRedeem: chain.merkleRedeem,
      token: chain.token,
      week,
      root,
    });
    log(
      status === "seeded"
        ? `  ✓ week ${week} is already seeded with this root`
        : `  ✓ week ${week} is the next one to seed, after week ${week - 1}`
    );
    await assertClaimableOnChain({
      provider,
      chainId: chain.chainId,
      merkleRedeem: chain.merkleRedeem,
      week,
      snapshot,
    });
    log(`  ✓ the deployed MerkleRedeem ${chain.merkleRedeem} accepts every claim as week ${week}`);
    const seeder = await assertSeeder({
      provider,
      chainId: chain.chainId,
      merkleRedeem: chain.merkleRedeem,
      owner: chain.owner,
    });
    log(
      `  ✓ its owner is ${chain.owner}, as in config.js, ` +
        (seeder.kind === "safe"
          ? `a Safe whose ${seeder.threshold} of ${seeder.owners.length} owners sign, at its nonce ${seeder.nonce}`
          : "an account")
    );
    const warnings = safeWarnings({ chainId: chain.chainId, owner: chain.owner, seeder });
    for (const warning of warnings) log(warning);
    const readiness = await safeReadinessReport({
      provider,
      chain,
      seeder,
      status,
      week,
      root,
      amount: BigNumber.from(snapshot.droppedAmount),
    });
    if (readiness?.problem) unready.push(readiness);
    else if (readiness) log(readiness.line);
    verified.push({ chain, period, snapshot, week, root, status, file, seeder, readiness, warnings });
  }

  // Both chains' files of one period have to split a single reward, of which each holds its share.
  for (const period of new Set(verified.map(({ period }) => period))) {
    const ofPeriod = verified.filter((v) => v.period === period);
    if (ofPeriod.length !== chains.length) {
      log(`${period}: ⚠ not every chain's file was given, so the split of the reward between them wasn't checked`);
      continue;
    }
    const drops = ofPeriod.map(({ chain, snapshot }) => ({
      chainId: chain.chainId,
      pnkDropRatio: chain.pnkDropRatio,
      droppedAmount: BigNumber.from(snapshot.droppedAmount),
    }));
    const dropped = drops.reduce((sum, { droppedAmount }) => sum.add(droppedAmount), BigNumber.from(0));
    // the shares round down, so the reward is at most a wei per chain more than they add up to, and now and
    // then two rewards give the same shares
    const rewards = [...Array(chains.length).keys()]
      .map((extra) => dropped.add(extra))
      .filter((fullReward) => {
        try {
          assertDropSplit({ fullReward, drops });
          return true;
        } catch (error) {
          return false;
        }
      });
    if (!rewards.length) throw new Error(`The ${period} files' drops aren't the chains' shares of one reward`);
    const supplies = new Set(ofPeriod.map(({ snapshot }) => BigNumber.from(snapshot.adjustedSupply).toString()));
    if (supplies.size !== 1) throw new Error(`The ${period} files record different adjusted supplies`);
    log(
      `${period}: ✓ the chains' drops, ${dropped} wei in all, are their shares of one reward of ` +
        `${rewards.join(" or ")} wei, over one adjusted supply (the reward itself isn't recomputed here)`
    );
  }

  // A seeding signed before the Safe can pay can't be executed (GS013), and holds up the Safe's queue at its nonce: no
  // batch file and no hashes until each chain's Safe can pay.
  if (unready.length) {
    const lines = ["The files passed every check above, but a Safe can't seed yet:"];
    // funding the Safe doesn't fix a seeding that reverts for another reason
    for (const { problem, kind } of unready) {
      lines.push(kind === "funds" ? `  ${problem}.` : `  ${problem}: find out why before anyone signs.`);
    }
    if (unready.some(({ kind }) => kind === "funds")) {
      lines.push(
        "Fund it, and execute anything it sends itself first (a top-up's bridging on Ethereum and wrap on Gnosis), as",
        "each takes the next nonce of that chain's Safe."
      );
    }
    lines.push(
      "Then run verify-snapshot.js again. A chain's file can be verified alone, so one chain needn't wait for the other."
    );
    const status = unready.every(({ kind }) => kind === "funds") ? "unfunded" : "blocked";
    throw Object.assign(new Error(lines.join("\n")), { report: { status, chains: verified.map(reportOf) } });
  }

  const report = { status: "passed", chains: verified.map(reportOf) };
  // Only once every check above has passed: the steps, with what to sign, for each period with a week to seed.
  for (const period of new Set(verified.map(({ period }) => period))) {
    const seedings = verified
      .filter((v) => v.period === period)
      .map(({ chain, snapshot, week, root, status, file, seeder }) => ({
        ...chain,
        week,
        root,
        amount: BigNumber.from(snapshot.droppedAmount),
        status,
        file,
        seeder,
      }));
    if (seedings.every(({ status }) => status === "seeded")) continue;
    const steps = executionSteps(seedings, { period });
    // a Safe's batch files, next to the snapshot files they seed
    for (const { chainId, path, contents, safeTxHash } of seedingFiles(seedings, { period })) {
      write(path, contents);
      report.chains.find((entry) => entry.chainId === chainId && entry.period === period).safeTxHash = safeTxHash;
    }
    log(`\nAll checks passed. ${period}:`);
    for (const line of steps) log(line);
  }
  return report;
}
