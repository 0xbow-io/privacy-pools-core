import { describe, expect, it } from "vitest";
import { encodeFunctionData, toFunctionSelector } from "viem";
import {
  AGGREGATE3_SELECTOR,
  InvalidCalldata,
  validateMigrationBatch,
  WITHDRAW_SELECTOR,
} from "../src/validator.js";
import { MIGRATION_MULTICALL_ADDRESS } from "../src/config.js";
import { batch, chain, OTHER, POOL, withdrawCall } from "./helpers.js";

const ok = (
  callData: `0x${string}`,
  to: string = MIGRATION_MULTICALL_ADDRESS,
  max = 20,
) => validateMigrationBatch({ to, callData }, chain(), max);

describe("validateMigrationBatch", () => {
  it("selectors match the contract signatures", () => {
    expect(toFunctionSelector("aggregate3((address,bool,bytes)[])")).toBe(
      AGGREGATE3_SELECTOR,
    );
    expect(
      toFunctionSelector(
        "withdraw((address,bytes),(uint256[2],uint256[2][2],uint256[2],uint256[8]))",
      ),
    ).toBe(WITHDRAW_SELECTOR);
  });

  it("accepts zero-amount withdrawals on allowlisted pools", () => {
    expect(
      ok(
        batch([
          { target: POOL, callData: withdrawCall() },
          { target: POOL, callData: withdrawCall() },
        ]),
      ),
    ).toBe(2);
  });

  it("reads the withdrawn value from pubSignals[2], not another word", () => {
    expect(() =>
      ok(batch([{ target: POOL, callData: withdrawCall(1n) }])),
    ).toThrow("amount must be zero");
  });

  it("refuses a batch not sent to Multicall3", () => {
    expect(() =>
      ok(batch([{ target: POOL, callData: withdrawCall() }]), OTHER),
    ).toThrow(InvalidCalldata);
  });

  it("refuses calldata that is not aggregate3", () => {
    expect(() => ok(withdrawCall())).toThrow("aggregate3");
  });

  it("refuses an unknown pool", () => {
    expect(() =>
      ok(batch([{ target: OTHER, callData: withdrawCall() }])),
    ).toThrow("allowlisted");
  });

  it("refuses allowFailure=true", () => {
    expect(() =>
      ok(
        batch([{ target: POOL, allowFailure: true, callData: withdrawCall() }]),
      ),
    ).toThrow("allowFailure");
  });

  it("refuses any function other than withdraw()", () => {
    const transfer = encodeFunctionData({
      abi: [
        {
          type: "function",
          name: "transfer",
          inputs: [{ type: "address" }, { type: "uint256" }],
          outputs: [],
          stateMutability: "nonpayable",
        },
      ],
      functionName: "transfer",
      args: [OTHER, 1n],
    });
    expect(() => ok(batch([{ target: POOL, callData: transfer }]))).toThrow(
      "withdraw()",
    );
  });

  it("refuses truncated withdraw() calldata", () => {
    expect(() =>
      ok(
        batch([
          {
            target: POOL,
            callData: withdrawCall().slice(0, 200) as `0x${string}`,
          },
        ]),
      ),
    ).toThrow("truncated");
  });

  it("refuses empty and oversized batches", () => {
    expect(() => ok(batch([]))).toThrow("no calls");
    const three = batch(
      [0, 1, 2].map(() => ({ target: POOL, callData: withdrawCall() })),
    );
    expect(() => ok(three, MIGRATION_MULTICALL_ADDRESS, 2)).toThrow(
      "more than 2",
    );
  });

  it("refuses undecodable bytes after the selector", () => {
    expect(() => ok(`${AGGREGATE3_SELECTOR}1234`)).toThrow("decode");
  });
});

describe("only the exact call the v1 site builds (gas padding)", () => {
  const encode = (processooor: string, data: `0x${string}`) =>
    encodeFunctionData({
      abi: [
        {
          type: "function",
          name: "withdraw",
          stateMutability: "nonpayable",
          outputs: [],
          inputs: [
            {
              name: "w",
              type: "tuple",
              components: [
                { name: "processooor", type: "address" },
                { name: "data", type: "bytes" },
              ],
            },
            {
              name: "p",
              type: "tuple",
              components: [
                { name: "pA", type: "uint256[2]" },
                { name: "pB", type: "uint256[2][2]" },
                { name: "pC", type: "uint256[2]" },
                { name: "pubSignals", type: "uint256[8]" },
              ],
            },
          ],
        },
      ],
      functionName: "withdraw",
      args: [
        { processooor: processooor as `0x${string}`, data },
        {
          pA: [1n, 2n],
          pB: [
            [3n, 4n],
            [5n, 6n],
          ],
          pC: [7n, 8n],
          pubSignals: [1n, 2n, 0n, 4n, 5n, 6n, 7n, 8n],
        },
      ],
    });

  it("refuses junk appended after the ABI-encoded args", () => {
    const padded = `${withdrawCall()}${"00".repeat(4096)}` as `0x${string}`;
    expect(() => ok(batch([{ target: POOL, callData: padded }]))).toThrow(
      "not canonical",
    );
  });

  it("refuses a non-empty Withdrawal.data", () => {
    const big = encode(MIGRATION_MULTICALL_ADDRESS, `0x${"ff".repeat(1000)}`);
    expect(() => ok(batch([{ target: POOL, callData: big }]))).toThrow(
      "data must be empty",
    );
  });

  it("refuses a processooor other than the multicall", () => {
    const other = encode(OTHER, "0x");
    expect(() => ok(batch([{ target: POOL, callData: other }]))).toThrow(
      "processooor",
    );
  });
});

describe("outer aggregate3 padding", () => {
  it("refuses junk appended after the aggregate3 array", () => {
    const padded =
      `${batch([{ target: POOL, callData: withdrawCall() }])}${"00".repeat(8192)}` as `0x${string}`;
    expect(() => ok(padded)).toThrow("aggregate3 calldata is not canonical");
  });
});
