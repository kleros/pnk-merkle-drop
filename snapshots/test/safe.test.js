import assert from "assert/strict";
import { readFileSync } from "fs";
import { describe, it } from "node:test";
import { BigNumber, utils } from "ethers";
import { CHAINS, OMNIBRIDGE, XPNK } from "../src/config.js";
import { MULTI_SEND_CALL_ONLY, batchChecksum, safeTransaction, safeTxHashes } from "../src/safe.js";
import { executionSteps, seedingFiles } from "../src/seeding.js";

describe("Safe transactions", () => {
  it("computes a batch file's checksum the way the Transaction Builder does", () => {
    // the Builder's own test vector, from apps/tx-builder/src/lib/checksum.test.ts in safe-global/safe-wallet-monorepo
    const address = "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6";
    const method = (name, input, type) => ({
      inputs: [{ internalType: type, name: input, type }],
      name,
      payable: false,
    });
    const batch = {
      version: "1.0",
      chainId: "4",
      createdAt: 1646321521061,
      meta: {
        name: "test batch file",
        txBuilderVersion: "1.4.0",
        checksum: "",
        createdFromSafeAddress: "0xDF8a1Ce35c9a6ACE153B4e0767942f1E2291a1Aa",
        createdFromOwnerAddress: address,
      },
      transactions: [
        {
          to: address,
          value: "0",
          contractMethod: method("testAddress", "paramAddress", "address"),
          contractInputsValues: { paramAddress: address },
        },
        {
          to: address,
          value: "0",
          contractMethod: method("testBool", "paramBool", "bool"),
          contractInputsValues: { paramAddress: "", paramBool: "false" },
        },
        {
          to: address,
          value: "2000000000000000000",
          data: "0x42f4579000000000000000000000000049d4450977e2c95362c13d3a31a09311e0ea26a6",
        },
      ],
    };
    const checksum = "0x86c81826dbf7e8a37612153294cc85fdf5c81998dd0a44b86d945502a7eace7c";
    assert.equal(batchChecksum(batch), checksum);
    // whatever the order of its keys, its name, or the checksum it already has
    const reversed = Object.fromEntries(Object.entries(batch).reverse());
    reversed.meta = Object.fromEntries(Object.entries(batch.meta).reverse());
    assert.equal(batchChecksum(reversed), checksum);
    assert.equal(batchChecksum({ ...batch, meta: { ...batch.meta, name: "another", checksum } }), checksum);
    // but not the order of its transactions
    assert.notEqual(batchChecksum({ ...batch, transactions: [...batch.transactions].reverse() }), checksum);
  });

  it("packs and hashes a batch the way the treasury Safe's transaction 108 was, on-chain", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/safe-batch-2026-11-27.json", import.meta.url), "utf8"));
    const transaction = safeTransaction(fixture.calls);
    assert.deepEqual(transaction, { to: fixture.to, data: fixture.data, operation: fixture.operation });
    const { domainHash, safeTxHash } = safeTxHashes({
      chainId: fixture.chainId,
      safe: fixture.safe,
      nonce: fixture.nonce,
      ...transaction,
    });
    assert.equal(domainHash, fixture.domainSeparator);
    assert.equal(safeTxHash, fixture.safeTxHash);
  });
});

describe("seeding from a Safe", () => {
  const [mainnet, gnosis] = CHAINS;
  const SAFE = "0x86eAD908FB5d6F900ff109C9e26f79300f99271A";
  const owners = [
    "0xD77cfFa8D196242D95a7F48e9B02f21a5e8d3A1A",
    "0x0C120205a493ea0BBD71256073298ED2Ba629338",
    "0x00B5ADe4ac1fE9cCc08Addc2C10070642335117F",
    "0xb2a33ae0E07fD2ca8DBdE9545F6ce0b3234dc4e8",
    "0x14560fDEfDDE97b36a5102a846f8B846C368f7D5",
    "0x3786BAc0a5322aDB1De8EB6f0ef386183c5A445a",
    "0xE857132dB57a253fe80d41a184b85eed39347150",
  ];
  // The November 2026 drop as the treasury Safe would have seeded it, at its nonces 110 and 11. On forks of both
  // chains from the blocks before the real seeding, with the MerkleRedeems handed to it, these batch files went
  // through the Safe, whose getTransactionHash gave these safeTxHashes, and seeded the roots seeded on 2026-12-01.
  const ethereum = {
    ...mainnet,
    owner: SAFE,
    week: 69,
    root: "0xac9372b1dbac9641b364f1ffacc074e9cc791489ac66fdfac70fefb007fbf1d1",
    amount: BigNumber.from("2754101425474972269659722"),
    status: "unseeded",
    file: ".cache/snapshot-2026-11.json",
    seeder: { kind: "safe", threshold: 3, owners, nonce: 110 },
  };
  const xdai = {
    ...gnosis,
    owner: SAFE,
    week: 64,
    root: "0x4fe509f4b265271681aec994063875854e059ce78c95d1eca92da38b2a1d3bdd",
    amount: BigNumber.from("306011269497219141073302"),
    status: "unseeded",
    file: ".cache/xdai-snapshot-2026-11.json",
    seeder: { kind: "safe", threshold: 3, owners, nonce: 11 },
  };
  const period = "2026-11";
  const seeded = (seeding) => ({ ...seeding, status: "seeded" });
  const [ethereumAmount, gnosisAmount] = ["2754101425474972269659722", "306011269497219141073302"];
  const [pnk, stPnk] = [mainnet.token, gnosis.token].map(utils.getAddress);
  const [ethereumRedeem, gnosisRedeem] = [mainnet.merkleRedeem, gnosis.merkleRedeem].map(utils.getAddress);
  const batchOf = (file) => JSON.parse(file.contents);
  const callsOf = (file) =>
    batchOf(file).transactions.map(({ to, contractMethod, contractInputsValues }) => [
      to,
      contractMethod.name,
      ...Object.values(contractInputsValues),
    ]);
  const steps = (lines) => lines.filter((line) => /^ {2}\[/.test(line));

  it("seeds Ethereum and bridges Gnosis's share in one Safe transaction, then wraps and seeds Gnosis in another", () => {
    const [ethereumFile, gnosisFile] = seedingFiles([ethereum, xdai], { period });
    assert.equal(ethereumFile.path, ".cache/safe-ethereum-2026-11.json");
    assert.deepEqual(callsOf(ethereumFile), [
      [pnk, "approve", ethereumRedeem, ethereumAmount],
      [ethereumRedeem, "seedAllocations", "69", ethereum.root, ethereumAmount],
      [pnk, "approve", OMNIBRIDGE, gnosisAmount],
      [OMNIBRIDGE, "relayTokens", pnk, SAFE, gnosisAmount],
    ]);
    assert.equal(gnosisFile.path, ".cache/safe-gnosis-2026-11.json");
    assert.deepEqual(callsOf(gnosisFile), [
      [XPNK, "approve", stPnk, gnosisAmount],
      [stPnk, "deposit", gnosisAmount],
      [stPnk, "approve", gnosisRedeem, gnosisAmount],
      [gnosisRedeem, "seedAllocations", "64", xdai.root, gnosisAmount],
    ]);
    // to the Safe that seeds Gnosis, were it another than Ethereum's
    const other = "0xDc657fac185d00cDfA34a8378Bb87d586bf998F7";
    const [toOther] = seedingFiles([ethereum, { ...xdai, owner: other }], { period });
    assert.deepEqual(callsOf(toOther)[3], [OMNIBRIDGE, "relayTokens", pnk, other, gnosisAmount]);
  });

  it("writes batch files the Transaction Builder imports as they are, into the transactions whose hashes it prints", () => {
    const files = seedingFiles([ethereum, xdai], { period });
    const lines = executionSteps([ethereum, xdai], { period });
    const expected = [
      {
        chainId: "1",
        domainHash: "0x9e39b26329be5b95d8a4c05de1429a430e6c7334339a90c040e309dc38045a42",
        messageHash: "0x988bffdfa224f597258a27a7e9875a95f9d63db957d12c81b576eff2b9c13472",
        safeTxHash: "0xbb1f7bfb86a1b8b7858ece2ce26c23641daa1b484f576ddcb169ed30d9676e92",
      },
      {
        chainId: "100",
        domainHash: "0x92cc83737a2e88e9625a875442b0a713c32fc232f99139ce709066d411f4ab2a",
        messageHash: "0x110199b11b116a43ae9f87b3c37a98c3e12c6bbeaa68f058c0c856aa58499122",
        safeTxHash: "0xf795f2a72eb3bb90390c66556cba6b6b09258450953e9b3adcde7c779fad6687",
      },
    ];
    files.forEach((file, i) => {
      const batch = batchOf(file);
      assert.equal(batch.chainId, expected[i].chainId);
      assert.equal(batch.meta.createdFromSafeAddress, SAFE);
      // the period's end, so that every run and verify-snapshot.js write the same file
      assert.equal(batch.createdAt, Date.UTC(2026, 11, 1));
      // so the Builder doesn't warn that the file was changed
      assert.equal(batch.meta.checksum, batchChecksum(batch));
      // the Builder refuses numbers, and takes data over the method when a transaction has any
      for (const { value, data, contractInputsValues } of batch.transactions) {
        assert.equal(value, "0");
        assert.equal(data, null);
        assert.ok(Object.values(contractInputsValues).every((input) => typeof input === "string"));
      }
      // Each call encoded as the Builder encodes a method and its inputs (ethers 6 there takes the mutability from
      // `payable`, ethers 5.0 here needs it spelled out), then batched as Safe{Wallet} does: the hashes printed.
      const calls = batch.transactions.map(({ to, contractMethod, contractInputsValues }) => ({
        to,
        data: new utils.Interface([
          { ...contractMethod, type: "function", stateMutability: "nonpayable" },
        ]).encodeFunctionData(
          contractMethod.name,
          contractMethod.inputs.map(({ name }) => contractInputsValues[name])
        ),
      }));
      const transaction = safeTransaction(calls);
      assert.equal(transaction.to, MULTI_SEND_CALL_ONLY);
      const { chainId, seeder } = [ethereum, xdai][i];
      const hashes = safeTxHashes({ chainId, safe: SAFE, nonce: seeder.nonce, ...transaction });
      assert.deepEqual(hashes, {
        domainHash: expected[i].domainHash,
        messageHash: expected[i].messageHash,
        safeTxHash: expected[i].safeTxHash,
      });
      assert.ok(lines.includes(`           safeTxHash:   ${expected[i].safeTxHash}`));
      assert.ok(lines.includes(`           domain hash:  ${expected[i].domainHash}`));
      assert.ok(lines.includes(`           message hash: ${expected[i].messageHash}`));
    });
  });

  it("prints every call the way the Builder shows it, under the Safe's link and the file to import", () => {
    const lines = executionSteps([ethereum, xdai], { period });
    // once, above the steps: what the hashes are checked against, and that they are only good for one nonce
    assert.deepEqual(lines.slice(0, 4), [
      "Execution Steps:",
      "  Each Safe owner checks every call in Safe{Wallet} against a second person's verify-snapshot.js output, and",
      "  signs only if their device shows the hashes it prints, which are for the Safe's next nonce. If Safe{Wallet}",
      "  gives the batch a later one, run verify-snapshot.js again once the transactions before it are executed.",
    ]);
    assert.deepEqual(steps(lines), [
      "  [Pre-req] The Safe holds at least 3060112.694972191410733024 PNK on Ethereum: 2754101.425474972269659722 " +
        "to seed, 306011.269497219141073302 to bridge",
      `  [1] Seed week 69 on Ethereum and bridge Gnosis's share, as the Safe ${SAFE} (3 of 7 owners sign):`,
      `  [2] Seed week 64 on Gnosis, as the Safe ${SAFE} (3 of 7 owners sign). It can be signed now, and executed ` +
        "once [1] has bridged the 306011.269497219141073302 PNK to it.",
    ]);
    const first = lines.indexOf(steps(lines)[1]);
    assert.deepEqual(lines.slice(first + 1, first + 7), [
      "      In its Transaction Builder, drag in .cache/safe-ethereum-2026-11.json, then Create batch and Send batch:",
      `      https://app.safe.global/apps/open?safe=eth:${SAFE}&appUrl=https%3A%2F%2Fapps-portal.safe.global%2Ftx-builder`,
      `      1. approve, on PNK ${pnk}`,
      `           spender: ${ethereumRedeem} (Ethereum's MerkleRedeem)`,
      `           amount: ${ethereumAmount} (2754101.425474972269659722)`,
      `      2. seedAllocations, on Ethereum's MerkleRedeem ${ethereumRedeem}`,
    ]);
    assert.ok(lines.includes(`           _receiver: ${SAFE} (the Safe that seeds Gnosis, on Gnosis)`));
    assert.ok(
      lines.includes(
        `      https://app.safe.global/apps/open?safe=gno:${SAFE}&appUrl=${encodeURIComponent(
          "https://apps-portal.safe.global/tx-builder"
        )}`
      )
    );
    assert.ok(lines.includes(`      2. deposit, on stPNK ${stPnk}`));
  });

  it("leaves out what is done already, and never bridges Gnosis's share twice", () => {
    const done = (number, week, name) =>
      `  [${number}] Week ${week} on ${name} is already seeded with this exact root: nothing to sign.`;
    // Ethereum's seeding bridged Gnosis's share along with it
    const afterEthereum = seedingFiles([seeded(ethereum), xdai], { period });
    assert.deepEqual(
      afterEthereum.map(({ path }) => path),
      [".cache/safe-gnosis-2026-11.json"]
    );
    assert.deepEqual(steps(executionSteps([seeded(ethereum), xdai], { period })), [
      done(1, 69, "Ethereum"),
      "  [Pre-req] The Safe holds at least 306011.269497219141073302 xPNK on Gnosis: the Safe's seeding of Ethereum's " +
        "week bridged it, and if anything else seeded that week, bridge it first: https://bridge.gnosischain.com/",
      `  [2] Seed week 64 on Gnosis, as the Safe ${SAFE} (3 of 7 owners sign). It can be signed now, and executed ` +
        "once the Safe holds the xPNK.",
    ]);
    // a seeded Gnosis week needs nothing bridged
    const [ethereumOnly] = seedingFiles([ethereum, seeded(xdai)], { period });
    assert.deepEqual(callsOf(ethereumOnly), callsOf(seedingFiles([ethereum, xdai], { period })[0]).slice(0, 2));
    assert.deepEqual(steps(executionSteps([ethereum, seeded(xdai)], { period })).slice(1), [
      `  [1] Seed week 69 on Ethereum, as the Safe ${SAFE} (3 of 7 owners sign):`,
      done(2, 64, "Gnosis"),
    ]);
    // nothing left to sign
    assert.deepEqual(seedingFiles([seeded(ethereum), seeded(xdai)], { period }), []);
    assert.deepEqual(executionSteps([seeded(ethereum), seeded(xdai)], { period }), [
      "Execution Steps:",
      done(1, 69, "Ethereum"),
      done(2, 64, "Gnosis"),
    ]);
  });

  it("refuses a Safe on one chain and an account on the other, and a Safe's seeding without its period", () => {
    const account = { ...xdai, owner: mainnet.owner, seeder: { kind: "account" } };
    for (const build of [executionSteps, seedingFiles]) {
      assert.throws(() => build([ethereum, account], { period }), /hand both to the Safe first/);
      assert.throws(() => build([ethereum, xdai]), /takes the period, as YYYY-MM/);
    }
  });

  it("refuses one chain's seeding alone, which would seed Ethereum without ever bridging Gnosis's share", () => {
    for (const build of [executionSteps, seedingFiles]) {
      for (const alone of [[ethereum], [xdai], [seeded(ethereum)]]) {
        assert.throws(() => build(alone, { period }), /takes both chains' files: Ethereum's transaction bridges/);
      }
    }
  });

  it("writes no files when an account seeds, whose steps stay those of the seeding page", () => {
    const account = (seeding) => ({ ...seeding, owner: mainnet.owner, seeder: { kind: "account" } });
    assert.deepEqual(seedingFiles([account(ethereum), account(xdai)], { period }), []);
    assert.deepEqual(
      executionSteps([account(ethereum), account(xdai)], { period }),
      executionSteps([account(ethereum), account(xdai)])
    );
    assert.ok(executionSteps([account(ethereum), account(xdai)]).some((line) => line.includes("node sign.js")));
  });
});
