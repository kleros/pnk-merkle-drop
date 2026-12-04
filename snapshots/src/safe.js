import { constants, utils } from "ethers";

/*
 * Transactions for a Safe to sign: the batch file Safe{Wallet}'s Transaction Builder imports, and the hashes its
 * owners' devices show when they sign the transaction Safe{Wallet} makes of it, computed here so that they can be
 * held against what someone else's machine printed. src/seeding.js says what a seeding calls: a single call,
 * which Safe{Wallet} sends as it is (operation 0, a call), with no MultiSend around it.
 */

// The methods a seeding calls, with the parameter names the Transaction Builder shows: only the types reach
// the calldata.
const METHODS = {
  seedAllocations: [
    ["uint256", "_week"],
    ["bytes32", "_merkleRoot"],
    ["uint256", "_totalAllocation"],
  ],
};

/**
 * A call of one of METHODS: its calldata, and the transaction a Transaction Builder batch file records for it,
 * the method and its inputs as strings, which the Builder shows and encodes into that same calldata.
 */
export function methodCall(to, method, values) {
  const inputs = METHODS[method].map(([type, name]) => ({ internalType: type, name, type }));
  const fragment = { type: "function", name: method, inputs, outputs: [], stateMutability: "nonpayable" };
  const asString = (value, type) => (type === "address" ? utils.getAddress(value) : value.toString());
  return {
    to: utils.getAddress(to),
    data: new utils.Interface([fragment]).encodeFunctionData(method, values),
    transaction: {
      to: utils.getAddress(to),
      value: "0",
      data: null,
      contractMethod: { inputs, name: method, payable: false },
      contractInputsValues: Object.fromEntries(inputs.map(({ name, type }, i) => [name, asString(values[i], type)])),
    },
  };
}

// The Transaction Builder's serialization for its checksum (apps/tx-builder/src/lib/checksum.ts in
// safe-global/safe-wallet-monorepo): each object as its sorted keys, then its values in that order. The Builder
// sorts the keys by UTF-16 code unit, as sort() does, which a locale's order wouldn't reproduce.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const serialize = (json) => {
  if (Array.isArray(json)) return `[${json.map(serialize).join(",")}]`;
  if (typeof json === "object" && json !== null) {
    const keys = Object.keys(json).sort(byCodeUnit);
    return `{${JSON.stringify(keys)}${keys.map((key) => `${serialize(json[key])},`).join("")}}`;
  }
  return JSON.stringify(json, (_, value) => (value === undefined ? null : value));
};

/**
 * The checksum the Transaction Builder keeps in a batch file's meta, of everything but the batch's name: a file
 * whose checksum doesn't match imports with a warning that it was changed since it was made.
 */
export function batchChecksum(batch) {
  // eslint-disable-next-line no-unused-vars
  const { checksum, ...meta } = batch.meta;
  return utils.keccak256(utils.toUtf8Bytes(serialize({ ...batch, meta: { ...meta, name: null } })));
}

/** A Transaction Builder batch file of `calls` (each as methodCall returns it), for `safe` on `chainId`. */
export function transactionBuilderBatch({ chainId, safe, name, description, createdAt, calls }) {
  const batch = {
    version: "1.0",
    chainId: String(chainId),
    createdAt,
    meta: { name, description, createdFromSafeAddress: utils.getAddress(safe) },
    transactions: calls.map(({ transaction }) => transaction),
  };
  return { ...batch, meta: { ...batch.meta, checksum: batchChecksum(batch) } };
}

/** Where Safe{Wallet} opens the Transaction Builder on `safe`. */
export const transactionBuilderLink = (shortName, safe) =>
  `https://app.safe.global/apps/open?safe=${shortName}:${utils.getAddress(safe)}` +
  `&appUrl=${encodeURIComponent("https://apps-portal.safe.global/tx-builder")}`;

const SAFE_TX = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
};

/**
 * What a Safe owner's device shows when signing a single call the Safe makes, with no value: the EIP-712 domain
 * and message hashes, and the safeTxHash they make, which Safe{Wallet} shows too. The gas and refund fields are 0,
 * as Safe{Wallet} leaves them: the treasury Safe's transactions 105 to 109 on Ethereum had them so, and their
 * hashes come out as the Safe recorded them.
 */
export function safeTxHashes({ chainId, safe, to, data, nonce }) {
  const domain = { chainId, verifyingContract: utils.getAddress(safe) };
  const message = {
    to,
    value: 0,
    data,
    operation: 0,
    safeTxGas: 0,
    baseGas: 0,
    gasPrice: 0,
    gasToken: constants.AddressZero,
    refundReceiver: constants.AddressZero,
    nonce,
  };
  return {
    domainHash: utils._TypedDataEncoder.hashDomain(domain),
    messageHash: utils._TypedDataEncoder.from(SAFE_TX).hash(message),
    safeTxHash: utils._TypedDataEncoder.hash(domain, SAFE_TX, message),
  };
}
