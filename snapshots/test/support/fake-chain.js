import { BigNumber, constants, utils } from "ethers";
import { claimLeaf, verifyMerkleProof } from "../../src/invariants.js";

/** Thrown by a fake contract function to make the call revert, with `data` as the revert data. */
export class Revert extends Error {
  constructor(data = "0x") {
    super("execution reverted");
    this.data = data;
  }
}

/** A Revert with the reason a require() gives it, ABI-encoded as Error(string). */
export const revertWith = (reason) =>
  new Revert(utils.hexConcat(["0x08c379a0", utils.defaultAbiCoder.encode(["string"], [reason])]));

/** Thrown by a fake contract function to make the RPC fail to answer, as on an outage. */
export class RpcFailure extends Error {
  constructor(message = "503 Service Unavailable") {
    super(message);
    this.code = "SERVER_ERROR";
  }
}

export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

/**
 * How ethers 5.0 fails a JSON-RPC request the node answers with the error `answer`, as `{ code, message, data }`, on
 * each transport: JsonRpcProvider gives the answer as the error's `error` when the node sends it with HTTP 200, and as
 * the JSON of the error's `body` with another status; WebSocketProvider gives its code on the error itself, and the
 * whole answer as the error's `response`.
 */
export const failedAs = {
  http200: (answer) =>
    Object.assign(new Error("processing response error"), {
      code: "SERVER_ERROR",
      error: Object.assign(new Error(answer.message), { code: answer.code, data: answer.data }),
    }),
  http500: (answer) =>
    Object.assign(new Error("bad response"), {
      code: "SERVER_ERROR",
      status: 500,
      body: JSON.stringify({ jsonrpc: "2.0", id: 42, error: answer }),
    }),
  webSocket: (answer) =>
    Object.assign(new Error(answer.message), {
      code: answer.code,
      response: JSON.stringify({ jsonrpc: "2.0", id: 42, error: answer }),
    }),
};

/**
 * A provider backed by JavaScript fakes of contracts, enough for ethers' Contract to call them and to
 * query their events. A fake function gets the decoded arguments and `{ blockTag, storage, from }` and
 * returns the result (an array for several outputs); throwing Revert makes the call revert, throwing
 * anything else makes the RPC call itself fail. `storage` holds what an eth_call state override wrote,
 * and `from` is the caller, when the call names one.
 * Multicall3's aggregate3 is built in, so code can batch calls through it as on the real chains.
 */
export class FakeChain {
  constructor({ chainId = 1, head = 1000000, timestampOf = (number) => number } = {}) {
    this._isProvider = true;
    this.chainId = chainId;
    this.head = head;
    this.timestampOf = timestampOf;
    this.contracts = new Map();
    this.logs = [];
    this.calls = [];
    // How send() fails an eth_call that reverts: with the node's JSON-RPC error for the revert data, by default code 3
    // as geth gives it, the way ethers fails for that answer on a transport of failedAs, by default HTTP 200.
    this.revertAnswer = (data) => ({ code: 3, message: "execution reverted", data });
    this.failedAs = failedAs.http200;

    this.contract(
      MULTICALL3,
      [
        "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)",
      ],
      {
        aggregate3: ([calls], context) =>
          calls.map(({ target, allowFailure, callData }) => {
            const result = this.execute(target, callData, context);
            if (!result.success && !allowFailure) throw new Revert();
            return result;
          }),
      }
    );
  }

  /** Deploys a fake at `address`. Returns a handle to emit its events with. */
  contract(address, abi, functions) {
    const iface = new utils.Interface(abi);
    this.contracts.set(address.toLowerCase(), { iface, functions });
    return {
      address,
      iface,
      emit: (event, values, { blockNumber, logIndex = 0 }) => {
        const { topics, data } = iface.encodeEventLog(iface.getEvent(event), values);
        this.logs.push({
          address: utils.getAddress(address),
          topics,
          data,
          blockNumber,
          logIndex,
          blockHash: utils.hexZeroPad(utils.hexlify(blockNumber), 32),
          transactionHash: utils.hexZeroPad(utils.hexlify(this.logs.length + 1), 32),
          transactionIndex: 0,
          removed: false,
        });
      },
    };
  }

  execute(to, data, context) {
    const fake = this.contracts.get(to.toLowerCase());
    // An account without code answers any call with empty data.
    if (!fake) return { success: true, returnData: "0x" };
    let call;
    try {
      call = fake.iface.parseTransaction({ data });
    } catch (error) {
      // An unknown selector reverts, as on a contract without a fallback.
      return { success: false, returnData: "0x" };
    }
    const fn = fake.functions[call.name];
    if (!fn) return { success: false, returnData: "0x" };
    try {
      const result = fn(call.args, context);
      const values = call.functionFragment.outputs.length === 1 ? [result] : result;
      return { success: true, returnData: fake.iface.encodeFunctionResult(call.functionFragment, values) };
    } catch (error) {
      if (error instanceof Revert) return { success: false, returnData: error.data };
      throw error;
    }
  }

  getNetwork() {
    return Promise.resolve({ chainId: this.chainId, name: "fake" });
  }

  // A fake contract has code, any other address none.
  getCode(address) {
    return Promise.resolve(this.contracts.has(address.toLowerCase()) ? "0x00" : "0x");
  }

  getBlockNumber() {
    return Promise.resolve(this.head);
  }

  getBlock(number) {
    return Promise.resolve(number > this.head ? null : { number, timestamp: this.timestampOf(number) });
  }

  resolveName(name) {
    return Promise.resolve(name);
  }

  // A reverted call answers with its revert data, which ethers then fails to decode as a result.
  async call(transaction, blockTag) {
    const tag = await blockTag;
    this.calls.push({ to: transaction.to, data: transaction.data, blockTag: tag });
    const context = { blockTag: tag ?? this.head, storage: {}, from: transaction.from };
    return this.execute(transaction.to, transaction.data, context).returnData;
  }

  // JSON-RPC, for what ethers has no method for: eth_call with a state override, or one that fails when it reverts,
  // as `revertAnswer` and `failedAs` say.
  async send(method, [transaction, blockTag, stateOverride = {}]) {
    if (method !== "eth_call") throw new Error(`FakeChain doesn't implement ${method}`);
    const storage = {};
    for (const [address, { stateDiff = {} }] of Object.entries(stateOverride)) {
      for (const [slot, value] of Object.entries(stateDiff)) storage[`${address.toLowerCase()}:${slot}`] = value;
    }
    const tag = blockTag === "latest" ? this.head : Number(blockTag);
    const context = { blockTag: tag, storage, from: transaction.from };
    const { success, returnData } = this.execute(transaction.to, transaction.data, context);
    if (!success) throw this.failedAs(this.revertAnswer(returnData));
    return returnData;
  }

  async getLogs(filter) {
    const from = filter.fromBlock === undefined ? 0 : Number(filter.fromBlock);
    const to = filter.toBlock === undefined || filter.toBlock === "latest" ? this.head : Number(filter.toBlock);
    const matches = (log) =>
      (!filter.address || log.address.toLowerCase() === filter.address.toLowerCase()) &&
      log.blockNumber >= from &&
      log.blockNumber <= to &&
      (filter.topics || []).every(
        (topic, i) =>
          topic === null ||
          topic === undefined ||
          [].concat(topic).some((option) => option.toLowerCase() === log.topics[i])
      );
    return this.logs.filter(matches).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  }
}

const MERKLE_REDEEM_ABI = [
  "function owner() view returns (address)",
  "function token() view returns (address)",
  "function weekMerkleRoots(uint256) view returns (bytes32)",
  "function merkleRoots(uint256, uint256) view returns (bytes32[])",
  "function verifyClaim(address, uint256, uint256, bytes32[]) view returns (bool)",
  "function seedAllocations(uint256, bytes32, uint256)",
];

// MerkleRedeem's storage slot for weekMerkleRoots, which an eth_call state override writes a week's root into
const WEEK_MERKLE_ROOTS_SLOT = 2;

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function transferFrom(address, address, uint256) returns (bool)",
];
const erc20 = new utils.Interface(ERC20_ABI);

/**
 * Deploys a fake MerkleRedeem at `address`, which distributes `token`, is owned by `owner`, and has `roots` as its
 * weeks' roots, by week number: any other week's is zero, unless an eth_call's state override writes it. As the
 * contract does, it answers weekMerkleRoots for a week, merkleRoots for the weeks from `begin` to `end`, both included,
 * verifyClaim against the week's root, and seedAllocations only from its owner, on a week without a root, taking the
 * amount from its caller through the token's transferFrom. It keeps nothing, as an eth_call doesn't.
 */
export function fakeMerkleRedeem(chain, address, { token, owner, roots = {} } = {}) {
  const rootOf = (week, storage) => {
    const slot = utils.keccak256(utils.defaultAbiCoder.encode(["uint256", "uint256"], [week, WEEK_MERKLE_ROOTS_SLOT]));
    return storage[`${address.toLowerCase()}:${slot}`] ?? roots[week] ?? constants.HashZero;
  };
  return chain.contract(address, MERKLE_REDEEM_ABI, {
    owner: () => owner ?? constants.AddressZero,
    token: () => token,
    weekMerkleRoots: ([week], { storage }) => rootOf(week.toNumber(), storage),
    merkleRoots: ([begin, end], { storage }) =>
      Array.from({ length: end.sub(begin).toNumber() + 1 }, (_, i) => rootOf(begin.toNumber() + i, storage)),
    verifyClaim: ([account, week, value, proof], { storage }) =>
      verifyMerkleProof(proof, rootOf(week.toNumber(), storage), claimLeaf(account, value)),
    seedAllocations: ([week, , amount], context) => {
      if (!owner || String(context.from).toLowerCase() !== owner.toLowerCase()) {
        throw revertWith("Ownable: caller is not the owner");
      }
      if (rootOf(week.toNumber(), context.storage) !== constants.HashZero) {
        throw revertWith("cannot rewrite merkle root");
      }
      // the token's own revert reverts the seeding with the same data, as Solidity passes it on
      const data = erc20.encodeFunctionData("transferFrom", [context.from, address, amount]);
      const transfer = chain.execute(token, data, { ...context, from: address });
      if (!transfer.success) throw new Revert(transfer.returnData);
      if (!erc20.decodeFunctionResult("transferFrom", transfer.returnData)[0]) throw revertWith("ERR_TRANSFER_FAILED");
      return [];
    },
  });
}

/**
 * Deploys a fake ERC-20 at `address`: `balances` is what each account holds, and `allowances` what each has approved
 * each spender, by checksummed address. Its transferFrom moves nothing, and answers false when the sender holds, or has
 * approved the caller, less than the amount. `functions` replaces any of them.
 */
export function fakeToken(chain, address, { balances = {}, allowances = {}, functions = {} } = {}) {
  const balanceOf = (account) => BigNumber.from(balances[account] ?? 0);
  const allowance = (account, spender) => BigNumber.from(allowances[account]?.[spender] ?? 0);
  return chain.contract(address, ERC20_ABI, {
    balanceOf: ([account]) => balanceOf(account),
    allowance: ([account, spender]) => allowance(account, spender),
    transferFrom: ([sender, , amount], { from }) =>
      balanceOf(sender).gte(amount) && allowance(sender, utils.getAddress(from)).gte(amount),
    ...functions,
  });
}

/** Deploys a fake Safe at `address`, of `version`, whose `threshold` of `owners` sign its next transaction, `nonce`. */
export function fakeSafe(chain, address, { version = "1.4.1", threshold, owners, nonce }) {
  return chain.contract(
    address,
    [
      "function VERSION() view returns (string)",
      "function getThreshold() view returns (uint256)",
      "function getOwners() view returns (address[])",
      "function nonce() view returns (uint256)",
    ],
    { VERSION: () => version, getThreshold: () => threshold, getOwners: () => owners, nonce: () => nonce }
  );
}

/**
 * Makes retry()'s backoff (1s, 2s, 4s between attempts) instant while `fn` runs, so a test can exhaust
 * the retries of a call that keeps failing.
 */
export async function withoutRetryDelays(fn) {
  const setTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, _delay, ...args) => setTimeout(callback, 0, ...args);
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = setTimeout;
  }
}
