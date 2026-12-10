import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { ConfigError } from "../../src/exceptions/base.exception.js";
import {
  MIN_ADMIN_API_KEY_LENGTH,
  resolveAdminApiKey,
} from "../../src/middlewares/admin/admin.middleware.js";
import { redactUrl } from "../../src/redact.js";

const ADMIN_KEY = "a".repeat(MIN_ADMIN_API_KEY_LENGTH) + "-correct-admin-key";
const WRONG_KEY = "b".repeat(MIN_ADMIN_API_KEY_LENGTH) + "-wrong-key-must-not-be-logged";

describe("resolveAdminApiKey", () => {
  it("disables the admin API when the key is unset or empty", () => {
    expect(resolveAdminApiKey({} as NodeJS.ProcessEnv)).toBeNull();
    expect(resolveAdminApiKey({ ADMIN_API_KEY: "" } as NodeJS.ProcessEnv)).toBeNull();
  });

  it("refuses a key shorter than the minimum length", () => {
    const short = "x".repeat(MIN_ADMIN_API_KEY_LENGTH - 1);
    expect(() => resolveAdminApiKey({ ADMIN_API_KEY: short } as NodeJS.ProcessEnv)).toThrow(ConfigError);
  });

  it("accepts a key of the minimum length", () => {
    const key = "x".repeat(MIN_ADMIN_API_KEY_LENGTH);
    expect(resolveAdminApiKey({ ADMIN_API_KEY: key } as NodeJS.ProcessEnv)).toBe(key);
  });
});

describe("admin API", () => {
  const saved = process.env.ADMIN_API_KEY;

  afterEach(() => {
    if (saved === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = saved;
    vi.restoreAllMocks();
  });

  describe("without ADMIN_API_KEY", () => {
    beforeEach(() => {
      delete process.env.ADMIN_API_KEY;
    });

    it("does not mount the admin routes", async () => {
      const app = await createApp();
      const res = await request(app).delete("/admin/config").set("x-api-key", WRONG_KEY).send({});
      expect(res.status).toBe(404);
    });
  });

  describe("with ADMIN_API_KEY", () => {
    beforeEach(() => {
      process.env.ADMIN_API_KEY = ADMIN_KEY;
    });

    it("refuses startup with a too-short key", async () => {
      process.env.ADMIN_API_KEY = "short";
      await expect(createApp()).rejects.toThrow(ConfigError);
    });

    it("rejects a missing key with 401", async () => {
      const res = await request(await createApp()).delete("/admin/config").send({});
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHORIZED");
    });

    it("rejects an empty key with 401", async () => {
      const res = await request(await createApp()).delete("/admin/config").set("x-api-key", "").send({});
      expect(res.status).toBe(401);
    });

    it("rejects a wrong key with 401, including one of a different length", async () => {
      const app = await createApp();
      for (const key of [WRONG_KEY, "short", ADMIN_KEY + "x", ADMIN_KEY.slice(0, -1)]) {
        const res = await request(app).delete("/admin/config").set("x-api-key", key).send({});
        expect(res.status).toBe(401);
      }
    });

    it("lets the correct key through to the handler", async () => {
      // An invalid body proves auth passed (validation runs after it) without writing config.
      const res = await request(await createApp()).delete("/admin/config").set("x-api-key", ADMIN_KEY).send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_INPUT");
    });

    it("never writes the expected or the provided key to the logs", async () => {
      const output: string[] = [];
      const capture = (chunk: unknown) => {
        output.push(String(chunk));
        return true;
      };
      vi.spyOn(process.stdout, "write").mockImplementation(capture as typeof process.stdout.write);
      vi.spyOn(process.stderr, "write").mockImplementation(capture as typeof process.stderr.write);
      // winston's Console transport writes to console._stdout / console._stderr directly.
      const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream };
      for (const stream of [streams._stdout, streams._stderr]) {
        if (stream && stream !== process.stdout && stream !== process.stderr) {
          vi.spyOn(stream, "write").mockImplementation(capture as typeof stream.write);
        }
      }
      for (const level of ["log", "info", "warn", "error", "debug"] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          output.push(args.map(String).join(" "));
        });
      }

      const app = await createApp();
      await request(app).delete("/admin/config").set("x-api-key", WRONG_KEY).send({});
      await request(app).delete("/admin/config").set("x-api-key", ADMIN_KEY).send({});

      const logs = output.join("\n");
      expect(logs).toContain("rejected request");
      expect(logs).not.toContain(WRONG_KEY);
      expect(logs).not.toContain(ADMIN_KEY);
    });
  });
});

describe("redactUrl", () => {
  it("keeps only the origin of URLs that carry a path, query or credentials", () => {
    expect(redactUrl("https://eth-mainnet.g.alchemy.com/v2/SECRETKEY")).toBe(
      "https://eth-mainnet.g.alchemy.com/<redacted>",
    );
    expect(redactUrl("https://rpc.example.com/?apikey=SECRET")).toBe("https://rpc.example.com/<redacted>");
    expect(redactUrl("https://user:SECRET@rpc.example.com")).toBe("https://rpc.example.com/<redacted>");
  });

  it("leaves a bare origin as is", () => {
    expect(redactUrl("https://rpc.example.com")).toBe("https://rpc.example.com");
    expect(redactUrl("http://127.0.0.1:8545/")).toBe("http://127.0.0.1:8545");
  });

  it("fully redacts values that are not URLs and passes undefined through", () => {
    expect(redactUrl("not a url SECRET")).toBe("<redacted>");
    expect(redactUrl(undefined)).toBeUndefined();
  });
});
