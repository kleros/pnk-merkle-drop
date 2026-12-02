import assert from "assert/strict";
import { describe, it } from "node:test";
import { CHAINS } from "../src/config.js";
import { BigNumber } from "ethers";
import { executionSteps, seedingInstructions, seedingTransaction, trezorOnePages } from "../src/seeding.js";

// Ethereum's September 2026 drop, from the published snapshot-2026-09.json, seeded as week 67 in
// 0x2a753bce2f6fe061f69767d1f55880888bcee4bbbe58ce5c025d9aa8e4d5434f.
const september = {
  week: 67,
  root: "0x091d2f0acb2fc4bb9e4d7aa50b5072ecf64de9f83cb2195dcd0beb84be22bed0",
  amount: "3119959493871731907175751",
};

describe("seeding transaction", () => {
  it("is the calldata the September 2026 drop was seeded with", () => {
    assert.equal(
      seedingTransaction(september).data,
      "0x4cd488ab0000000000000000000000000000000000000000000000000000000000000043091d2f0acb2fc4bb9e4d7aa50b5072ecf64de9f83cb2195dcd0beb84be22bed00000000000000000000000000000000000000000000294ad57d32e7ca7eb2547"
    );
  });

  it("prints the link and the Trezor One's screens for the September 2026 seeding, line for line", () => {
    const [mainnet] = CHAINS;
    const data = seedingTransaction(september).data;
    assert.deepEqual(seedingInstructions({ ...mainnet, ...september }), [
      `http://127.0.0.1:8765/?chainId=1&to=0xdbc3088Dfebc3cc6A84B0271DaDe2696DB00Af38&data=${data}`,
      'Trezor One: "Send message to" 0xdbc3088Dfebc3cc6A84B0271DaDe2696DB00Af38, then "Transaction data:"',
      "  4CD488AB00000000 0000000000000000 0000000000000000   ... 24/100 bytes",
      "  0000000000000000 00000043091D2F0A CB2FC4BB9E4D7AA5   ... 48/100 bytes",
      "  0B5072ECF64DE9F8 3CB2195DCD0BEB84 BE22BED000000000   ... 72/100 bytes",
      "  0000000000000000 0000000000000000 000294AD57D32E7C   ... 96/100 bytes",
      "  A7EB2547                                             100/100 bytes",
    ]);
  });

  it("seeds Gnosis on Gnosis's chain ID, at Gnosis's MerkleRedeem, checksummed the way the device shows it", () => {
    const [, gnosis] = CHAINS;
    const lines = seedingInstructions({ ...gnosis, merkleRedeem: gnosis.merkleRedeem.toLowerCase(), ...september });
    assert.equal(
      lines[0],
      `http://127.0.0.1:8765/?chainId=100&to=0xf1a9589880dbf393f32a5b2d5a0054fa10385074&data=${
        seedingTransaction(september).data
      }`
    );
    assert.equal(
      lines[1],
      'Trezor One: "Send message to" 0xf1A9589880DbF393F32A5b2d5a0054Fa10385074, then "Transaction data:"'
    );
  });

  it("pages the data the way a Trezor One does, whatever the length", () => {
    // 100 bytes take five pages of 24; a page short of three lines leaves them out
    assert.equal(trezorOnePages(seedingTransaction(september).data).length, 5);
    assert.deepEqual(trezorOnePages(`0x${"ab".repeat(8)}${"cd".repeat(3)}`), [
      `${"AB".repeat(8)} ${"CD".repeat(3)}`.padEnd(50) + "   11/11 bytes",
    ]);
    assert.deepEqual(trezorOnePages(`0x${"01".repeat(24)}`), [
      `${"01".repeat(8)} ${"01".repeat(8)} ${"01".repeat(8)}   24/24 bytes`,
    ]);
  });
});

describe("execution steps", () => {
  const [mainnet, gnosis] = CHAINS;
  // The October 2026 seedings, as cli.js printed them on 2026-11-01.
  const ethereum = {
    ...mainnet,
    week: 68,
    root: "0x3c4e12574473f45ba03a02bf4987d02427e6703f1c38bb54dd41f0108ca5f3bf",
    amount: BigNumber.from("2921589957683974625773330"),
    status: "unseeded",
    file: ".cache/snapshot-2026-10.json",
  };
  const xdai = {
    ...gnosis,
    week: 63,
    root: "0xdbdf13a7bee2200de04a0f2100f0022db7c04cfb4e7f96e33c575014dbcdc5d4",
    amount: BigNumber.from("324621106409330513974814"),
    status: "unseeded",
    file: ".cache/xdai-snapshot-2026-10.json",
  };
  const seeded = (seeding) => ({ ...seeding, status: "seeded" });
  const steps = (lines) => lines.filter((line) => line.startsWith("  ["));
  const serve =
    "  [Pre-req] In a second terminal, from snapshots/, serve the page the links open, for these files only:";
  // the command that serves it, on the line after
  const command = (lines) => lines[lines.indexOf(serve) + 1];
  const approvePnk =
    "  [Pre-req] The owner holds at least 2921589.95768397462577333 PNK on Ethereum, approved to its MerkleRedeem";
  const seedEthereum =
    "  [1] Seed week 68 on Ethereum: open the link in the browser that has the wallet, Check, then Send";
  const bridge = "  [2] Bridge 324621.106409330513974814 PNK to Gnosis: https://bridge.gnosischain.com/";
  const wrap = "  [3] Wrap it, xPNK -> stPNK: https://court.kleros.io";
  const approveStPnk =
    "  [Pre-req] The owner holds at least 324621.106409330513974814 stPNK on Gnosis, approved to its MerkleRedeem";
  const seedGnosis = "  [4] Seed week 63 on Gnosis: open the link in the browser that has the wallet, Check, then Send";

  it("seeds Ethereum, bridges Gnosis's share and wraps it, then seeds Gnosis, in that order", () => {
    const lines = executionSteps([ethereum, xdai]);
    // what the device is checked against, once, above the steps
    assert.deepEqual(lines.slice(0, 3), [
      "Execution Steps:",
      `  On the Trezor, "Send message to" the address and all 5 data pages have to match a second person's verify-snapshot.js output.`,
      `  Reject an amount in place of "message" (a transfer, not a seeding), or a single data page (firmware before 1.14.1: update it).`,
    ]);
    assert.deepEqual(steps(lines), [serve, approvePnk, seedEthereum, bridge, wrap, approveStPnk, seedGnosis]);
    assert.equal(command(lines), "      node sign.js .cache/snapshot-2026-10.json .cache/xdai-snapshot-2026-10.json");
    // under each seeding, its link and what the device shows
    const indented = (seeding) => seedingInstructions(seeding).map((line) => `      ${line}`);
    assert.deepEqual(lines.slice(lines.indexOf(seedEthereum) + 1, lines.indexOf(bridge)), indented(ethereum));
    assert.deepEqual(lines.slice(lines.indexOf(seedGnosis) + 1), indented(xdai));
    assert.equal(
      lines[lines.indexOf(seedEthereum) + 1],
      "      http://127.0.0.1:8765/?chainId=1&to=0xdbc3088Dfebc3cc6A84B0271DaDe2696DB00Af38&data=0x4cd488ab00000000000000000000000000000000000000000000000000000000000000443c4e12574473f45ba03a02bf4987d02427e6703f1c38bb54dd41f0108ca5f3bf000000000000000000000000000000000000000000026aabb57e82918b5b4712"
    );
    assert.equal(
      lines[lines.indexOf(seedGnosis) + 1],
      "      http://127.0.0.1:8765/?chainId=100&to=0xf1A9589880DbF393F32A5b2d5a0054Fa10385074&data=0x4cd488ab000000000000000000000000000000000000000000000000000000000000003fdbdf13a7bee2200de04a0f2100f0022db7c04cfb4e7f96e33c575014dbcdc5d40000000000000000000000000000000000000000000044bdbed52af3ba26961e"
    );
  });

  it("leaves out what is done already", () => {
    // sign.js only needs the files of the weeks left to seed
    assert.equal(
      command(executionSteps([seeded(ethereum), xdai])),
      "      node sign.js .cache/xdai-snapshot-2026-10.json"
    );
    assert.equal(command(executionSteps([ethereum, seeded(xdai)])), "      node sign.js .cache/snapshot-2026-10.json");
    assert.deepEqual(steps(executionSteps([seeded(ethereum), xdai])), [
      serve,
      "  [1] Week 68 on Ethereum is already seeded with this exact root: nothing to sign.",
      bridge,
      wrap,
      approveStPnk,
      seedGnosis,
    ]);
    // a seeded Gnosis week needs no bridging either
    assert.deepEqual(steps(executionSteps([ethereum, seeded(xdai)])), [
      serve,
      approvePnk,
      seedEthereum,
      "  [4] Week 63 on Gnosis is already seeded with this exact root: nothing to sign.",
    ]);
    assert.deepEqual(executionSteps([seeded(ethereum), seeded(xdai)]), [
      "Execution Steps:",
      "  [1] Week 68 on Ethereum is already seeded with this exact root: nothing to sign.",
      "  [4] Week 63 on Gnosis is already seeded with this exact root: nothing to sign.",
    ]);
    // verify-snapshot.js given one chain's file
    assert.deepEqual(steps(executionSteps([xdai])), [serve, bridge, wrap, approveStPnk, seedGnosis]);
  });

  it("has steps for one Ethereum and one Gnosis seeding only, each from its snapshot file", () => {
    assert.throws(() => executionSteps([ethereum, { ...ethereum }]), /Ethereum and Gnosis seedings only/);
    assert.throws(() => executionSteps([{ ...ethereum, chainId: 42161 }]), /Ethereum and Gnosis seedings only/);
    assert.throws(
      () => executionSteps([ethereum, { ...xdai, file: undefined }]),
      /Gnosis seeding has no snapshot file/
    );
    // a seeded week needs none
    assert.doesNotThrow(() => executionSteps([ethereum, seeded({ ...xdai, file: undefined })]));
  });
});
