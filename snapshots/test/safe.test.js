import assert from "assert/strict";
import { readFileSync } from "fs";
import { describe, it } from "node:test";
import { BigNumber, utils } from "ethers";
import { CHAINS } from "../src/config.js";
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

  it("hashes a single call the way the treasury Safe's transaction 109 was, on-chain", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/safe-call-2026-12-01.json", import.meta.url), "utf8"));
    const call = { ...fixture, operation: 0 };
    const { domainHash, safeTxHash } = safeTxHashes(call);
    assert.equal(domainHash, fixture.domainSeparator);
    assert.equal(safeTxHash, fixture.safeTxHash);
    // any other nonce, chain, data or operation is another transaction
    assert.notEqual(safeTxHashes({ ...call, nonce: 110 }).safeTxHash, fixture.safeTxHash);
    assert.notEqual(safeTxHashes({ ...call, chainId: 100 }).safeTxHash, fixture.safeTxHash);
    assert.notEqual(safeTxHashes({ ...call, data: `${fixture.data.slice(0, -1)}1` }).safeTxHash, fixture.safeTxHash);
    assert.notEqual(safeTxHashes({ ...call, operation: 1 }).safeTxHash, fixture.safeTxHash);
    // and an operation a Safe doesn't have, or none, is refused rather than hashed
    for (const operation of [2, "0", undefined]) assert.throws(() => safeTxHashes({ ...call, operation }), /0 or 1/);
  });

  it("packs and hashes a batch the way the treasury Safe's transaction 108 was, on-chain", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/safe-batch-2026-11-27.json", import.meta.url), "utf8"));
    const transaction = safeTransaction(fixture.calls);
    assert.deepEqual(transaction, { to: fixture.to, data: fixture.data, operation: fixture.operation });
    assert.equal(transaction.to, MULTI_SEND_CALL_ONLY);
    assert.equal(transaction.operation, 1);
    const { domainHash, safeTxHash } = safeTxHashes({
      chainId: fixture.chainId,
      safe: fixture.safe,
      nonce: fixture.nonce,
      ...transaction,
    });
    assert.equal(domainHash, fixture.domainSeparator);
    assert.equal(safeTxHash, fixture.safeTxHash);
    // the calls in another order are another batch, and a single call isn't one
    assert.notEqual(safeTransaction([...fixture.calls].reverse()).data, fixture.data);
    assert.throws(() => safeTransaction(fixture.calls.slice(0, 1)), /Only a batch of calls/);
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
  // The November 2026 drop as the treasury Safe would have seeded it, at its nonces 110 and 11. The safeTxHashes
  // are what the Safe's own getTransactionHash gave on each chain, on 2026-12-21, for these transactions. On forks of
  // both chains, with the MerkleRedeems handed to the Safe and stPNK given to it on Gnosis, the same batches, built
  // for the roots of a week not yet seeded, went through the Safe: they seeded the roots, moved exactly the drops out
  // of the Safe, and left it no allowance.
  const ethereum = {
    ...mainnet,
    owner: SAFE,
    week: 69,
    root: "0xac9372b1dbac9641b364f1ffacc074e9cc791489ac66fdfac70fefb007fbf1d1",
    amount: BigNumber.from("2754101425474972269659722"),
    status: "unseeded",
    file: ".cache/snapshot-2026-11.json",
    seeder: { kind: "safe", threshold: 3, owners, nonce: 110, modules: [], moreModules: false, guard: null },
  };
  const xdai = {
    ...gnosis,
    owner: SAFE,
    week: 64,
    root: "0x4fe509f4b265271681aec994063875854e059ce78c95d1eca92da38b2a1d3bdd",
    amount: BigNumber.from("306011269497219141073302"),
    status: "unseeded",
    file: ".cache/xdai-snapshot-2026-11.json",
    seeder: { kind: "safe", threshold: 3, owners, nonce: 11, modules: [], moreModules: false, guard: null },
  };
  const expected = {
    1: {
      domainHash: "0x9e39b26329be5b95d8a4c05de1429a430e6c7334339a90c040e309dc38045a42",
      messageHash: "0xd56e150915740803bd5005dd0366d1ddbc5ef58b25010a7e1f29cb7dcc996317",
      safeTxHash: "0x58f83781c4b205c56a184850b36b07e6ece7a487100b26380c95415ae557c728",
    },
    100: {
      domainHash: "0x92cc83737a2e88e9625a875442b0a713c32fc232f99139ce709066d411f4ab2a",
      messageHash: "0x97cfab8641842c0c2addfed4fe09722e68c7cf13a33a2881102f32095253ff4f",
      safeTxHash: "0x0e3682f7eb0e95c27e7f4cf9ad034dc55684a795bb08021780382fac6b98be08",
    },
  };
  const period = "2026-11";
  const seeded = (seeding) => ({ ...seeding, status: "seeded" });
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
  const done = (number, week, name) =>
    `  [${number}] Week ${week} on ${name} is already seeded with this exact root: nothing to sign.`;

  it("seeds each chain with a batch that approves exactly the drop to its MerkleRedeem, then seeds the week", () => {
    const [ethereumFile, gnosisFile] = seedingFiles([ethereum, xdai], { period });
    assert.equal(ethereumFile.path, ".cache/safe-ethereum-2026-11.json");
    assert.deepEqual(callsOf(ethereumFile), [
      [pnk, "approve", ethereumRedeem, "2754101425474972269659722"],
      [ethereumRedeem, "seedAllocations", "69", ethereum.root, "2754101425474972269659722"],
    ]);
    assert.equal(gnosisFile.path, ".cache/safe-gnosis-2026-11.json");
    assert.deepEqual(callsOf(gnosisFile), [
      [stPnk, "approve", gnosisRedeem, "306011269497219141073302"],
      [gnosisRedeem, "seedAllocations", "64", xdai.root, "306011269497219141073302"],
    ]);
  });

  it("writes batch files the Transaction Builder imports as they are, into the transactions whose hashes it prints", () => {
    const lines = executionSteps([ethereum, xdai], { period });
    seedingFiles([ethereum, xdai], { period }).forEach((file, i) => {
      const { chainId, seeder } = [ethereum, xdai][i];
      const batch = batchOf(file);
      assert.equal(batch.chainId, String(chainId));
      assert.equal(batch.meta.createdFromSafeAddress, SAFE);
      // the period's end, so that every run and verify-snapshot.js write the same file
      assert.equal(batch.createdAt, Date.UTC(2026, 11, 1));
      // so the Builder doesn't warn that the file was changed
      assert.equal(batch.meta.checksum, batchChecksum(batch));
      // two transactions, which Safe{Wallet} sends as one batch; the Builder refuses numbers, and takes data
      // over the method when a transaction has any
      assert.equal(batch.transactions.length, 2);
      const calls = batch.transactions.map(({ to, value, data, contractMethod, contractInputsValues }) => {
        assert.equal(value, "0");
        assert.equal(data, null);
        assert.ok(Object.values(contractInputsValues).every((input) => typeof input === "string"));
        // The call encoded as the Builder encodes a method and its inputs (ethers 6 there takes the mutability from
        // `payable`, ethers 5.0 here needs it spelled out).
        const encoded = new utils.Interface([
          { ...contractMethod, type: "function", stateMutability: "nonpayable" },
        ]).encodeFunctionData(
          contractMethod.name,
          contractMethod.inputs.map(({ name }) => contractInputsValues[name])
        );
        return { to, data: encoded };
      });
      // the Safe transaction Safe{Wallet} makes of them, which the printed hashes and data are of
      const transaction = safeTransaction(calls);
      const hashes = safeTxHashes({ chainId, safe: SAFE, nonce: seeder.nonce, ...transaction });
      assert.deepEqual(hashes, expected[chainId]);
      assert.deepEqual([file.chainId, file.safeTxHash], [chainId, hashes.safeTxHash]);
      assert.ok(lines.includes(`           data:         ${transaction.data}`));
      assert.ok(lines.includes(`           safeTxHash:   ${hashes.safeTxHash}`));
      assert.ok(lines.includes(`           domain hash:  ${hashes.domainHash}`));
      assert.ok(lines.includes(`           message hash: ${hashes.messageHash}`));
    });
  });

  it("prints both calls the way the Builder shows them, with what the Safe has to hold, under its link and file", () => {
    const lines = executionSteps([ethereum, xdai], { period });
    // once, above the steps: what a seeding is made of and the only delegate call to sign, what in Safe{Wallet}
    // would make another transaction of it, what the hashes are checked against, that once signed, only another
    // transaction at its nonce cancels the seeding, and that the hashes are only good for one nonce
    assert.deepEqual(lines.slice(0, 13), [
      "Execution Steps:",
      "  Each seeding is one Safe transaction of two actions: it approves the drop to the MerkleRedeem, then seeds the",
      "  week, which takes exactly that. Safe{Wallet} sends a batch as a delegate call to its batching contract,",
      "  MultiSendCallOnly 1.4.1, 0x9641d764fc13c8B624c04430C7356C1C7C8102e2: don't sign a delegate call to any other address.",
      "  Whoever creates it leaves the approval's amount as imported where Safe{Wallet} offers to edit it, and doesn't",
      "  pay the fee from the Safe: either makes another transaction, with other hashes than those below.",
      "  Each owner checks both actions in Safe{Wallet} against a second person's verify-snapshot.js output, and signs",
      "  only if Safe{Wallet} shows its safeTxHash and their device its domain and message hashes (or, on a device that",
      '  shows the fields, its to, data, operation 1 and nonce). The last owner to sign chooses "No, later": executing',
      "  at once would approve it without these hashes. Then any owner executes it. Once the last owner has signed,",
      "  anyone can execute the seeding whenever the Safe can pay, and only a transaction executed first at its nonce,",
      "  such as a rejection, cancels it. The hashes are for the Safe's next nonce: if Safe{Wallet} gives the",
      "  transaction a later one, run verify-snapshot.js again once the transactions before it are executed.",
    ]);
    assert.deepEqual(steps(lines), [
      "  [Pre-req] The Safe holds at least 2754101.425474972269659722 PNK on Ethereum",
      `  [1] Seed week 69 on Ethereum, as the Safe ${SAFE} (3 of 7 owners sign):`,
      "  [Pre-req] The Safe holds at least 306011.269497219141073302 stPNK on Gnosis",
      `  [2] Seed week 64 on Gnosis, as the Safe ${SAFE} (3 of 7 owners sign):`,
    ]);
    const first = lines.indexOf(steps(lines)[1]);
    assert.deepEqual(lines.slice(first + 1, first + 15), [
      "      In its Transaction Builder, drag in .cache/safe-ethereum-2026-11.json, then Create batch and Send batch:",
      `      https://app.safe.global/apps/open?safe=eth:${SAFE}&appUrl=https%3A%2F%2Fapps-portal.safe.global%2Ftx-builder`,
      `      1. approve, on PNK ${pnk}`,
      `           _spender: ${ethereumRedeem} (Ethereum's MerkleRedeem)`,
      "           _amount: 2754101425474972269659722 (2754101.425474972269659722)",
      `      2. seedAllocations, on Ethereum's MerkleRedeem ${ethereumRedeem}`,
      "           _week: 69",
      `           _merkleRoot: ${ethereum.root}`,
      "           _totalAllocation: 2754101425474972269659722 (2754101.425474972269659722)",
      "      As its transaction 110, a delegate call to MultiSendCallOnly 0x9641d764fc13c8B624c04430C7356C1C7C8102e2 with no value:",
      // what a device that shows the transaction's fields shows as its data: multiSend (8d80ff0a) of the two calls,
      // each packed as a call (00), its address, no value, its data's length, then its data: approve (095ea7b3) of
      // the amount to the MerkleRedeem, then seedAllocations (4cd488ab) of the week, the root and the amount
      "           data:         0x8d80ff0a" +
        "0000000000000000000000000000000000000000000000000000000000000020" +
        "0000000000000000000000000000000000000000000000000000000000000152" +
        "0093ed3fbe21207ec2e8f2d3c3de6e058cb73bc04d" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000044" +
        "095ea7b3" +
        "000000000000000000000000dbc3088dfebc3cc6a84b0271dade2696db00af38" +
        "000000000000000000000000000000000000000000024734232f16c1a6a7c64a" +
        "00dbc3088dfebc3cc6a84b0271dade2696db00af38" +
        "0000000000000000000000000000000000000000000000000000000000000000" +
        "0000000000000000000000000000000000000000000000000000000000000064" +
        "4cd488ab" +
        "0000000000000000000000000000000000000000000000000000000000000045" +
        "ac9372b1dbac9641b364f1ffacc074e9cc791489ac66fdfac70fefb007fbf1d1" +
        "000000000000000000000000000000000000000000024734232f16c1a6a7c64a" +
        "0000000000000000000000000000",
      `           domain hash:  ${expected[1].domainHash}`,
      `           message hash: ${expected[1].messageHash}`,
      `           safeTxHash:   ${expected[1].safeTxHash}`,
    ]);
    assert.ok(
      lines.includes(
        `      https://app.safe.global/apps/open?safe=gno:${SAFE}&appUrl=${encodeURIComponent(
          "https://apps-portal.safe.global/tx-builder"
        )}`
      )
    );
    // Gnosis's approval is of its own token, to its own MerkleRedeem
    assert.ok(lines.includes(`      1. approve, on stPNK ${stPnk}`));
    assert.ok(lines.includes(`           _spender: ${gnosisRedeem} (Gnosis's MerkleRedeem)`));
  });

  it("seeds each chain on its own, and leaves out what is done already", () => {
    const paths = (files) => files.map(({ path }) => path);
    assert.deepEqual(paths(seedingFiles([seeded(ethereum), xdai], { period })), [".cache/safe-gnosis-2026-11.json"]);
    assert.deepEqual(steps(executionSteps([seeded(ethereum), xdai], { period })).slice(0, 2), [
      done(1, 69, "Ethereum"),
      "  [Pre-req] The Safe holds at least 306011.269497219141073302 stPNK on Gnosis",
    ]);
    assert.deepEqual(paths(seedingFiles([ethereum, seeded(xdai)], { period })), [".cache/safe-ethereum-2026-11.json"]);
    assert.equal(steps(executionSteps([ethereum, seeded(xdai)], { period })).at(-1), done(2, 64, "Gnosis"));
    // one chain's file alone is enough for its own seeding
    assert.deepEqual(paths(seedingFiles([xdai], { period })), [".cache/safe-gnosis-2026-11.json"]);
    // nothing left to sign
    assert.deepEqual(seedingFiles([seeded(ethereum), seeded(xdai)], { period }), []);
    assert.deepEqual(executionSteps([seeded(ethereum), seeded(xdai)], { period }), [
      "Execution Steps:",
      done(1, 69, "Ethereum"),
      done(2, 64, "Gnosis"),
    ]);
  });

  it("leaves out the batch file and hashes of a seeding the run found the Safe can't pay for yet", () => {
    // what cli.js's check found, which verify-snapshot.js stops on instead
    const unready = (seeding) => ({ ...seeding, unready: "Chain 1: the Safe holds 0.0 PNK, less than the drop" });
    const lines = executionSteps([unready(ethereum), xdai], { period });
    assert.deepEqual(
      seedingFiles([unready(ethereum), xdai], { period }).map(({ path }) => path),
      [".cache/safe-gnosis-2026-11.json"]
    );
    const first = lines.indexOf(`  [1] Seed week 69 on Ethereum, as the Safe ${SAFE} (3 of 7 owners sign):`);
    assert.deepEqual(lines.slice(first - 1, first + 3), [
      "  [Pre-req] The Safe holds at least 2754101.425474972269659722 PNK on Ethereum",
      `  [1] Seed week 69 on Ethereum, as the Safe ${SAFE} (3 of 7 owners sign):`,
      "      Its batch file and hashes come from verify-snapshot.js, once the Safe can pay for it (⚠ above).",
      "  [Pre-req] The Safe holds at least 306011.269497219141073302 stPNK on Gnosis",
    ]);
    // Gnosis's, which the Safe can pay for, as ever
    assert.ok(!lines.includes(`           safeTxHash:   ${expected[1].safeTxHash}`));
    assert.ok(lines.includes(`           safeTxHash:   ${expected[100].safeTxHash}`));
    assert.ok(lines.some((line) => line.includes("drag in .cache/safe-gnosis-2026-11.json")));
    // nothing to sign at all: no file, and no word on how to sign
    assert.deepEqual(seedingFiles([unready(ethereum), unready(xdai)], { period }), []);
    const none = executionSteps([unready(ethereum), unready(xdai)], { period });
    assert.ok(!none.some((line) => /safeTxHash|drag in|Each owner checks|delegate call/.test(line)), none.join("\n"));
  });

  it("refuses a Safe on one chain and an account on the other, and a Safe's seeding without its period", () => {
    const account = { ...xdai, owner: mainnet.owner, seeder: { kind: "account" } };
    for (const build of [executionSteps, seedingFiles]) {
      assert.throws(() => build([ethereum, account], { period }), /hand both to the Safe first/);
      assert.throws(() => build([ethereum, xdai]), /takes the period, as YYYY-MM/);
    }
  });

  it("writes no files when an account seeds, whose steps stay those of the seeding page", () => {
    const account = (seeding) => ({ ...seeding, owner: mainnet.owner, seeder: { kind: "account" } });
    assert.deepEqual(seedingFiles([account(ethereum), account(xdai)], { period }), []);
    assert.deepEqual(
      executionSteps([account(ethereum), account(xdai)], { period }),
      executionSteps([account(ethereum), account(xdai)])
    );
    const lines = executionSteps([account(ethereum), account(xdai)]);
    assert.ok(lines.some((line) => line.includes("node sign.js")));
    // an account still needs its own standing approval, which the seeding page checks
    assert.ok(lines.some((line) => line.endsWith("PNK on Ethereum, approved to its MerkleRedeem")));
  });
});
