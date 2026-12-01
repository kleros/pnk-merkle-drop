import { utils } from "ethers";

/*
 * The transaction that seeds a chain's drop, written out the way the owner's Trezor One shows it, so that a
 * signer can hold the device's screens against values computed from the verified files rather than against a
 * web page or the run that produced them. What it shows was read from its legacy firmware (1.14.1, in
 * trezor/trezor-firmware); see "Signing" in the README.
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

// The drop's chains: their name, the token each chain's MerkleRedeem distributes, and where their
// transactions are listed.
const NETWORKS = {
  1: { name: "Ethereum", token: "PNK", explorer: "https://etherscan.io/tx/" },
  100: { name: "Gnosis", token: "stPNK", explorer: "https://gnosisscan.io/tx/" },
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
 * @param {object[]} seedings The period's seedings, as chains of CHAINS with the week, root and amount each
 *   seeds, its status: "seeded" when the week already has the root, "unseeded" otherwise, and the snapshot
 *   `file` it comes from, which `node sign.js` is started with.
 * @returns {string[]} The lines to print.
 */
export function executionSteps(seedings) {
  const [mainnet, gnosis] = [1, 100].map((chainId) => seedings.find((seeding) => seeding.chainId === chainId));
  if (seedings.some((seeding) => seeding !== mainnet && seeding !== gnosis)) {
    throw new Error("There are execution steps for Ethereum and Gnosis seedings only, one of each");
  }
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
