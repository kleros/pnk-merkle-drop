#!/usr/bin/env node
import dotenv from "dotenv";
import { BigNumber, Contract, getDefaultProvider } from "ethers";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import { createSnapshotCreator } from "./src/create-snapshot-from-block-limits.js";
import fs from "fs";
import { inspect } from "util";
import { fileToIpfs } from "./src/fileToIpfs.js";
import { getCoopV4Pnk } from "./src/helpers/uniswap-v4-positions.js";
import { getCoopV3Pnk } from "./src/helpers/uniswap-v3-positions.js";
import { getCoopV2PairPnk } from "./src/helpers/amm-v2-pair-positions.js";
import { getCoopSablierPnk } from "./src/helpers/sablier-streams.js";
import { getCoopVestingEscrowPnk } from "./src/helpers/vesting-escrows.js";
// TODO: Uncomment when ready to include Futarchy in exclusion calculations
// import { getCoopFutarchyPnk } from "./src/helpers/futarchy-positions.js";
import { getCoopWalletBalances } from "./src/helpers/wallet-balances.js";
import { displayPnk } from "./src/helpers/display.js";
import { createBlockFetchers } from "./src/helpers/blocks.js";
import {
  IPFS_GATEWAY,
  SNAPSHOTS_INDEX_URL,
  fetchSnapshotsIndex,
  getPublishedDrops,
  publishedChainsForPeriod,
  snapshotFilename,
} from "./src/helpers/published-snapshots.js";
import { redact } from "./src/helpers/redact.js";
import {
  CHAINS,
  KIP_86_ADDITIONAL_PNK_TOKENS,
  KIP_86_EXCLUDED_ADDRESSES,
  KIP_86_LP_POOLS,
  KIP_86_PNK_ADDRESSES,
  KIP_86_SABLIER,
  KIP_86_VESTING_ESCROWS,
  V3_POSITION_MANAGER,
} from "./src/config.js";
import { BASIS, chainDrop, computeReward } from "./src/reward.js";
import {
  assertClaimableOnChain,
  assertDropSplit,
  assertPinnedBlock,
  assertReward,
  assertSeedingWeek,
  assertSnapshotIntegrity,
  assertStakesAsPublished,
} from "./src/invariants.js";
import { executionSteps } from "./src/seeding.js";
import { runSelfTest } from "./src/self-test.js";

dotenv.config();

dayjs.extend(utc);

const chains = CHAINS.map((chain) => ({ ...chain, provider: getDefaultProvider(process.env[chain.rpcEnvVar]) }));

// The KIP-86 exclusions (the Cooperative's addresses, tokens, LP pools, Sablier contracts and LlamaPay
// factories) are configured in src/config.js.

// KIP-86: Futarchy/Seer conditional token markets where the Cooperative holds YES_PNK / NO_PNK.
// Dynamically discovers all YES_PNK / NO_PNK tokens via the Blockscout API (no event scanning needed),
// then checks Algebra LP positions for additional amounts.
// Redeemable PNK per market = min(total_YES_PNK, total_NO_PNK) — coop can merge back to PNK at any time.
// No hardcoded market addresses — new Futarchy markets are discovered automatically.
// TODO: Uncomment when ready to include Futarchy in exclusion calculations
// const KIP_86_FUTARCHY = {
//   100: {
//     blockscoutApi: "https://gnosis.blockscout.com",
//     ctf: "0xceafdd6bc0bef976fdcd1112955828e00543c0ce",
//     algebraPM: "0x91fd594c46d8b01e62dbdebed2401dde01817834",
//   },
// };

const argv = yargs(hideBin(process.argv))
  .strict(true)
  .locale("en")
  .usage(`Usage: $0 [--period={YYYY-MM}] [--lastamount={n}] [--force]`)
  .epilogue("The RPC URLs and the Filebase token are read from the .env file. Check .env.example.")
  .option("period", {
    description:
      "The period to generate, as YYYY-MM. Defaults to the previous calendar month, which is " +
      "resolved when the run starts — pass it explicitly to pin the period of a run that might " +
      "cross a month boundary, or to regenerate an older one.",
  })
  .option("lastamount", {
    description:
      "The amount of tokens, in wei, that were distributed in the last period. " +
      "Defaults to the sum read back from all of the last period's published snapshots.",
  })
  .option("force", {
    type: "boolean",
    default: false,
    description:
      "Regenerate the period even if its snapshots are already published. " +
      "Chain state is read at the period's last block, so the amounts should come out the same.",
  })
  // without it, a bare `--lastamount` reads as an empty override instead of failing
  .nargs("lastamount", 1)
  .string("lastamount")
  .nargs("period", 1)
  .string("period").argv;

/**
 * A run only decides *when* it happens — everything else is derived from the calendar, so running
 * twice in the same month silently regenerates a period that has already been published and seeded
 * on-chain. Every chain read is pinned to the period's last block, and a run aborts rather than
 * use a subgraph that hasn't indexed past the period, so the amounts come out the same — but the
 * drop still ends up seeded twice. Once the first run's snapshots reach the index, that mistake
 * becomes detectable, so refuse it unless --force says otherwise.
 *
 * @param {Object} index The published snapshots index.
 * @param {string} currentPeriod The period this run would generate, as `YYYY-MM`.
 */
const assertNotAlreadyPublished = (index, currentPeriod) => {
  const published = publishedChainsForPeriod(index, currentPeriod);
  if (published.length === 0) {
    console.log(`      No published snapshots for ${currentPeriod} yet, this is not a re-run.`);
  } else if (argv.force) {
    console.log(`      ⚠ Snapshots for ${currentPeriod} are already published (chains ${published.join(", ")}).`);
    console.log(`      ⚠ Proceeding anyway because of --force.`);
  } else {
    throw new Error(
      `${SNAPSHOTS_INDEX_URL} already lists ${currentPeriod} snapshots for chain(s) ${published.join(", ")} — ` +
        `this looks like a re-run of an already disbursed period. Pass --force to regenerate it anyway.`
    );
  }
};

/**
 * The reward formula compounds on the total amount dropped in the previous period, so instead of
 * having the operator paste it in every month, add it back up from the snapshots the Court frontend
 * is already serving for that period — one per chain, which together are exactly what was dropped.
 *
 * @param {Object} options
 * @param {string} options.previousPeriod The period of the last distribution, as `YYYY-MM`.
 * @param {string} options.currentPeriod The period this run generates, as `YYYY-MM`.
 * @returns {Promise<{ lastamount: BigNumber, drops?: Array<Object> }>} The total amount dropped across all
 *   chains in the previous period, in wei, and the published snapshots it was read from (none with --lastamount).
 */
const getLastAmount = async ({ previousPeriod, currentPeriod }) => {
  let index;
  try {
    index = await fetchSnapshotsIndex();
  } catch (err) {
    // With --lastamount the index only feeds the re-run check, and an unreachable index should
    // not defeat the escape hatch. Without it the lookup below needs the index anyway.
    if (argv.lastamount === undefined) throw err;
    console.warn(`      ⚠ Skipping the re-run check: ${err.message}`);
  }

  if (index !== undefined) assertNotAlreadyPublished(index, currentPeriod);
  console.log("");

  if (argv.lastamount !== undefined) {
    const lastamount = BigNumber.from(String(argv.lastamount));
    if (lastamount.lte(0)) {
      throw new Error(`--lastamount is ${lastamount} wei — nothing to compound on`);
    }
    console.log(`      Provided via --lastamount: ${displayPnk(lastamount)} PNK (${lastamount} wei)\n`);
    return { lastamount };
  }

  const drops = await getPublishedDrops({ chainIds: chains.map((c) => c.chainId), period: previousPeriod, index });
  const lastamount = drops.reduce((sum, { droppedAmount }) => sum.add(droppedAmount), BigNumber.from(0));
  if (lastamount.lte(0)) {
    throw new Error(
      `The published ${previousPeriod} snapshots sum to ${lastamount} wei — nothing to compound on, check them by hand`
    );
  }

  for (const { chainId, droppedAmount, url } of drops) {
    // the share is printed so that a snapshot ending up in the wrong slot of the index stands out
    // against the chain's pnkDropRatio — the sum itself never depends on the ratios.
    const share = (droppedAmount.mul(BASIS).div(lastamount).toNumber() / 1e7).toFixed(2);
    console.log(`      Chain ${chainId}: ${displayPnk(droppedAmount)} PNK (${droppedAmount} wei, ${share}%)`);
    console.log(`        └─ ${url}`);
  }
  console.log(`      Total dropped: ${displayPnk(lastamount)} PNK (${lastamount} wei)\n`);

  return { lastamount, drops };
};

/**
 * Resolves the period this run generates and everything derived from it.
 *
 * Left to itself the period is the calendar month before the run, decided the moment the run
 * starts — so a run that crosses midnight UTC on the 1st generates a different period than the one
 * it was started for, silently. Callers that cannot tolerate that (a scheduled run, a re-run days
 * later) pin it instead. Both paths resolve to the period's month and derive everything from that,
 * so they cannot drift apart.
 *
 * @param {string} [period] The period to generate, as `YYYY-MM`. Defaults to the previous month.
 */
const getDatesAndPeriod = (period) => {
  let periodYear;
  let periodMonth; // 0-indexed, as Date.UTC takes it

  if (period === undefined) {
    const currentDate = new Date();
    periodYear = currentDate.getUTCFullYear();
    periodMonth = currentDate.getUTCMonth() - 1; // the month before this one
  } else {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
    if (!match) {
      throw new Error(`--period must look like YYYY-MM, got "${period}"`);
    }
    periodYear = Number(match[1]);
    periodMonth = Number(match[2]) - 1;
  }

  // Date.UTC normalises out-of-range months, so a month of -1 rolls back into the previous year
  const startDate = new Date(Date.UTC(periodYear, periodMonth, 1));
  const endDate = new Date(Date.UTC(periodYear, periodMonth + 1, 1));
  const previousDate = new Date(Date.UTC(periodYear, periodMonth - 1, 1));

  const periodName = startDate.toISOString().slice(0, 7);
  if (endDate.getTime() > Date.now()) {
    const opensOn = endDate.toISOString().slice(0, 10);
    throw new Error(`${periodName} has not finished yet — it cannot be snapshotted until ${opensOn}`);
  }

  // How many periods have elapsed since September 2025, which both schedules below are anchored on.
  // Counted off the period itself rather than the run's month, so pinning the period shifts the
  // reward target and the seeding week numbers with it.
  const baseYear = 2025;
  const baseMonth = 8; // September is 8 in Date.UTC
  const monthDiff = (startDate.getUTCFullYear() - baseYear) * 12 + startDate.getUTCMonth() - baseMonth;
  if (monthDiff < 0) {
    throw new Error(`${periodName} is before September 2025, which the reward schedule is anchored on`);
  }

  // target starts at 33 % for September 2025 and increases by 0.2 % each period, max 50 %
  const targetPercentage = Math.min(33 + 0.2 * monthDiff, 50); // % as float
  const target = BigNumber.from(Math.floor(targetPercentage * 1e7)); // scale to 1 e-7 units
  // mainnetPeriod starts at 55 for September 2025 and also increases by 1 each period
  // gnosisPeriod starts at 50 for September 2025 and increases by 1 each period
  // only used for _week argument in merkledrop.seedAllocations()
  const periods = { 1: 55 + monthDiff, 100: 50 + monthDiff };

  return { startDate, endDate, previousDate, target, periods };
};

const main = async () => {
  // get the utc dates of the period.
  const { startDate, endDate, previousDate, target, periods } = getDatesAndPeriod(argv.period);

  console.log("\n═══════════════════════════════════════════════════════════════");
  console.log(`  CALCULATING REWARDS: ${startDate.toISOString().slice(0, 7)} → ${endDate.toISOString().slice(0, 7)}`);
  console.log("═══════════════════════════════════════════════════════════════\n");

  // The offline test suite pins down what everything below relies on, so a run never starts on code,
  // or dependency versions, that break it.
  console.log(`Self-test: offline suite, ${runSelfTest()}\n`);

  // the formula compounds on it, so resolve it first: it fails fast and it is the only input
  // that comes from outside the chains.
  const previousPeriod = previousDate.toISOString().slice(0, 7);
  const currentPeriod = startDate.toISOString().slice(0, 7);
  console.log(`[1/4] Reading the amount dropped in ${previousPeriod}\n`);
  const { lastamount, drops: previousDrops } = await getLastAmount({ previousPeriod, currentPeriod });

  // for each chain, count the "average" total pnk staked of the month.
  // to get this value, we can run the entire snapshot creator function,
  // create the entire merkle tree. not efficient but safer than modifying
  // working legacy.
  // getting this value implies getting it for all chains.
  const getStakes = async () => {
    const stakes = [];
    console.log(
      `[2/4] Fetching stake data from ${previousDate.toISOString().slice(0, 7)} → ${startDate
        .toISOString()
        .slice(0, 7)} (for formula)\n`
    );
    for (const chain of chains) {
      const createSnapshot = await createSnapshotCreator({
        provider: chain.provider,
        droppedAmount: BigNumber.from(0), // we're not awarding anything, just counting.
        excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
      });

      const snapshot = await createSnapshot({
        fromBlock: chain.fromBlock,
        startDate: previousDate,
        endDate: startDate,
      });
      console.log(
        `      Chain ${chain.chainId}: ${displayPnk(snapshot.averageTotalStaked)} PNK (${
          snapshot.averageTotalStaked
        } wei) staked`
      );
      stakes.push({ chainId: chain.chainId, averageTotalStaked: snapshot.averageTotalStaked });
    }
    return stakes;
  };
  const stakes = await getStakes();
  // The stake history is read from the subgraph again, so hold it against what the previous period's
  // published snapshots recorded when it was dropped. See assertStakesAsPublished.
  if (previousDrops) {
    assertStakesAsPublished({ period: previousPeriod, stakes, published: previousDrops });
    console.log(`      ✓ Each chain's stake is the one its published ${previousPeriod} snapshot records\n`);
  } else {
    console.log(`      ⚠ --lastamount skips the published ${previousPeriod} snapshots, so the stake isn't checked\n`);
  }
  const totalPNKStaked = stakes.reduce((sum, { averageTotalStaked }) => sum.add(averageTotalStaked), BigNumber.from(0));

  // Build provider map for all chains (Arbitrum doesn't participate in snapshots but is needed for KIP-86)
  if (!process.env.ALCHEMY_ARB_ONE_RPC) {
    throw new Error("ALCHEMY_ARB_ONE_RPC env var is required for KIP-86 Arbitrum queries");
  }
  const kip86Providers = {
    ...Object.fromEntries(chains.map((c) => [c.chainId, c.provider])),
    42161: getDefaultProvider(process.env.ALCHEMY_ARB_ONE_RPC),
  };

  /*
   * The supply and the Cooperative's holdings are read at the last block of the period, not at
   * whatever the chains' heads are when the run happens. Read live, they drift with the clock —
   * Sablier streams keep vesting, LP positions keep moving — so the same period produced a
   * different adjusted supply, and therefore a different reward, every time it was regenerated.
   * Each chain gets its own block, because the same UTC instant is a different height on each.
   */
  const blockTags = Object.fromEntries(
    await Promise.all(
      Object.entries(kip86Providers).map(async ([chainId, provider]) => [
        Number(chainId),
        await createBlockFetchers(provider).findLastBefore(endDate),
      ])
    )
  );
  // Falling back to the head would silently undo all of the above, so refuse an unpinned chain.
  const blockTagFor = (chainId) => {
    const blockTag = blockTags[chainId];
    if (blockTag === undefined) {
      throw new Error(`Chain ${chainId} has no pinned block — it is missing from kip86Providers`);
    }
    return blockTag;
  };

  console.log(`\n      Reading chain state as of the last block before ${endDate.toISOString()}:`);
  for (const [chainId, blockTag] of Object.entries(blockTags)) {
    // checked against the next block, which has to be the first at or after the period's end
    await assertPinnedBlock({ provider: kip86Providers[chainId], chainId, blockTag, date: endDate });
    console.log(`        Chain ${chainId}: block ${blockTag} ✓`);
  }

  // lets compute the formula to figure out how much will be awarded in total this month
  const pnkMainnet = new Contract(
    chains[0].token,
    ["function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"],
    chains[0].provider
  );
  const totalSupply = await pnkMainnet.totalSupply({ blockTag: blockTagFor(chains[0].chainId) });
  console.log(`\n      *** TOTAL PNK SUPPLY: ${displayPnk(totalSupply)} PNK (${totalSupply} wei) ***\n`);

  // KIP-86: Dynamically exclude Cooperative PNK from supply (wallets + LP pools across all chains)
  console.log("      [KIP-86] Excluding Cooperative PNK from supply:");

  // 1. Query wallet balances across all chains in parallel
  const walletQueries = getCoopWalletBalances({
    providers: kip86Providers,
    pnkAddresses: KIP_86_PNK_ADDRESSES,
    additionalPnkTokens: KIP_86_ADDITIONAL_PNK_TOKENS,
    excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
    blockTags,
  });

  // 2. Query LP pool PNK held by the Cooperative
  const lpQueries = KIP_86_LP_POOLS.map(async (lp) => {
    switch (lp.type) {
      case "uniswap-v4": {
        const result = await getCoopV4Pnk({
          provider: kip86Providers[lp.chainId],
          positionManager: lp.positionManager,
          stateView: lp.stateView,
          poolManager: lp.address,
          pnkAddress: KIP_86_PNK_ADDRESSES[lp.chainId],
          excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
          blockTag: blockTagFor(lp.chainId),
        });
        return { ...lp, balance: result.balance, details: result.details };
      }
      case "v2-pair": {
        const result = await getCoopV2PairPnk({
          provider: kip86Providers[lp.chainId],
          pairAddress: lp.address,
          pnkAddress: KIP_86_PNK_ADDRESSES[lp.chainId],
          excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
          blockTag: blockTagFor(lp.chainId),
        });
        return { ...lp, ...result };
      }
      default:
        throw new Error(`Unknown LP pool type: ${lp.type}`);
    }
  });

  // 3. Query Uniswap V3 positions (same PM address on ETH + Arbitrum; not deployed on Gnosis)
  const uniswapV3Queries = [1, 42161].map((chainId) =>
    getCoopV3Pnk({
      provider: kip86Providers[chainId],
      positionManager: V3_POSITION_MANAGER,
      pnkAddress: KIP_86_PNK_ADDRESSES[chainId],
      excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
      blockTag: blockTagFor(chainId),
    }).then((result) => ({ chainId, name: "Uniswap V3", ...result }))
  );

  // 4. Query Sablier vesting streams (refundable/unvested PNK the coop can recover)
  const sablierQueries = Object.entries(KIP_86_SABLIER).map(([chainId, config]) =>
    getCoopSablierPnk({
      provider: kip86Providers[Number(chainId)],
      sablierContracts: config.contracts,
      pnkAddress: KIP_86_PNK_ADDRESSES[Number(chainId)],
      excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
      blockTag: blockTagFor(Number(chainId)),
    }).then((result) => ({ chainId: Number(chainId), name: "Sablier", ...result }))
  );

  // 5. Query LlamaPay vesting escrows (unvested PNK the coop can revoke)
  const vestingEscrowQueries = Object.entries(KIP_86_VESTING_ESCROWS).map(([chainId, config]) =>
    getCoopVestingEscrowPnk({
      provider: kip86Providers[Number(chainId)],
      factory: config.factory,
      fromBlock: config.fromBlock,
      pnkAddress: KIP_86_PNK_ADDRESSES[Number(chainId)],
      excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
      blockTag: blockTagFor(Number(chainId)),
    }).then((result) => ({ chainId: Number(chainId), name: "LlamaPay vesting", ...result }))
  );

  // 6. Query Futarchy conditional token markets (YES_PNK / NO_PNK → redeemable PNK)
  // TODO: Uncomment when ready to include Futarchy in exclusion calculations
  // const futarchyQueries = Object.entries(KIP_86_FUTARCHY).map(([chainId, config]) =>
  //   getCoopFutarchyPnk({
  //     provider: kip86Providers[Number(chainId)],
  //     blockscoutApi: config.blockscoutApi,
  //     ctfAddress: config.ctf,
  //     pnkAddress: KIP_86_PNK_ADDRESSES[Number(chainId)],
  //     algebraPM: config.algebraPM,
  //     excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
  //   }).then((result) => ({ chainId: Number(chainId), name: "Futarchy", ...result }))
  // );
  // NOTE: this is the one helper that cannot take a blockTag as written — see getCoopFutarchyPnk.

  const [walletResults, lpResults, uniswapV3Results, sablierResults, vestingEscrowResults] = await Promise.all([
    walletQueries,
    Promise.all(lpQueries),
    Promise.all(uniswapV3Queries),
    Promise.all(sablierQueries),
    Promise.all(vestingEscrowQueries),
  ]);

  // Sum and log wallet balances
  let walletTotal = BigNumber.from(0);
  for (const { chainId, address, balance } of walletResults) {
    if (!balance.isZero()) {
      walletTotal = walletTotal.add(balance);
      console.log(`        ${address} (chain ${chainId}): ${displayPnk(balance)} PNK`);
    }
  }
  console.log(
    `        Wallets total (${KIP_86_EXCLUDED_ADDRESSES.length} addrs × ${
      Object.keys(kip86Providers).length
    } chains): ${displayPnk(walletTotal)} PNK`
  );

  // Sum and log LP PNK
  let lpTotal = BigNumber.from(0);
  for (const { chainId, name, balance, details } of lpResults) {
    if (!balance.isZero()) {
      lpTotal = lpTotal.add(balance);
      console.log(`        LP ${name} (chain ${chainId}): ${displayPnk(balance)} PNK`);
      if (details) {
        for (const d of details) {
          console.log(`          └─ ${d.address}: ${displayPnk(d.pnk)} PNK`);
        }
      }
    }
  }

  // Sum and log Uniswap V3 PNK
  let uniswapV3Total = BigNumber.from(0);
  for (const { chainId, name, balance, details } of uniswapV3Results) {
    if (!balance.isZero()) {
      uniswapV3Total = uniswapV3Total.add(balance);
      console.log(`        LP ${name} (chain ${chainId}): ${displayPnk(balance)} PNK`);
      if (details) {
        for (const d of details) {
          console.log(`          └─ ${d.address}: ${displayPnk(d.pnk)} PNK`);
        }
      }
    }
  }

  // Sum and log Sablier refundable PNK
  let sablierTotal = BigNumber.from(0);
  for (const { chainId, name, balance, details } of sablierResults) {
    if (!balance.isZero()) {
      sablierTotal = sablierTotal.add(balance);
      console.log(`        ${name} (chain ${chainId}): ${displayPnk(balance)} PNK (refundable/unvested)`);
      if (details) {
        for (const d of details) {
          console.log(`          └─ stream #${d.streamId} (sender: ${d.sender}): ${displayPnk(d.pnk)} PNK`);
        }
      }
    }
  }

  // Sum and log vesting escrow revocable PNK
  let vestingEscrowTotal = BigNumber.from(0);
  for (const { chainId, name, balance, details } of vestingEscrowResults) {
    if (!balance.isZero()) {
      vestingEscrowTotal = vestingEscrowTotal.add(balance);
      console.log(`        ${name} (chain ${chainId}): ${displayPnk(balance)} PNK (revocable/unvested)`);
      for (const d of details) {
        console.log(`          └─ escrow ${d.escrow} (owner: ${d.owner}): ${displayPnk(d.pnk)} PNK`);
      }
    }
  }

  // Sum and log Futarchy redeemable PNK
  // TODO: Uncomment when ready to include Futarchy in exclusion calculations
  // let futarchyTotal = BigNumber.from(0);
  // for (const { chainId, name, balance, details, warnings } of futarchyResults) {
  //   if (!balance.isZero()) {
  //     futarchyTotal = futarchyTotal.add(balance);
  //     console.log(`        ${name} (chain ${chainId}): ${displayPnk(balance)} PNK (redeemable conditional tokens)`);
  //     if (details) {
  //       for (const d of details) {
  //         console.log(`          └─ market ${d.market} (YES: ${d.yes} / NO: ${d.no})`);
  //         console.log(`             ${displayPnk(d.redeemable)} PNK from ${d.holders.join(", ")}`);
  //       }
  //     }
  //   }
  //   if (warnings) {
  //     for (const w of warnings) {
  //       console.log(`        ⚠ ${w}`);
  //     }
  //   }
  // }

  const cooperativePNK = walletTotal.add(lpTotal).add(uniswapV3Total).add(sablierTotal).add(vestingEscrowTotal);
  console.log(`        Total excluded: ${displayPnk(cooperativePNK)} PNK`);
  console.log(
    "        ⚠ OPERATOR: manually verify this total against DeBank → https://debank.com/bundles/69929/portfolio"
  );
  // DeBank only shows holdings as of now, while the totals above are as of the end of the period,
  // so the two drift apart by however long after the period the run happens.
  console.log(`        ⚠ DeBank shows today's holdings; the totals above are as of ${endDate.toISOString()}`);
  // DeBank doesn't show LlamaPay vesting at all, so the figure to hold against the bundle leaves it out.
  if (!vestingEscrowTotal.isZero()) {
    console.log(
      `        ⚠ DeBank doesn't show LlamaPay vesting: compare the bundle against ${displayPnk(
        cooperativePNK.sub(vestingEscrowTotal)
      )} PNK, the total without it`
    );
  }
  const adjustedSupply = totalSupply.sub(cooperativePNK);
  console.log(`      *** ADJUSTED SUPPLY (KIP-86): ${displayPnk(adjustedSupply)} PNK (${adjustedSupply} wei) ***\n`);

  console.log(`      Total: ${displayPnk(totalPNKStaked)} PNK (${totalPNKStaked} wei) staked\n`);
  const { stakePercent, multiplier: onePlusStakeMinusTarget, fullReward } = computeReward({
    lastamount,
    totalPNKStaked,
    adjustedSupply,
    target,
  });
  assertReward({
    period: currentPeriod,
    totalSupply,
    cooperativePNK,
    adjustedSupply,
    totalPNKStaked,
    lastamount,
    target,
    fullReward,
  });

  console.log("[3/4] Calculating reward amount\n");
  const stakePercentDisplay = (stakePercent.div(BigNumber.from(100000)).toNumber() / 100).toFixed(2);
  const targetDisplay = (target.div(BigNumber.from(100000)).toNumber() / 100).toFixed(2);
  const multiplierDisplay = (onePlusStakeMinusTarget.toNumber() / 10000000).toFixed(2);
  console.log(`      Stake %: ${stakePercentDisplay}%`);
  console.log(`      Target %: ${targetDisplay}%`);
  console.log(`      Multiplier: ${multiplierDisplay}%`);
  console.log(
    `      Total Reward for ${startDate.toISOString().slice(0, 7)}: ${fullReward.toString()} wei (~${displayPnk(
      fullReward
    )} PNK)`
  );
  console.log(
    `      ✓ The target is the one scheduled for ${currentPeriod}, and the stake fits in the adjusted supply\n`
  );

  console.log(
    `[4/4] Generating snapshots for ${startDate.toISOString().slice(0, 7)} → ${endDate.toISOString().slice(0, 7)}\n`
  );

  const snapshotInfos = [];
  let currentMonthTotalStaked = BigNumber.from(0);
  for (const c of chains) {
    const droppedAmount = chainDrop(fullReward, c.pnkDropRatio);
    const droppedDisplay = displayPnk(droppedAmount);
    const createSnapshot = await createSnapshotCreator({
      provider: c.provider,
      droppedAmount,
      excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
    });
    // the period's end block is already pinned for KIP-86 — reuse it instead of resolving it again
    const snapshot = await createSnapshot({
      fromBlock: c.fromBlock,
      startDate,
      endDate,
      endBlock: blockTagFor(c.chainId),
    });
    console.log(
      `      Chain ${c.chainId}: ${displayPnk(snapshot.averageTotalStaked)} PNK (${
        snapshot.averageTotalStaked
      } wei) staked`
    );
    console.log(`        └─ Reward: ${droppedDisplay} PNK (${droppedAmount} wei)`);
    currentMonthTotalStaked = currentMonthTotalStaked.add(snapshot.averageTotalStaked);
    // KIP-86: Include adjustedSupply in the snapshot so the court frontend can use it
    // for accurate APY calculations without needing to re-derive cooperative holdings.
    snapshot.adjustedSupply = adjustedSupply;

    snapshotInfos.push({
      filename: snapshotFilename(c.chainId, startDate.toISOString().slice(0, 7)),
      chain: c,
      snapshot,
      period: periods[c.chainId],
    });
  }
  console.log(`      Total Staked: ${displayPnk(currentMonthTotalStaked)} PNK (${currentMonthTotalStaked} wei)\n`);
  console.log("───────────────────────────────────────────────────────────────");

  /*
   * Nothing has left this machine yet. Check what is about to, exactly as it will be uploaded, and
   * against the contracts it will be seeded into: once a drop is seeded its root can't be replaced,
   * and MerkleRedeem has no way to give back PNK nobody can claim. See src/invariants.js.
   */
  console.log("\nChecks before publishing:");
  assertDropSplit({
    fullReward,
    drops: snapshotInfos.map(({ chain, snapshot }) => ({
      chainId: chain.chainId,
      pnkDropRatio: chain.pnkDropRatio,
      droppedAmount: snapshot.droppedAmount,
    })),
  });
  console.log("  ✓ The chains' drops are their shares of the reward");
  for (const sinfo of snapshotInfos) {
    const { chain } = sinfo;
    sinfo.json = JSON.stringify(sinfo.snapshot);
    const snapshot = JSON.parse(sinfo.json);
    const root = snapshot.merkleTree.root;
    const { claims, dust } = assertSnapshotIntegrity(snapshot, {
      chainId: chain.chainId,
      startDate,
      endDate,
      endBlock: blockTagFor(chain.chainId),
      adjustedSupply,
      excludedAddresses: KIP_86_EXCLUDED_ADDRESSES,
    });
    console.log(
      `  ✓ Chain ${chain.chainId}: ${claims} claims, each its pro-rata share, all proving against root ${root} ` +
        `(${dust} wei of rounding left over)`
    );
    const week = sinfo.period;
    const status = await assertSeedingWeek({
      provider: chain.provider,
      chainId: chain.chainId,
      merkleRedeem: chain.merkleRedeem,
      token: chain.token,
      week,
      root,
    });
    sinfo.status = status;
    if (status === "seeded") {
      console.log(
        `  ⚠ Chain ${chain.chainId}: week ${week} is already seeded with this exact root, don't seed it again`
      );
    } else {
      console.log(`  ✓ Chain ${chain.chainId}: week ${week} is the next one to seed, after week ${week - 1}`);
    }
    await assertClaimableOnChain({
      provider: chain.provider,
      chainId: chain.chainId,
      merkleRedeem: chain.merkleRedeem,
      week,
      snapshot,
    });
    console.log(`  ✓ Chain ${chain.chainId}: the deployed MerkleRedeem accepts every claim as week ${week}`);
  }

  // paste these into kleros/court
  console.log("\nIPFS URLs:");
  for (const sinfo of snapshotInfos) {
    const path = `.cache/${sinfo.filename}`;
    // the exact JSON the checks above ran on
    fs.writeFileSync(path, sinfo.json);
    const ipfsPath = await fileToIpfs(path);
    console.log(`  ${IPFS_GATEWAY}/${ipfsPath}`);
  }

  /*
   * The steps that make the drop claimable, with the seeding transactions signed by hand on a hardware
   * wallet (see "Signing" in the README): each seeding's link opens the page `node sign.js` serves on this
   * machine, which checks it through the browser wallet and hands it to the wallet. Hold the device against
   * the steps verify-snapshot.js prints on someone else's machine, not against these.
   */
  const seedings = snapshotInfos.map(({ chain, snapshot, period: week, status, filename }) => ({
    ...chain,
    week,
    root: snapshot.merkleTree.root,
    amount: BigNumber.from(snapshot.droppedAmount),
    status,
    // as written for IPFS above, which `node sign.js` reads the seeding from
    file: `.cache/${filename}`,
  }));
  console.log("");
  for (const line of executionSteps(seedings)) console.log(line);
  console.log("");
};

main().catch((error) => {
  // The whole error, as Node would print it, without the API keys that ethers puts in a failing request's URL.
  console.error(redact(inspect(error, { depth: 5 })));
  process.exit(1);
});
