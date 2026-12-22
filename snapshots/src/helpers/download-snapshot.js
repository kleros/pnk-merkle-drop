import fetch from "node-fetch";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

const FETCH_TIMEOUT_MS = 90000;

// How a snapshot is published: <gateway>/<cid>/<file name>, the names snapshotFilename gives.
const SNAPSHOT_URL = /^https:\/\/[^?#]+\/((?:[a-z]+-)?snapshot-\d{4}-\d{2}\.json)$/;

/** Whether an argument of verify-snapshot.js is a URL to download, rather than a file. */
export const isUrl = (argument) => /^[a-z]+:\/\//i.test(argument);

/**
 * Downloads a published snapshot, byte for byte, to `dir` under its own name. A file pinned a moment ago can take
 * the gateway minutes to find, which it answers with a 504 after about one, so this keeps trying for several.
 *
 * @param {string} url The snapshot's https URL, which ends in its file name.
 * @param {Object} [options]
 * @param {string} [options.dir] Where to write it, created if missing.
 * @param {number} [options.attempts] How many times to try.
 * @param {number} [options.delay] The milliseconds between two tries.
 * @param {(line: string) => void} [options.log] Prints a line.
 * @param {Function} [options.request] node-fetch, or a stand-in for the suite.
 * @returns {Promise<string>} The path of the file.
 */
export async function downloadSnapshot(
  url,
  { dir = ".cache", attempts = 8, delay = 20000, log = console.log, request = fetch } = {}
) {
  const name = SNAPSHOT_URL.exec(url)?.[1];
  if (!name) throw new Error(`${url} isn't the https URL of a snapshot, ending in its name (snapshot-YYYY-MM.json)`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await request(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`the gateway answered ${response.status}`);
      const contents = Buffer.from(await response.arrayBuffer());
      // a gateway's error page, or a truncated file, isn't JSON
      JSON.parse(contents.toString("utf8"));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      writeFileSync(path, contents);
      log(`Downloaded ${url} to ${path}`);
      return path;
    } catch (error) {
      if (attempt >= attempts) throw new Error(`Couldn't download ${url} (${error.message})`);
      log(`Couldn't download ${url} (${error.message}): trying again in ${delay / 1000} s (${attempt}/${attempts})`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
