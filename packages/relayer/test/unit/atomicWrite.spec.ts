import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeFileAtomic } from "../../src/atomicWrite.js";

describe("writeFileAtomic", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "atomic-write-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("replaces the file and leaves no temporary files behind", async () => {
    const path = join(dir, "config.json");
    await writeFile(path, '{"old":true}');

    await writeFileAtomic(path, '{"new":true}');

    expect(await readFile(path, "utf8")).toBe('{"new":true}');
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  it("never lets a concurrent reader see a partial file", async () => {
    const path = join(dir, "config.json");
    const big = (n: number) => JSON.stringify({ n, pad: "x".repeat(2_000_000) });
    await writeFile(path, big(0));

    let writing = true;
    const reads: Promise<number> = (async () => {
      let bad = 0;
      while (writing) {
        try {
          JSON.parse(await readFile(path, "utf8"));
        } catch {
          bad++;
        }
      }
      return bad;
    })();

    for (let i = 1; i <= 25; i++) {
      await writeFileAtomic(path, big(i));
    }
    writing = false;

    expect(await reads).toBe(0);
    expect(JSON.parse(await readFile(path, "utf8")).n).toBe(25);
  });

  it("cleans up and rethrows when the write fails", async () => {
    const path = join(dir, "missing-dir", "config.json");
    await expect(writeFileAtomic(path, "{}")).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });
});
