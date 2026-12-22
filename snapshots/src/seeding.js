import { utils } from "ethers";
import { basename, dirname, join } from "path";
import {
  MULTI_SEND_CALL_ONLY,
  methodCall,
  safeTransaction,
  safeTxHashes,
  transactionBuilderBatch,
  transactionBuilderLink,
} from "./safe.js";

/*
 * The transaction that seeds a chain's drop, written out the way the owner's Trezor One shows it, so that a
 * signer can hold the device's screens against values computed from the verified files rather than against a
 * web page or the run that produced them. What it shows was read from its legacy firmware (1.14.1, in
 * trezor/trezor-firmware); see "Signing" in the README. When a Safe owns the MerkleRedeems, the seedings are
 * Safe transactions instead, for its owners to sign (see "Seeding from a Safe" in the README).
 */

export const SEED_ALLOCATIONS = "seedAllocations(uint256,bytes32,uint256)";
const seedInterface = new utils.Interface([`function ${SEED_ALLOCATIONS}`]);

// The port `node sign.js` serves the seeding page on, on 127.0.0.1 only.
export const SIGNER_PORT = 8765;

/** The link that opens the seeding page on a seeding transaction (see src/signer/seed.js). */
export const signerUrl = ({ chainId, merkleRedeem, data }) =>
  `http://127.0.0.1:${SIGNER_PORT}/?chainId=${chainId}&to=${merkleRedeem}&data=${data}`;

/**
 * The data the way a Trezor One shows it, from firmware 1.14.1 on: pages of up to 24 bytes, as three lines of
 * 8 bytes in uppercase hex, each page followed by how far into the data it reaches (layoutEthereumData in
 * trezor/trezor-firmware legacy/firmware/ethereum.c). It shows up to 5 pages, all of a seeding's 100 bytes;
 * firmware before 1.14.1 shows the first page only.
 */
export function trezorOnePages(data) {
  const hex = data.slice(2).toUpperCase();
  const length = hex.length / 2;
  const pages = [];
  for (let start = 0; start < length; start += 24) {
    const end = Math.min(start + 24, length);
    const lines = [];
    for (let line = start; line < end; line += 8) lines.push(hex.slice(line * 2, Math.min(line + 8, end) * 2));
    pages.push(`${lines.join(" ").padEnd(50)}   ${end < length ? "... " : ""}${end}/${length} bytes`);
  }
  return pages;
}

// The drop's chains: their name, the token each chain's MerkleRedeem distributes, where their
// transactions are listed, and the short name Safe{Wallet}'s links give them (EIP-3770).
const NETWORKS = {
  1: { name: "Ethereum", token: "PNK", explorer: "https://etherscan.io/tx/", shortName: "eth" },
  100: { name: "Gnosis", token: "stPNK", explorer: "https://gnosisscan.io/tx/", shortName: "gno" },
};

export function networkOf(chainId) {
  const network = NETWORKS[chainId];
  if (!network) throw new Error(`No known network name for chain ${chainId} — add it to NETWORKS`);
  return network;
}

/**
 * The chains as the seeding page knows them, from CHAINS in config.js, each with the root and amount of the
 * snapshot files `node sign.js` was started with: the server hands them to the page, which refuses any link that
 * doesn't seed one of those at the chain's MerkleRedeem, from its owner.
 *
 * @param {object[]} seedings The snapshot files' seedings, as `{ chainId, root, amount }`.
 */
export const signerChains = (chains, seedings) =>
  Object.fromEntries(
    chains.map(({ chainId, merkleRedeem, owner, token }) => {
      const { name, token: symbol, explorer } = networkOf(chainId);
      return [
        chainId,
        {
          name,
          symbol,
          explorer,
          merkleRedeem: utils.getAddress(merkleRedeem),
          owner: utils.getAddress(owner),
          token: utils.getAddress(token),
          seedings: seedings
            .filter((seeding) => seeding.chainId === chainId)
            .map(({ root, amount }) => ({ root: root.toLowerCase(), amount: amount.toString() })),
        },
      ];
    })
  );

/** The seeding transaction's calldata. */
export function seedingTransaction({ week, root, amount }) {
  return { data: seedInterface.encodeFunctionData("seedAllocations", [week, root, amount]) };
}

/**
 * A seeding's link to the seeding page, on a line of its own so it can be copied whole, then what the owner's
 * Trezor One shows for it: the address it sends to ("message" is how it shows a transaction of no value), then
 * the data, which is the whole call, `seedAllocations` and its week, root and amount.
 *
 * @returns {string[]} The lines to print, under the seeding's step.
 */
export function seedingInstructions({ chainId, merkleRedeem, week, root, amount }) {
  const { data } = seedingTransaction({ week, root, amount });
  return [
    signerUrl({ chainId, merkleRedeem, data }),
    `Trezor One: "Send message to" ${utils.getAddress(merkleRedeem)}, then "Transaction data:"`,
    ...trezorOnePages(data).map((page) => `  ${page}`),
  ];
}

/**
 * The steps that make a period's drop claimable, in the order they have to happen: seed Ethereum, bridge
 * Gnosis's share and wrap it into stPNK, then seed Gnosis. Each seeding is a link to the page `node sign.js`
 * serves, followed by what the device has to show. A week already seeded with its root has nothing to sign,
 * and Gnosis's then needs no bridging either.
 *
 * When a Safe owns the MerkleRedeems, its owners sign Safe transactions instead: see safeExecutionSteps.
 *
 * @param {object[]} seedings The period's seedings, as chains of CHAINS with the week, root and amount each
 *   seeds, its status: "seeded" when the week already has the root, "unseeded" otherwise, the snapshot
 *   `file` it comes from, which `node sign.js` is started with, and the `seeder` assertSeeder found. When a
 *   Safe seeds them, cli.js also gives `unready`, what keeps the Safe from paying for a seeding yet, if
 *   anything does: that seeding's batch file and hashes are left out, for verify-snapshot.js to give.
 * @param {object} [options]
 * @param {string} [options.period] The period, as `YYYY-MM`, which a Safe's batch files are named after.
 * @returns {string[]} The lines to print.
 */
export function executionSteps(seedings, { period } = {}) {
  const [mainnet, gnosis] = [1, 100].map((chainId) => seedings.find((seeding) => seeding.chainId === chainId));
  if (seedings.some((seeding) => seeding !== mainnet && seeding !== gnosis)) {
    throw new Error("There are execution steps for Ethereum and Gnosis seedings only, one of each");
  }
  if (seededBySafe(seedings)) return safeExecutionSteps(seedings, period);
  const holds = (seeding) => {
    const { name, token } = networkOf(seeding.chainId);
    const amount = utils.formatEther(seeding.amount);
    return `  [Pre-req] The owner holds at least ${amount} ${token} on ${name}, approved to its MerkleRedeem`;
  };
  const step = (number, seeding) => {
    const { name } = networkOf(seeding.chainId);
    if (seeding.status === "seeded") {
      return [`  [${number}] Week ${seeding.week} on ${name} is already seeded with this exact root: nothing to sign.`];
    }
    return [
      `  [${number}] Seed week ${seeding.week} on ${name}: open the link in the browser that has the wallet, Check, then Send`,
      ...seedingInstructions(seeding).map((line) => `      ${line}`),
    ];
  };

  const lines = ["Execution Steps:"];
  const unseeded = seedings.filter(({ status }) => status !== "seeded");
  if (unseeded.length) {
    const files = unseeded.map(({ chainId, file }) => {
      if (!file) throw new Error(`The ${networkOf(chainId).name} seeding has no snapshot file to start sign.js with`);
      return file;
    });
    lines.push(
      `  On the Trezor, "Send message to" the address and all 5 data pages have to match a second person's verify-snapshot.js output.`,
      `  Reject an amount in place of "message" (a transfer, not a seeding), or a single data page (firmware before 1.14.1: update it).`,
      "  [Pre-req] In a second terminal, from snapshots/, serve the page the links open, for these files only:",
      // the command on a line of its own, so it can be copied up to the end of the line
      `      node sign.js ${files.join(" ")}`
    );
  }
  if (mainnet) {
    if (mainnet.status !== "seeded") lines.push(holds(mainnet));
    lines.push(...step(1, mainnet));
  }
  if (gnosis) {
    if (gnosis.status !== "seeded") {
      lines.push(
        `  [2] Bridge ${utils.formatEther(gnosis.amount)} PNK to Gnosis: https://bridge.gnosischain.com/`,
        "  [3] Wrap it, xPNK -> stPNK: https://court.kleros.io",
        holds(gnosis)
      );
    }
    lines.push(...step(4, gnosis));
  }
  return lines;
}

/**
 * Whether a Safe seeds these seedings: cli.js and verify-snapshot.js give each the `seeder` assertSeeder found
 * on-chain, and a seeding without one is seeded from the owner's own account. Both MerkleRedeems are handed to the
 * Safe in one go (see "Seeding from a Safe" in the README), so one of each is refused.
 */
function seededBySafe(seedings) {
  const kinds = new Set(seedings.map(({ seeder }) => (seeder ? seeder.kind : "account")));
  if (kinds.size > 1) {
    throw new Error("A Safe owns one chain's MerkleRedeem and an account the other's: hand both to the Safe first");
  }
  return kinds.has("safe");
}

/**
 * The two calls a Safe seeds a week with, each as methodCall returns it: the token's approve, of exactly the drop, to
 * the MerkleRedeem, then seedAllocations. Both what the owners sign and what the run simulates are built from these.
 */
export const safeSeedingCalls = ({ token, merkleRedeem, week, root, amount }) => [
  methodCall(token, "approve", [merkleRedeem, amount]),
  methodCall(merkleRedeem, "seedAllocations", [week, root, amount]),
];

/**
 * The Safe transaction that seeds each chain's week left to seed, a batch of two calls: the token's approve, of
 * exactly the drop, to the chain's MerkleRedeem, then seedAllocations, which takes the drop from the Safe and so
 * uses the approval up. The Safe has to hold the drop, and is left with no allowance behind. Safe{Wallet} sends a
 * batch as a delegatecall to MultiSendCallOnly (see safeTransaction in src/safe.js).
 * None for a seeding the Safe can't pay for yet: signed, it would hold up the Safe's queue at its nonce.
 */
function safeSeedings(seedings, period) {
  const match = /^(\d{4})-(\d{2})$/.exec(period ?? "");
  if (!match) throw new Error(`Seeding from a Safe takes the period, as YYYY-MM, to name its files: got ${period}`);
  // the period's end rather than the run's time, so that every run and verify-snapshot.js write the same file
  const createdAt = Date.UTC(Number(match[1]), Number(match[2]), 1);
  return seedings
    .filter(({ status, unready }) => status !== "seeded" && !unready)
    .map((seeding) => {
      const { chainId, owner: safe, seeder, week, root, amount, merkleRedeem, token, file } = seeding;
      const { name } = networkOf(chainId);
      if (!file) throw new Error(`The ${name} seeding has no snapshot file to write its batch next to`);
      const calls = safeSeedingCalls({ token, merkleRedeem, week, root, amount });
      const transaction = safeTransaction(calls);
      return {
        seeding,
        calls,
        transaction,
        hashes: safeTxHashes({ chainId, safe, nonce: seeder.nonce, ...transaction }),
        path: join(dirname(file), `safe-${name.toLowerCase()}-${period}.json`),
        batch: transactionBuilderBatch({
          chainId,
          safe,
          name: `PNK drop ${period}, ${name} week ${week}`,
          description: `Approves and seeds week ${week} on ${name} with the drop of ${basename(file)}.`,
          createdAt,
          calls,
        }),
      };
    });
}

/**
 * The files the seedings are signed from: when a Safe seeds them, a Transaction Builder batch for each Safe
 * transaction, to write next to its snapshot file, once the Safe can pay for it. None when the owner's account
 * seeds them. Each comes with its chain and the safeTxHash of its transaction at the Safe's next nonce.
 *
 * @returns {{ chainId: number, path: string, contents: string, safeTxHash: string }[]}
 */
export function seedingFiles(seedings, { period } = {}) {
  if (!seededBySafe(seedings)) return [];
  return safeSeedings(seedings, period).map(({ seeding, path, batch, hashes }) => ({
    chainId: seeding.chainId,
    path,
    contents: `${JSON.stringify(batch, null, 2)}\n`,
    safeTxHash: hashes.safeTxHash,
  }));
}

/**
 * The steps when a Safe owns the MerkleRedeems: for each chain, what the Safe has to hold, its transaction,
 * imported into the Transaction Builder from the batch file, both calls the way the Builder shows them, and the
 * hashes the owners' devices show when they sign it, at the Safe's next nonce, once the Safe can pay for it. The
 * chains don't wait on each other.
 */
function safeExecutionSteps(seedings, period) {
  const plans = safeSeedings(seedings, period);
  const lines = ["Execution Steps:"];
  if (plans.length) {
    // Safe{Wallet} offers the owner whose signature completes the threshold to execute the transaction at once,
    // which approves it on-chain (a pre-validated signature) through an execTransaction their device shows instead.
    lines.push(
      "  Each seeding is one Safe transaction of two actions: it approves the drop to the MerkleRedeem, then seeds the",
      "  week, which takes exactly that. Safe{Wallet} sends a batch as a delegate call to its batching contract,",
      `  MultiSendCallOnly 1.4.1, ${MULTI_SEND_CALL_ONLY}: don't sign a delegate call to any other address.`,
      "  Whoever creates it leaves the approval's amount as imported where Safe{Wallet} offers to edit it, and doesn't",
      "  pay the fee from the Safe: either makes another transaction, with other hashes than those below.",
      "  Each owner checks both actions in Safe{Wallet} against a second person's verify-snapshot.js output, and signs",
      "  only if Safe{Wallet} shows its safeTxHash and their device its domain and message hashes (or, on a device that",
      '  shows the fields, its to, data, operation 1 and nonce). The last owner to sign chooses "No, later": executing',
      "  at once would approve it without these hashes. Then any owner executes it. Once the last owner has signed,",
      "  anyone can execute the seeding whenever the Safe can pay, and only a transaction executed first at its nonce,",
      "  such as a rejection, cancels it. The hashes are for the Safe's next nonce: if Safe{Wallet} gives the",
      "  transaction a later one, run verify-snapshot.js again once the transactions before it are executed."
    );
  }
  [1, 100].forEach((chainId, i) => {
    const seeding = seedings.find((candidate) => candidate.chainId === chainId);
    if (!seeding) return;
    const { name, token: symbol, shortName } = networkOf(chainId);
    if (seeding.status === "seeded") {
      lines.push(
        `  [${i + 1}] Week ${seeding.week} on ${name} is already seeded with this exact root: nothing to sign.`
      );
      return;
    }
    const { owner: safe, seeder, week, amount } = seeding;
    lines.push(
      `  [Pre-req] The Safe holds at least ${utils.formatEther(amount)} ${symbol} on ${name}`,
      `  [${i + 1}] Seed week ${week} on ${name}, as the Safe ${utils.getAddress(safe)} (` +
        `${seeder.threshold} of ${seeder.owners.length} owners sign):`
    );
    // nothing to import or sign until the Safe can pay, which cli.js found it can't yet, or couldn't check
    if (seeding.unready) {
      lines.push(
        "      Its batch file and hashes come from verify-snapshot.js, once the Safe can pay for it (⚠ above)."
      );
      return;
    }
    const { calls, transaction, hashes, path } = plans.find((plan) => plan.seeding === seeding);
    // what each address the calls name is
    const known = new Map([
      [utils.getAddress(seeding.merkleRedeem), `${name}'s MerkleRedeem`],
      [utils.getAddress(seeding.token), symbol],
    ]);
    const shown = (type, input, value) => {
      if (type === "address") return `${value} (${known.get(value) ?? "unknown"})`;
      if (type === "uint256" && input !== "_week") return `${value} (${utils.formatEther(value)})`;
      return value;
    };
    lines.push(
      `      In its Transaction Builder, drag in ${path}, then Create batch and Send batch:`,
      `      ${transactionBuilderLink(shortName, safe)}`
    );
    calls.forEach(({ to, transaction: { contractMethod, contractInputsValues: values } }, call) => {
      lines.push(`      ${call + 1}. ${contractMethod.name}, on ${known.get(to) ?? "unknown"} ${to}`);
      for (const { name: input, type } of contractMethod.inputs) {
        lines.push(`           ${input}: ${shown(type, input, values[input])}`);
      }
    });
    lines.push(
      `      As its transaction ${seeder.nonce}, a delegate call to MultiSendCallOnly ${transaction.to} with no value:`,
      `           data:         ${transaction.data}`,
      `           domain hash:  ${hashes.domainHash}`,
      `           message hash: ${hashes.messageHash}`,
      `           safeTxHash:   ${hashes.safeTxHash}`
    );
  });
  return lines;
}
