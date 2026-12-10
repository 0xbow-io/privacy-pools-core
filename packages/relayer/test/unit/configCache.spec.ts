import { mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { writeFileAtomic } from "../../src/atomicWrite.js";
import { RelayerConfig } from "../../src/config/index.js";
import { clearConfigCache } from "../../src/config/config.js";
import { QuoterError } from "../../src/exceptions/base.exception.js";
import { relayQuoteHandler } from "../../src/handlers/index.js";
import { quoteService } from "../../src/services/index.js";

function captureLogs(): () => string {
  const output: string[] = [];
  const capture = (chunk: unknown) => {
    output.push(String(chunk));
    return true;
  };
  const streams = console as unknown as { _stdout?: NodeJS.WriteStream; _stderr?: NodeJS.WriteStream };
  for (const stream of [process.stdout, process.stderr, streams._stdout, streams._stderr]) {
    if (stream) vi.spyOn(stream, "write").mockImplementation(capture as never);
  }
  return () => output.join("");
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("config cache", () => {
  let dir: string;
  let path: string;
  let base: Record<string, unknown>;

  beforeEach(async () => {
    base = JSON.parse(await readFile("./test/inputs/config.test.json", "utf8"));
    dir = await mkdtemp(join(tmpdir(), "relayer-config-"));
    path = join(dir, "config.json");
    // Its chain takes the signer key from `defaults`, so loading logs a "Using default" warning.
    await writeFileAtomic(path, JSON.stringify(base));
    vi.stubEnv("CONFIG_PATH", path);
    clearConfigCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearConfigCache();
    await rm(dir, { recursive: true, force: true });
  });

  it("logs the default-value warnings once, not on every lookup", async () => {
    const logs = captureLogs();
    const config = new RelayerConfig();
    for (let i = 0; i < 5; i++) {
      await config.fullConfig();
      await config.chain(31337 as never).signerPrivateKey();
    }
    expect(count(logs(), "Using default signer_private_key")).toBe(1);
  });

  it("doesn't reparse when only the file's metadata changes (secret volumes)", async () => {
    const logs = captureLogs();
    const config = new RelayerConfig();
    await config.fullConfig();
    for (let i = 1; i <= 3; i++) {
      // Same content, new mtime; a rewrite with identical content also gets a new inode.
      await utimes(path, new Date(), new Date(Date.now() + i * 1000));
      await writeFileAtomic(path, await readFile(path, "utf8"));
      await config.fullConfig();
    }
    expect(count(logs(), "Using default signer_private_key")).toBe(1);
  });

  it("reloads when the file changes", async () => {
    const config = new RelayerConfig();
    expect((await config.fullConfig()).sqlite_db_path).toContain(":memory:");

    await writeFileAtomic(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), sqlite_db_path: "/tmp/changed.sqlite" }));

    expect((await config.fullConfig()).sqlite_db_path).toBe("/tmp/changed.sqlite");
  });

  it("hands out copies, so callers cannot change the cached config", async () => {
    const config = new RelayerConfig();
    await config.fullConfig(); // load into the cache
    const first = await config.fullConfig(); // served from the cache
    first.chains[0]!.chain_id = 999 as never;
    first.sqlite_db_path = "/tmp/mutated";

    const second = await config.fullConfig();
    expect(second.chains[0]!.chain_id).toBe(31337);
    expect(second.sqlite_db_path).toContain(":memory:");
  });

  it("still fails cleanly when the file is missing", async () => {
    vi.stubEnv("CONFIG_PATH", join(dir, "missing.json"));
    await expect(new RelayerConfig().fullConfig()).rejects.toThrow("Invalid config");
  });
});

describe("quote handler logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs a client-side quote rejection as a warning, not an error", async () => {
    vi.spyOn(quoteService, "quoteFeeBPSNative").mockRejectedValue(
      QuoterError.assetNotSupported("Asset not supported: 0x000000000000000000000000000000000000dEaD"),
    );
    const logs = captureLogs();
    const res = { status: vi.fn(() => res), json: vi.fn(() => res), locals: { marshalResponse: vi.fn() } };
    const next = vi.fn();

    await relayQuoteHandler(
      { body: { chainId: 31337, amount: 1_000_000_000_000_000_000n, asset: "0x1111111111111111111111111111111111111111" } } as never,
      res as never,
      next,
    );

    expect(next.mock.calls[0]?.[0]).toBeInstanceOf(QuoterError);
    expect(logs()).toContain("Quote rejected");
    expect(logs()).not.toContain('"level":"error"');
  });
});
