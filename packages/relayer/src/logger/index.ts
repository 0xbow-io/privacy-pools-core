import winston from 'winston';
import { redactUrls } from '../redact.js';

const logFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.errors({ stack: true }),
  winston.format.json({
    // Every string in a log line has URLs redacted: viem errors embed the RPC
    // URL, which carries the provider API key.
    replacer: (_key: string, value: unknown) => {
      if (typeof value === 'bigint') return value.toString(10);
      if (typeof value === 'string') return redactUrls(value);
      return value;
    }
  })
);

// Debug logs carry request data (amounts, addresses, quotes); keep them off
// unless explicitly asked for.
const logLevel = process.env.LOG_LEVEL || 'info';

const logger = winston.createLogger({
  level: logLevel,
  format: logFormat,
  defaultMeta: {
    service: 'privacy-pools-relayer',
    version: process.env.npm_package_version || 'unknown',
  },
  transports: [
    new winston.transports.Console({
      level: logLevel,
    })
  ]
});

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type, @typescript-eslint/no-explicit-any
type ClassOrFn = Function | InstanceType<any>;

export const createModuleLogger = (classOrFnInstance: ClassOrFn, extraPrefixes: string[] = []) =>
logger.child({
  modulePrefix: `[${typeof classOrFnInstance === 'function' ? 
    classOrFnInstance.name : 
    classOrFnInstance.constructor.name}]${extraPrefixes.map((prefix) => `[${prefix}]`).join('')} `,
})

