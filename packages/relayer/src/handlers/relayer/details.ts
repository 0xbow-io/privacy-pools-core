import { NextFunction, Response } from "express";
import { Address } from "viem";
import { RelayerConfig } from "../../config/index.js";
import { ErrorCode, RelayerError } from "../../exceptions/base.exception.js";
import { createModuleLogger } from "../../logger/index.js";
import { DetailsRequest } from "../../middlewares/index.js";
import { sdkProvider } from "../../providers/index.js";
import { quoteService } from "../../services/index.js";
import { ChainId, DetailsMarshall } from "../../types.js";
import { isNative } from "../../utils.js";

const logger = createModuleLogger(relayerDetailsHandler);

/**
 * The dynamic minimum is derived from the current gas price, which moves between
 * the details call and the actual relay, so it is padded to stay a useful floor.
 */
const DYNAMIC_MIN_PAD = 2n;

/** How long a computed dynamic minimum is served from cache. */
const DYNAMIC_MIN_CACHE_TTL_MS = 60_000;

/**
 * How long a failed computation is remembered, so an outage of the RPC or the
 * swap quoter doesn't turn every /details call into another slow failing probe.
 */
const DYNAMIC_MIN_FAILURE_TTL_MS = 15_000;

const dynamicMinCache = new Map<string, { min: bigint | undefined; expiresAt: number; }>();

/**
 * Computes the smallest withdrawal amount whose relay fee fits under the pool's
 * on-chain maxRelayFeeBPS at the current gas price, padded by DYNAMIC_MIN_PAD.
 *
 * The relay fee is baseFeeBPS plus a gas-cost component that scales with
 * 1/amount, so quoting a probe amount is enough to solve for the boundary:
 *   minAmount = probe * (probeFeeBPS - base) / (maxRelayFeeBPS - base)
 *
 * Returns undefined when the minimum cannot be computed (quote failure, RPC
 * failure, or no probe amount available). Throws ASSET_NOT_SUPPORTED when the
 * asset has no pool on-chain, and FEE_BPS_OUT_OF_BOUNDS when baseFeeBPS leaves
 * no headroom under the cap (no amount can be relayed); both rest on the pool
 * config, which sdkProvider.getAssetConfig caches.
 */
async function dynamicMinWithdrawAmount(
  chainId: ChainId,
  assetAddress: Address,
  baseFeeBPS: bigint,
  configuredMin: bigint,
): Promise<bigint | undefined> {
  const cacheKey = `${chainId}:${assetAddress.toLowerCase()}`;
  const cached = dynamicMinCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.min;
  }

  let min: bigint | undefined;
  try {
    const { maxRelayFeeBPS, minimumDepositAmount } = await sdkProvider.getAssetConfig(chainId, assetAddress);
    const headroomBPS = maxRelayFeeBPS - baseFeeBPS;
    if (headroomBPS <= 0n) {
      throw RelayerError.feeBpsOutOfBounds({
        message: `Relayer base fee ${baseFeeBPS} BPS is at or above pool maximum ${maxRelayFeeBPS} BPS for asset ${assetAddress}`,
        baseFeeBPS: baseFeeBPS.toString(),
        maxRelayFeeBPS: maxRelayFeeBPS.toString(),
      });
    }

    // ERC20 probes go through external swap quoters, which need a plausible
    // trade size; fall back through configured min, on-chain minimum deposit,
    // and (for native assets, where the quote is a no-op) a fixed 1 ETH probe.
    let probe = configuredMin > 0n ? configuredMin : minimumDepositAmount;
    if (probe === 0n && isNative(assetAddress)) {
      probe = 10n ** 18n;
    }

    if (probe > 0n) {
      const { feeBPS: probeFeeBPS } = await quoteService.quoteFeeBPSNative({
        chainId,
        assetAddress,
        amountIn: probe,
        baseFeeBPS,
        extraGas: false,
      });
      const variableFeeBPS = probeFeeBPS - baseFeeBPS;
      min = DYNAMIC_MIN_PAD * ((probe * variableFeeBPS + headroomBPS - 1n) / headroomBPS);
    }
  } catch (error) {
    if (error instanceof RelayerError && error.code === ErrorCode.ASSET_NOT_SUPPORTED) {
      throw error;
    }
    if (error instanceof RelayerError && error.code === ErrorCode.FEE_BPS_OUT_OF_BOUNDS) {
      const { maxRelayFeeBPS } = error.details as { maxRelayFeeBPS: string; };
      logger.error("Configured fee_bps leaves no room under the pool's max relay fee", {
        chain_id: chainId,
        asset: assetAddress,
        fee_bps: baseFeeBPS.toString(),
        max_relay_fee_bps: maxRelayFeeBPS,
      });
      throw error;
    }
    logger.warn("Failed to compute dynamic min withdraw amount", {
      chain_id: chainId,
      asset: assetAddress,
      error: error instanceof Error ? error.message : String(error),
    });
    dynamicMinCache.set(cacheKey, { min: undefined, expiresAt: Date.now() + DYNAMIC_MIN_FAILURE_TTL_MS });
    return undefined;
  }

  dynamicMinCache.set(cacheKey, { min, expiresAt: Date.now() + DYNAMIC_MIN_CACHE_TTL_MS });
  return min;
}

/**
 * Handler for the relayer details endpoint.
 * Supports querying by chain ID and asset address.
 * Returns details about the fee structure for a specific asset on a specific chain.
 *
 * @param {Request} req - The HTTP request.
 * @param {Response} res - The HTTP response.
 * @param {NextFunction} next - The next middleware function.
 */
export async function relayerDetailsHandler(
  req: DetailsRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const chainId = req.parsedQuery.chainId;
    const assetAddress = req.parsedQuery.assetAddress;

    const chain = new RelayerConfig().chain(chainId);

    const feeReceiverAddress = await chain.feeReceiverAddress();

    const [assetConfig, error] = await chain.assetConfig(assetAddress);

    if (error) {
      return next(RelayerError.assetNotSupported({
        message: `Asset ${assetAddress} for chain ${chainId} is not supported`
      }));
    }

    const configuredMin = assetConfig!.min_withdraw_amount;
    let dynamicMin: bigint | undefined;
    try {
      dynamicMin = await dynamicMinWithdrawAmount(
        chainId,
        assetAddress,
        assetConfig!.fee_bps,
        configuredMin,
      );
    } catch (e) {
      // The config can list an asset that has no pool on-chain; /quote and
      // /request refuse those, so /details must not advertise them either.
      if (e instanceof RelayerError && e.code === ErrorCode.ASSET_NOT_SUPPORTED) {
        return next(RelayerError.assetNotSupported({
          message: `Asset ${assetAddress} has no pool on chain ${chainId}`
        }));
      }
      // Advertising a minimum here would send clients after an amount that can
      // never be relayed; refuse so they pick another relayer.
      if (e instanceof RelayerError && e.code === ErrorCode.FEE_BPS_OUT_OF_BOUNDS) {
        return next(e);
      }
      throw e;
    }
    const minWithdrawAmount = dynamicMin !== undefined && dynamicMin > configuredMin
      ? dynamicMin
      : configuredMin;

    res.status(200).json(
      res.locals.marshalResponse(
        new DetailsMarshall({
          feeBPS: assetConfig!.fee_bps,
          feeReceiverAddress,
          chainId,
          maxGasPrice: await chain.max_gas_price(),
          assetAddress: assetAddress,
          minWithdrawAmount
        })
      )
    );

    next();
  } catch (error) {
    logger.error("Details handler failed", { error });
    next(error);
  }
}
