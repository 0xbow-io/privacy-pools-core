import { z } from "zod";
import { zAddress, zChainId, zPositiveBigInt } from "../shared.schemes.js";

const zQuoteRequest = z.object({
  chainId: zChainId,
  amount: zPositiveBigInt,
  asset: zAddress,
  recipient: zAddress.optional(),
  extraGas: z.boolean().optional(), // TODO this was missing before? idk added it back just in case
  /**
   * Optional stealth withdrawal: `recipient` is the one-time ERC-5564 address, and the relayer builds the
   * announcement metadata (view tag, asset, amount after fees) into the signed withdrawal data.
   */
  stealth: z.object({
    schemeId: z.number().int().nonnegative().optional(),
    ephemeralPubKey: z.string().regex(/^0x[0-9a-fA-F]+$/),
    viewTag: z.string().regex(/^0x[0-9a-fA-F]{2}$/),
  }).optional(),
});

export type QuoteBody = z.infer<typeof zQuoteRequest>; 

export const validateQuoteBody = (data: unknown) => {
  const result = zQuoteRequest.safeParse(data);
  return {
    ...result,
    errors: result.success ? undefined : result.error.errors.map(err => ({ 
      message: `${err.path.join('.')}: ${err.message}` 
    }))
  };
};
