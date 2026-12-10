import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/providers/web3.provider.js");

import { createApp } from "../../src/app.js";
import { writeFileAtomic } from "../../src/atomicWrite.js";
import { clearConfigCache } from "../../src/config/config.js";
import { RelayerConfig } from "../../src/config/index.js";
import { validateConfigUpdateBody } from "../../src/config/schemas.js";
import { MIN_ADMIN_API_KEY_LENGTH } from "../../src/middlewares/admin/admin.middleware.js";

const CHAIN_ID = 31337;
const ASSET = "0x1111111111111111111111111111111111111111";
const CHAIN_KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
const ADMIN_KEY = "k".repeat(MIN_ADMIN_API_KEY_LENGTH) + "-admin";

describe("admin config writes", () => {
  let dir: string;
  let configPath: string;
  let backupDir: string;

  beforeEach(async () => {
    const base = JSON.parse(await readFile("./test/inputs/config.test.json", "utf8"));
    // A signer key that lives in the file itself (not in an env var).
    base.chains[0].signer_private_key = CHAIN_KEY;
    dir = await mkdtemp(join(tmpdir(), "relayer-admin-"));
    configPath = join(dir, "config.json");
    backupDir = join(dir, "backups");
    await mkdir(backupDir);
    await writeFileAtomic(configPath, JSON.stringify(base));
    vi.stubEnv("CONFIG_PATH", configPath);
    vi.stubEnv("BACKUP_CONFIG_PATH", backupDir);
    vi.stubEnv("SIGNER_PRIVATE_KEY", "");
    clearConfigCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearConfigCache();
    await rm(dir, { recursive: true, force: true });
  });

  type ConfigFile = {
    defaults: Record<string, unknown>;
    chains: { chain_name: string; supported_assets: { asset_address: string; }[]; }[];
  };

  async function onlyBackup(): Promise<ConfigFile> {
    const files = await readdir(backupDir);
    expect(files).toHaveLength(1);
    return JSON.parse(await readFile(join(backupDir, files[0]!), "utf8")) as ConfigFile;
  }

  it("applies every accepted field, not only supported_assets", async () => {
    await new RelayerConfig().updateConfig(validateConfigUpdateBody({
      chain_id: CHAIN_ID,
      chain_name: "renamed",
      max_gas_price: "7000000000",
      native_currency: { name: "Ether", symbol: "ETH", decimals: 18 },
    }).data!);

    const written = JSON.parse(await readFile(configPath, "utf8")).chains[0];
    expect(written.chain_name).toBe("renamed");
    expect(written.max_gas_price).toBe("7000000000");
    expect(written.native_currency).toEqual({ name: "Ether", symbol: "ETH", decimals: 18 });
  });

  it("rejects fields that redirect signed transactions, and unknown fields", () => {
    for (const field of [
      { rpc_url: "https://evil.example" },
      { private_tx_rpc_url: "https://evil.example?blockRange=10" },
      { entrypoint_address: "0x2222222222222222222222222222222222222222" },
      { signer_private_key: CHAIN_KEY },
      { not_a_field: 1 },
    ]) {
      expect(validateConfigUpdateBody({ chain_id: CHAIN_ID, ...field }).success).toBe(false);
    }
  });

  it("answers a PATCH with a redirecting field with 400 and leaves the file alone", async () => {
    vi.stubEnv("ADMIN_API_KEY", ADMIN_KEY);
    const before = await readFile(configPath, "utf8");
    const res = await request(await createApp())
      .patch("/admin/config")
      .set("x-api-key", ADMIN_KEY)
      .send({ chain_id: CHAIN_ID, rpc_url: "https://evil.example" });
    expect(res.status).toBe(400);
    expect(await readFile(configPath, "utf8")).toBe(before);
  });

  it("backs up the old config, not the new one", async () => {
    await new RelayerConfig().updateConfig(validateConfigUpdateBody({ chain_id: CHAIN_ID, chain_name: "renamed" }).data!);
    expect((await onlyBackup()).chains[0]!.chain_name).toBe("localhost");
  });

  it("backs up the old assets on delete", async () => {
    await new RelayerConfig().deleteConfig({ chain_id: CHAIN_ID, asset_addresses: [ASSET] } as never);
    expect((await onlyBackup()).chains[0]!.supported_assets.map((a) => a.asset_address)).toContain(ASSET);
    expect(JSON.parse(await readFile(configPath, "utf8")).chains[0].supported_assets).toHaveLength(0);
  });

  it("never writes signer keys into backups, but keeps them in the live config", async () => {
    await new RelayerConfig().updateConfig(validateConfigUpdateBody({ chain_id: CHAIN_ID, chain_name: "renamed" }).data!);

    const backup = await onlyBackup();
    expect(JSON.stringify(backup)).not.toContain(CHAIN_KEY.slice(2));
    expect(backup.chains[0]!).not.toHaveProperty("signer_private_key");
    expect(backup.defaults).not.toHaveProperty("signer_private_key");

    const live = JSON.parse(await readFile(configPath, "utf8"));
    expect(live.chains[0].signer_private_key).toBe(CHAIN_KEY);
    expect(live.defaults.signer_private_key).toBeDefined();
  });

  it("leaves an env-provided signer key out of the live file", async () => {
    vi.stubEnv("SIGNER_PRIVATE_KEY", CHAIN_KEY);
    await new RelayerConfig().updateConfig(validateConfigUpdateBody({ chain_id: CHAIN_ID, chain_name: "renamed" }).data!);
    expect(JSON.parse(await readFile(configPath, "utf8")).chains[0]).not.toHaveProperty("signer_private_key");
  });
});
