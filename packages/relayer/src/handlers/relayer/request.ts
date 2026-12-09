import { NextFunction, Response } from "express";
import { isExceptionToken, RelayerConfig } from "../../config/index.js";
import { ConfigError, RelayerError, ValidationError } from "../../exceptions/base.exception.js";
import {
  RelayerResponse,
  WithdrawalPayload,
} from "../../interfaces/relayer/request.js";
import { createModuleLogger } from "../../logger/index.js";
import { RelayRequest } from "../../middlewares/relayer/request.js";
import { web3Provider } from "../../providers/index.js";
import { RelayBody } from "../../schemes/relayer/request.scheme.js";
import { privacyPoolRelayer } from "../../services/index.js";
import { ChainId, RequestMarshall } from "../../types.js";
import { decodeWithdrawalData } from "../../utils.js";

const logger = createModuleLogger(relayRequestHandler);

/**
 * Converts a RelayRequestBody into a WithdrawalPayload.
 *
 * @param {RelayRequestBody} body - The relay request body containing proof and withdrawal details.
 * @returns {WithdrawalPayload} - The formatted withdrawal payload.
 */
function relayRequestBodyToWithdrawalPayload(
  body: RelayBody,
): WithdrawalPayload {
  return {
    ...body,
    proof: {
      proof: {
        ...body.proof,
        protocol: "groth16",
        curve: "bn128"
      },
      publicSignals: body.publicSignals,
    },
  };
}

/**
 * Parses and validates the withdrawal request body.
 *
 * @param {Request["body"]} body - The request body to parse.
 * @returns {{ payload: WithdrawalPayload, chainId: number }} - The validated withdrawal payload and chain ID.
 * @throws {ValidationError} - If the input data is invalid.
 * @throws {ConfigError} - If the chain is not supported.
 */
async function parseWithdrawal(body: RelayRequest["body"]): Promise<{ payload: WithdrawalPayload, chainId: ChainId; }> {
  const payload = relayRequestBodyToWithdrawalPayload(body);

  const chainId = body.chainId;
  const chain = new RelayerConfig().chain(chainId);
  const isChainSupportedThough = await chain.isChainSupported(chainId);

  // Check if the chain is supported early
  if (!isChainSupportedThough) {
    throw ValidationError.invalidInput({ message: `Chain with ID ${chainId} not supported.` });
  }
  return { payload, chainId };
}

/**
 * Express route handler for relaying requests.
 *
 * @param {Request} req - The incoming HTTP request.
 * @param {Response} res - The HTTP response object.
 * @param {NextFunction} next - The next middleware function.
 */
export async function relayRequestHandler(
  req: RelayRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const { payload: withdrawalPayload, chainId } = await parseWithdrawal(req.body);

    const chain = new RelayerConfig().chain(chainId);
    const maxGasPrice = await chain.max_gas_price();
    const currentGasPrice = await web3Provider.getGasPrice(chainId);

    // XXX: Block extraGas for EXCEPTION_TOKENS
    if (withdrawalPayload.feeCommitment?.extraGas && isExceptionToken(withdrawalPayload.feeCommitment?.asset)) {
      return next(RelayerError.assetNotSupported(`Extra gas feature not supported for ${withdrawalPayload.feeCommitment?.asset}`));
    }

    if (maxGasPrice !== undefined && currentGasPrice > maxGasPrice) {
      return next(ConfigError.maxGasPrice(`Current gas price ${currentGasPrice} is higher than max price ${maxGasPrice}`));
    }

    const requestResponse: RelayerResponse =
      await privacyPoolRelayer.handleRequest(withdrawalPayload, chainId);

    const response = new RequestMarshall(requestResponse);

    // The relay has already been sent at this point: bookkeeping below must
    // never turn it into an error response. feeCommitment is optional.
    try {
      const { relayFeeBPS } = decodeWithdrawalData(withdrawalPayload.withdrawal.data);
      const feeCommitment = withdrawalPayload.feeCommitment;

      // No recipient, amounts, fee commitment or tx hash: with the request
      // log's IP and time they would link a user to their withdrawal. The
      // request id leads to the stored record when an operator needs it.
      const logPayload = {
        chain_id: chainId,
        request_id: requestResponse.requestId,
        success: requestResponse.success,
        relay_fee_bps: relayFeeBPS,
      };

      logger.info("Request generated", logPayload);

      if (feeCommitment) {
        const [assetConfig] = await chain.assetConfig(feeCommitment.asset);
        if (assetConfig && relayFeeBPS >= assetConfig.fee_bps * 2n) {
          logger.warn("Relay fee is at least twice the base fee", logPayload);
        }
      }
    } catch (error) {
      logger.warn("Post-relay bookkeeping failed", { chain_id: chainId, error });
    }

    res
      .status(200)
      .json(res.locals.marshalResponse(response));
    next();
  } catch (error) {
    next(error);
  }
}
