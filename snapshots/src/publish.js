import { writeFileSync } from "fs";
import { IPFS_GATEWAY } from "./helpers/published-snapshots.js";

/**
 * Writes each snapshot to .cache/, pins it to IPFS, and prints the URL it can be read at, under its file name: the
 * CID is of a directory that holds the file. `<cid>/<file name>` is also the entry kleros/court's snapshots.json
 * takes. The monthly workflow reads the URLs from what this prints.
 *
 * @param {{ filename: string, json: string }[]} snapshots The snapshots, exactly as they are published.
 * @param {Object} options
 * @param {(path: string) => Promise<string>} options.upload Pins a file, and gives its directory's CID: fileToIpfs,
 *   which isn't imported here, as it can't be without a Filebase token, and the suite runs this without one.
 * @param {(path: string, contents: string) => void} [options.write]
 * @param {(line: string) => void} [options.log]
 */
export async function publishSnapshots(snapshots, { upload, write = writeFileSync, log = console.log }) {
  log("\nIPFS URLs:");
  for (const { filename, json } of snapshots) {
    const path = `.cache/${filename}`;
    write(path, json);
    log(`  ${IPFS_GATEWAY}/${await upload(path)}/${filename}`);
  }
}
