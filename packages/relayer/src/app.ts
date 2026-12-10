import bodyParser from "body-parser";
import cors from "cors";
import express, { Express, Request, Response } from "express";
import { ForbiddenError } from "./exceptions/base.exception.js";
import { getBuildInfo } from "./buildInfo.js";
import { rateLimits, resolveTrustProxy } from "./middlewares/rateLimit.js";
import { RelayerConfig } from "./config/index.js";
import { createModuleLogger } from "./logger/index.js";
import { createAdminMiddleware, resolveAdminApiKey } from "./middlewares/admin/admin.middleware.js";
import {
  errorHandlerMiddleware,
  marshalResponseMiddleware,
  notFoundMiddleware,
} from "./middlewares/index.js";
import { adminRouter, relayerRouter } from "./routes/index.js";

const logger = createModuleLogger(express);

// CORS config - allow all origins by default for development and testnet
function corsOptions(allowedDomains: string[], corsAllowAll: boolean) {
  const isTestnetRelayer = process.env.NODE_ENV === 'production' &&
    (process.env.RELAYER_HOST === 'testnet-relayer.privacypools.com' ||
      process.env.HOST === 'testnet-relayer.privacypools.com');

  const shouldAllowAll = corsAllowAll || isTestnetRelayer;

  return {
    origin: shouldAllowAll ? '*' : function (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
      // Allow requests without origin (like mobile apps) or from allowed domains
      if (!origin || allowedDomains.indexOf(origin) !== -1) {
        callback(null, true);
      } else {
        logger.warn('Request blocked by CORS middleware', { origin });
        callback(ForbiddenError.originNotAllowed());
      }
    },
    credentials: true,
    optionsSuccessStatus: 200
  };

}

export async function createApp(): Promise<Express> {
  // Initialize the express app
  const app: Express = express();
  // Client IPs (for rate limiting) come from X-Forwarded-For behind a proxy.
  app.set("trust proxy", resolveTrustProxy());

  app.use(bodyParser.json());
  app.use(marshalResponseMiddleware);
  const config = new RelayerConfig();

  const {
    allowed_domains,
    cors_allow_all
  } = await config.fullConfig();

  app.use(cors(corsOptions(allowed_domains, cors_allow_all)));

  // ping route
  // Health check. Answers and stops: passing on to the 404 handler after
  // responding raised ERR_HTTP_HEADERS_SENT on every check.
  app.get("/ping", (_req: Request, res: Response) => {
    res.send("pong");
  });

  // build provenance: which commit this deployment runs
  app.get("/version", (_req: Request, res: Response) => {
    res.json(getBuildInfo());
  });

  // relayer route
  app.use("/relayer", relayerRouter());

  // admin route: only mounted when ADMIN_API_KEY is set
  const adminApiKey = resolveAdminApiKey();
  if (adminApiKey) {
    app.use("/admin", rateLimits.admin(), createAdminMiddleware(adminApiKey), adminRouter());
    logger.info("Admin API enabled");
  } else {
    logger.info("Admin API disabled: ADMIN_API_KEY is not set");
  }

  // Error and 404 handling
  app.use([errorHandlerMiddleware, notFoundMiddleware]);

  return app;
}
