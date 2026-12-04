import { utils } from "ethers";
import { basename, dirname, join } from "path";
import { OMNIBRIDGE, XPNK } from "./config.js";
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

function networkOf(chainId) {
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
 *   `file` it comes from, which `node sign.js` is started with, and the `seeder` assertSeeder found.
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
 * on-chain, and a seeding without one is seeded from the owner's own account. Both chains have to be seeded the
 * same way, since whoever seeds Ethereum bridges Gnosis's share to whoever seeds Gnosis.
 */
function seededBySafe(seedings) {
  const kinds = new Set(seedings.map(({ seeder }) => (seeder ? seeder.kind : "account")));
  if (kinds.size > 1) {
    throw new Error("A Safe owns one chain's MerkleRedeem and an account the other's: hand both to the Safe first");
  }
  return kinds.has("safe");
}

/**
 * The Safe transactions that seed a period's drops, one for each chain with a week left to seed. Ethereum's
 * seeds its drop and bridges Gnosis's share to the Safe that seeds Gnosis; Gnosis's, once that has arrived,
 * wraps it into stPNK and seeds Gnosis's drop. Each approves exactly what it spends, which PNK needs: a MiniMe
 * token, it refuses to change an allowance that isn't 0. Gnosis's share is bridged in the same transaction that
 * seeds Ethereum, so once Ethereum's week is seeded it isn't bridged again, and the transactions are only built
 * from both chains' seedings: from Ethereum's alone, Gnosis's share would never be bridged.
 */
function safeSeedings(seedings, period) {
  const match = /^(\d{4})-(\d{2})$/.exec(period ?? "");
  if (!match) throw new Error(`Seeding from a Safe takes the period, as YYYY-MM, to name its files: got ${period}`);
  // the period's end rather than the run's time, so that every run and verify-snapshot.js write the same file
  const createdAt = Date.UTC(Number(match[1]), Number(match[2]), 1);
  const [mainnet, gnosis] = [1, 100].map((chainId) => seedings.find((seeding) => seeding.chainId === chainId));
  if (!mainnet || !gnosis) {
    throw new Error("Seeding from a Safe takes both chains' files: Ethereum's transaction bridges Gnosis's share");
  }
  const unseeded = (seeding) => seeding !== undefined && seeding.status !== "seeded";

  const plans = [];
  if (unseeded(mainnet)) {
    const pnk = mainnet.token;
    const calls = [
      methodCall(pnk, "approve", [mainnet.merkleRedeem, mainnet.amount]),
      methodCall(mainnet.merkleRedeem, "seedAllocations", [mainnet.week, mainnet.root, mainnet.amount]),
    ];
    if (unseeded(gnosis)) {
      calls.push(
        methodCall(pnk, "approve", [OMNIBRIDGE, gnosis.amount]),
        methodCall(OMNIBRIDGE, "relayTokens", [pnk, gnosis.owner, gnosis.amount])
      );
    }
    plans.push({ seeding: mainnet, calls, bridges: unseeded(gnosis) });
  }
  if (unseeded(gnosis)) {
    const stPnk = gnosis.token;
    plans.push({
      seeding: gnosis,
      calls: [
        methodCall(XPNK, "approve", [stPnk, gnosis.amount]),
        methodCall(stPnk, "deposit", [gnosis.amount]),
        methodCall(stPnk, "approve", [gnosis.merkleRedeem, gnosis.amount]),
        methodCall(gnosis.merkleRedeem, "seedAllocations", [gnosis.week, gnosis.root, gnosis.amount]),
      ],
      bridges: false,
    });
  }

  return plans.map(({ seeding, calls, bridges }) => {
    const { chainId, owner: safe, seeder, week, file } = seeding;
    const { name } = networkOf(chainId);
    if (!file) throw new Error(`The ${name} seeding has no snapshot file to write its batch next to`);
    const transaction = safeTransaction(calls);
    return {
      seeding,
      calls,
      bridges,
      transaction,
      hashes: safeTxHashes({ chainId, safe, nonce: seeder.nonce, ...transaction }),
      path: join(dirname(file), `safe-${name.toLowerCase()}-${period}.json`),
      batch: transactionBuilderBatch({
        chainId,
        safe,
        name: `PNK drop ${period}, ${name} week ${week}`,
        description:
          `Seeds week ${week} on ${name} with the drop of ${basename(file)}` +
          (bridges ? ", and bridges Gnosis's share to the Safe that seeds Gnosis." : "."),
        createdAt,
        calls,
      }),
    };
  });
}

/**
 * The files the seedings are signed from: when a Safe seeds them, a Transaction Builder batch for each Safe
 * transaction, to write next to its snapshot file. None when the owner's account seeds them.
 *
 * @returns {{ path: string, contents: string }[]}
 */
export function seedingFiles(seedings, { period } = {}) {
  if (!seededBySafe(seedings)) return [];
  return safeSeedings(seedings, period).map(({ path, batch }) => ({
    path,
    contents: `${JSON.stringify(batch, null, 2)}\n`,
  }));
}

/**
 * The steps when a Safe owns the MerkleRedeems: for each chain, its Safe transaction, imported into the
 * Transaction Builder from the batch file, with every call the way the Builder shows it, and the hashes the
 * owners' devices show when they sign it, at the Safe's next nonce.
 */
function safeExecutionSteps(seedings, period) {
  const plans = safeSeedings(seedings, period);
  const [mainnet, gnosis] = [1, 100].map((chainId) => seedings.find((seeding) => seeding.chainId === chainId));
  // what each address the calls take is
  const known = new Map([
    [utils.getAddress(OMNIBRIDGE), "the OmniBridge"],
    [utils.getAddress(XPNK), "xPNK"],
  ]);
  for (const { chainId, merkleRedeem, token } of seedings) {
    const { name, token: symbol } = networkOf(chainId);
    known.set(utils.getAddress(merkleRedeem), `${name}'s MerkleRedeem`);
    known.set(utils.getAddress(token), symbol);
  }
  if (gnosis) known.set(utils.getAddress(gnosis.owner), "the Safe that seeds Gnosis, on Gnosis");
  const shown = (type, name, value) => {
    if (type === "address") return `${value} (${known.get(value) ?? "unknown"})`;
    if (type === "uint256" && name !== "_week") return `${value} (${utils.formatEther(value)})`;
    return value;
  };
  const unseeded = (seeding) => seeding !== undefined && seeding.status !== "seeded";
  const amount = (seeding) => utils.formatEther(seeding.amount);
  const done = (number, { week, chainId }) =>
    `  [${number}] Week ${week} on ${networkOf(chainId).name} is already seeded with this exact root: nothing to sign.`;

  const lines = ["Execution Steps:"];
  if (plans.length) {
    lines.push(
      "  Each Safe owner checks every call in Safe{Wallet} against a second person's verify-snapshot.js output, and",
      "  signs only if their device shows the hashes it prints, which are for the Safe's next nonce. If Safe{Wallet}",
      "  gives the batch a later one, run verify-snapshot.js again once the transactions before it are executed."
    );
  }
  if (mainnet) {
    if (unseeded(mainnet)) {
      const total = unseeded(gnosis) ? mainnet.amount.add(gnosis.amount) : mainnet.amount;
      lines.push(
        `  [Pre-req] The Safe holds at least ${utils.formatEther(total)} PNK on Ethereum` +
          (unseeded(gnosis) ? `: ${amount(mainnet)} to seed, ${amount(gnosis)} to bridge` : "")
      );
    } else {
      lines.push(done(1, mainnet));
    }
  }
  const bridged = plans.some(({ bridges }) => bridges);
  if (unseeded(gnosis) && !bridged) {
    lines.push(
      `  [Pre-req] The Safe holds at least ${amount(gnosis)} xPNK on Gnosis: the Safe's seeding of Ethereum's week ` +
        "bridged it, and if anything else seeded that week, bridge it first: https://bridge.gnosischain.com/"
    );
  }
  for (const { seeding, calls, hashes, path } of plans) {
    const { chainId, owner: safe, seeder, week } = seeding;
    const { shortName } = networkOf(chainId);
    const signers = `the Safe ${utils.getAddress(safe)} (${seeder.threshold} of ${seeder.owners.length} owners sign)`;
    lines.push(
      chainId === 1
        ? `  [1] Seed week ${week} on Ethereum${bridged ? " and bridge Gnosis's share" : ""}, as ${signers}:`
        : `  [2] Seed week ${week} on Gnosis, as ${signers}. It can be signed now, and executed once ` +
            (bridged ? `[1] has bridged the ${amount(gnosis)} PNK to it.` : "the Safe holds the xPNK."),
      `      In its Transaction Builder, drag in ${path}, then Create batch and Send batch:`,
      `      ${transactionBuilderLink(shortName, safe)}`
    );
    calls.forEach(({ to, transaction: { contractMethod, contractInputsValues } }, i) => {
      lines.push(`      ${i + 1}. ${contractMethod.name}, on ${known.get(to) ?? "unknown"} ${to}`);
      for (const { name: input, type } of contractMethod.inputs) {
        lines.push(`           ${input}: ${shown(type, input, contractInputsValues[input])}`);
      }
    });
    lines.push(
      `      As its transaction ${seeder.nonce}, a delegatecall to MultiSendCallOnly ${MULTI_SEND_CALL_ONLY}:`,
      `           domain hash:  ${hashes.domainHash}`,
      `           message hash: ${hashes.messageHash}`,
      `           safeTxHash:   ${hashes.safeTxHash}`
    );
  }
  if (gnosis && !unseeded(gnosis)) lines.push(done(2, gnosis));
  return lines;
}
