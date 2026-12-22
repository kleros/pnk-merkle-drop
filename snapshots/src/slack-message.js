/*
 * The monthly workflow's Slack message: how the run went and what to do next, complete enough to act on from Slack.
 * It is made of the jobs' outcomes, links, and the report verify-snapshot.js writes, and of no line of a log, since
 * an RPC error can quote the keyed URL it failed on. This file imports nothing, so that the job that posts the
 * message installs nothing.
 *
 * Slack's format: *bold*, `code`, <url|text>, and &, < and > escaped.
 */

const DEBANK_URL = "https://debank.com/bundles/69929/portfolio";

const escape = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const link = (url, text) => `<${escape(url)}|${escape(text)}>`;

// An amount to two decimals, for reading: what is signed carries the exact one. Cut, not rounded, unless `up`, for
// what is missing.
const display = (amount, { up = false } = {}) => {
  const [whole, decimals = ""] = String(amount).split(".");
  let cents = BigInt(whole + decimals.padEnd(2, "0").slice(0, 2));
  if (up && /[1-9]/.test(decimals.slice(2))) cents += 1n;
  return `${(cents / 100n).toLocaleString("en-US")}.${String(cents % 100n).padStart(2, "0")}`;
};

const numbered = (steps) => steps.map((step, i) => `${i + 1}. ${step}`);
const and = (items) => items.join(" and ");

/**
 * @param {Object} options
 * @param {string} options.snapshotResult The snapshot job's result: success, failure or cancelled.
 * @param {boolean} options.generated Whether it had generated and pinned the snapshots.
 * @param {string} [options.period] The run's period, as YYYY-MM, unless it couldn't be resolved.
 * @param {string} options.runUrl The run's page.
 * @param {string} options.repoUrl The repository's page.
 * @param {string[]} options.urls The IPFS URLs the run pinned.
 * @param {Object} [options.report] What verify-snapshot.js reported (see src/verify.js), unless the files didn't pass
 *   or couldn't be checked.
 * @param {Object<string, string>} [options.batches] The link to each chain's batch file, by chain ID, if uploaded.
 * @returns {string} The message.
 */
export function slackMessage({ snapshotResult, generated, period, runUrl, repoUrl, urls, report, batches = {} }) {
  const month = period || "an unresolved period";
  const again = "run the workflow again (Actions → Monthly Snapshot → Run workflow)";
  if (snapshotResult !== "success") {
    if (generated) {
      return [
        `:warning: *The PNK snapshots for ${month} are generated and pinned, but the run did not finish* (${link(
          runUrl,
          "what stopped it"
        )})`,
        `They were not verified: don't seed yet. To finish, ${again}: a second run makes the same files.`,
      ].join("\n");
    }
    return snapshotResult === "cancelled"
      ? [
          `:warning: *The PNK snapshot run for ${month} was cancelled* (${link(runUrl, "the run")})`,
          `It did not finish generating the snapshots. To generate them, ${again}.`,
        ].join("\n")
      : [
          `:x: *The PNK snapshot run for ${month} failed* (${link(runUrl, "what stopped it")})`,
          `It did not finish generating the snapshots. Once that is fixed, ${again}: a second run makes the same files.`,
        ].join("\n");
  }

  const rerun = `re-run the \`verify\` job from ${link(
    runUrl,
    "the run's page"
  )} (hover over it, then the re-run icon)`;
  if (!report) {
    return [
      `:x: *The PNK snapshots for ${month} are pinned, but were NOT verified: don't seed them* (${link(
        runUrl,
        "what stopped the verification"
      )})`,
      ...urls.map((url) => `• ${link(url, url.split("/").pop())}`),
      `Either a file is wrong, or it couldn't be checked. Someone has to look at the \`verify\` job's log. If only a download or an RPC failed, ${rerun}.`,
    ].join("\n");
  }

  const { status, chains } = report;
  const drops = chains.map(({ network, week, amount, symbol, seeded }, i) => {
    const file = urls[i] ? ` (${link(urls[i], "snapshot")})` : "";
    return `• ${network}, week ${week}: *${display(amount)} ${symbol}*${file}${seeded ? ", already seeded" : ""}`;
  });
  const warnings = chains
    .filter(({ warnings: count }) => count)
    .map(
      ({ network }) =>
        `:warning: The Safe on ${network} has a module or a transaction guard, which it isn't expected to have: read the \`verify\` job's log before signing.`
    );
  const left = chains.filter(({ seeded }) => !seeded);
  const bySafe = left.some(({ seeder }) => seeder === "safe");
  const debank = `Compare the KIP-86 total on ${link(runUrl, "the run's page")} with ${link(
    DEBANK_URL,
    "DeBank"
  )}. It is only close, as DeBank shows today's holdings.`;
  const court = "Open the kleros/court PR that adds the two snapshots, so that jurors can claim.";
  const message = (icon, title, linkText, ...lines) =>
    [`${icon} *${title}* (${link(runUrl, linkText)})`, ...drops, ...warnings, "", ...lines].join("\n");

  if (!left.length) {
    return message(
      ":white_check_mark:",
      `The PNK snapshots for ${month} are generated, pinned and verified`,
      "the run",
      "Both weeks are already seeded with these files, so there is nothing to sign. Open the kleros/court PR if it isn't merged yet."
    );
  }

  if (status === "blocked") {
    return message(
      ":x:",
      `The PNK snapshots for ${month} are verified, but the Safe can't seed them: that would fail, or couldn't be simulated`,
      "why",
      `Nobody signs anything until someone has found out why: the \`verify\` job's log says what is wrong. Once it is fixed, ${rerun}: a new message says what to sign.`
    );
  }

  if (status === "unfunded") {
    const short = left.filter(({ problem }) => problem === "funds");
    return message(
      ":warning:",
      `The PNK snapshots for ${month} are generated, pinned and verified, but the Safe needs funding`,
      "figures and files",
      ...short.map(
        ({ network, missing, symbol }) =>
          `*Missing:* ${display(missing, { up: true })} ${symbol} in the Safe on ${network}`
      ),
      "",
      "*What to do now*",
      ...numbered([
        debank,
        `Fund the Safe on ${and(
          short.map(({ network }) => network)
        )}, and execute everything that takes, bridging and wrapping included.`,
        `Then ${rerun}: a new message says what to sign. Nobody signs a seeding before that.`,
        court,
      ])
    );
  }

  const readme = `${repoUrl}/blob/master/snapshots/README.md`;
  // chained, so that a step that fails stops there rather than checking with old code
  const command = [
    "```",
    escape(
      [
        "git switch master && git pull &&",
        "YARN_ENABLE_SCRIPTS=false yarn install --immutable &&",
        "cd snapshots &&",
        `node verify-snapshot.js ${urls.map((url) => `\\\n  ${url}`).join(" ")}`,
      ].join("\n")
    ),
    "```",
  ].join("\n");
  const run = `runs this in their own clone of the repository (${link(
    `${readme}#verifying-snapshots-before-seeding`,
    "first time? set it up"
  )}; it needs no key)`;
  const title = `The PNK snapshots for ${month} are generated, pinned and verified`;

  if (!bySafe) {
    return message(
      ":white_check_mark:",
      title,
      "figures and files",
      "*What to do now*",
      ...numbered([
        debank,
        `Someone other than the person who seeds ${run}, and sends them directly what it prints:\n${command}`,
        "The owner of the MerkleRedeems, once it has been sent the PNK, seeds the drops with the steps that command prints, and signs only what matches them.",
        court,
      ])
    );
  }

  const needed = and(left.map(({ network, threshold, owners }) => `${threshold} of ${owners} on ${network}`));
  const files = left.map(({ chainId, network, period: month_, nonce, safeTxHash, builder }) => {
    const name = `safe-${network.toLowerCase()}-${month_}.json`;
    const file = batches[chainId] ? link(batches[chainId], name) : `\`${name}\``;
    return `    • ${network}: ${file} into ${link(
      builder,
      "its Transaction Builder"
    )}, nonce ${nonce}, safeTxHash\n      \`${safeTxHash}\``;
  });
  return message(
    ":white_check_mark:",
    title,
    "figures and files",
    "*What to do now*",
    ...numbered([
      debank,
      `At least one signer ${run}, and posts here the three hashes it prints for each chain (domain hash, message hash, safeTxHash):\n${command}`,
      `If each safeTxHash is the same as below, a signer saves each file (that needs a GitHub login; step 2 also writes it in \`snapshots/.cache/\`), drags it into the Transaction Builder, then Create batch and Send batch. They change nothing, and don't pay the fee from the Safe:\n${files.join(
        "\n"
      )}`,
      `Every signer, that one included, compares with the hashes *posted in step 2*, and signs only if they match: the safeTxHash in Safe, and the domain and message hashes on their device. It takes ${needed}. The last one chooses "No, later", then any of them executes it.`,
      court,
    ]),
    "",
    "*Don't skip step 2.* The hashes above were worked out on GitHub; a signer's own run shows they are really the ones of these files. It doesn't show that the files themselves are right: that is what step 1 and the run's own checks are for.",
    `If Safe gives a transaction another nonce, its hash won't match. Execute or reject what is queued before it, then ${rerun} for the new hashes.`
  );
}
