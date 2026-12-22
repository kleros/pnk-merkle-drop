#!/usr/bin/env node
/*
 * Checks a period's snapshots again right before seeding, by anyone, from the files themselves. It is given the
 * IPFS URLs they were published at, which it downloads to .cache/, or files:
 *
 *   node verify-snapshot.js https://cdn.kleros.link/ipfs/<cid>/snapshot-2026-09.json https://cdn.kleros.link/ipfs/<cid>/xdai-snapshot-2026-09.json
 *   node verify-snapshot.js .cache/snapshot-2026-09.json .cache/xdai-snapshot-2026-09.json
 *
 * For each file: the merkle tree and the amounts (see assertSnapshotIntegrity), that it covers its whole
 * month up to the month's last block, the week it would be seeded as, and every claim against the deployed
 * MerkleRedeem. The week is the file's position in https://court.kleros.io/snapshots.json, which the Court
 * frontend reads as its week, or the position it will be appended at. Given both chains' files for a period,
 * it also checks that they split one reward. Once everything has passed, it prints the execution steps
 * cli.js prints, bridging included, for each period with a week left to seed: each seeding's link to the
 * page `node sign.js` serves, and the transaction the way the hardware wallet will show it, to hold against
 * the device when signing. When a Safe owns the MerkleRedeems, it writes the Safe's Transaction Builder batch
 * files next to the snapshot files instead, and prints the hashes its owners' devices have to show, but only
 * once each chain's Safe can pay for its week left to seed: it holds the drop, and the seeding, a batch that
 * approves the drop and seeds the week, succeeds when simulated as the Safe. Until then it stops before writing
 * or printing any of them, as a seeding signed before the Safe can pay can't be executed, and holds up the Safe's
 * queue at its nonce.
 *
 * It doesn't repeat the run's reward, supply or KIP-86 checks, and it takes the stakes and the adjusted
 * supply from the files, so a file that is wrong but consistent with itself passes, whether its inputs
 * were wrong or it was forged. What it does bound is the loss: claims can't add up to more than the amount
 * the device will show. It needs no key: a chain whose RPC URL isn't in .env is read through
 * a public one. Exits non-zero on any failure. The checks are run by verifySnapshots in src/verify.js.
 *
 * With --report=<path>, it also writes what it found as JSON, for the monthly workflow's Slack message: always when
 * the files passed, a Safe that can't seed yet included (`status` says which), and never when they didn't.
 */
import dotenv from "dotenv";
import { getDefaultProvider } from "ethers";
import { downloadSnapshot, isUrl } from "./src/helpers/download-snapshot.js";
import { fetchSnapshotsIndex } from "./src/helpers/published-snapshots.js";
import { redact } from "./src/helpers/redact.js";
import { verifySnapshots, writingReport } from "./src/verify.js";

dotenv.config();

const REPORT = "--report=";

const main = async () => {
  const args = process.argv.slice(2);
  const reportPath = args.find((arg) => arg.startsWith(REPORT))?.slice(REPORT.length);
  const snapshots = args.filter((arg) => !arg.startsWith(REPORT));
  if (snapshots.length === 0 || snapshots.some((arg) => arg.startsWith("-"))) {
    throw new Error("Usage: node verify-snapshot.js [--report=<path>] <snapshot URL or file>...");
  }
  await writingReport(reportPath, async () => {
    const files = [];
    for (const snapshot of snapshots) files.push(isUrl(snapshot) ? await downloadSnapshot(snapshot) : snapshot);
    return verifySnapshots({
      files,
      index: await fetchSnapshotsIndex(),
      providerFor: ({ chainId, rpcEnvVar, publicRpc }) => {
        const url = process.env[rpcEnvVar];
        if (!url) console.log(`Reading chain ${chainId} through ${publicRpc}, as ${rpcEnvVar} isn't set`);
        return getDefaultProvider(url || publicRpc);
      },
    });
  });
};

main().catch((error) => {
  // exits once the message is written: Node writes to a pipe asynchronously on Linux and macOS (see cli.js)
  process.exitCode = 1;
  const message = `\n✖ ${error.name === "InvariantError" ? "Invariant violated: " : ""}${redact(error.message)}\n`;
  process.stderr.write(message, () => process.exit());
});
