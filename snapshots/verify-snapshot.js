#!/usr/bin/env node
/*
 * Checks snapshot files again right before seeding, by anyone, from the files themselves:
 *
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
 * the device will show. Needs the RPC URLs in .env. Exits non-zero on any failure. The checks are run by
 * verifySnapshots in src/verify.js.
 */
import dotenv from "dotenv";
import { getDefaultProvider } from "ethers";
import { fetchSnapshotsIndex } from "./src/helpers/published-snapshots.js";
import { redact } from "./src/helpers/redact.js";
import { verifySnapshots } from "./src/verify.js";

dotenv.config();

const main = async () => {
  const files = process.argv.slice(2);
  if (files.length === 0) throw new Error("Usage: node verify-snapshot.js <snapshot file>...");
  await verifySnapshots({
    files,
    index: await fetchSnapshotsIndex(),
    providerFor: (chain) => getDefaultProvider(process.env[chain.rpcEnvVar]),
  });
};

main().catch((error) => {
  // exits once the message is written: Node writes to a pipe asynchronously on Linux and macOS (see cli.js)
  process.exitCode = 1;
  const message = `\n✖ ${error.name === "InvariantError" ? "Invariant violated: " : ""}${redact(error.message)}\n`;
  process.stderr.write(message, () => process.exit());
});
