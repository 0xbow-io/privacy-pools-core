import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { getBuildInfo } from "../../src/buildInfo.js";

describe("getBuildInfo", () => {
  it("reads commit and build time from the environment", () => {
    expect(
      getBuildInfo({ GIT_SHA: "deadbeef", BUILD_DATE: "2026-12-09T10:00:00Z" } as NodeJS.ProcessEnv),
    ).toEqual({ commit: "deadbeef", builtAt: "2026-12-09T10:00:00Z" });
  });

  it("maps unset and empty values to null", () => {
    expect(getBuildInfo({} as NodeJS.ProcessEnv)).toEqual({ commit: null, builtAt: null });
    expect(getBuildInfo({ GIT_SHA: "", BUILD_DATE: "" } as NodeJS.ProcessEnv)).toEqual({
      commit: null,
      builtAt: null,
    });
  });
});

describe("GET /version", () => {
  const saved = { sha: process.env.GIT_SHA, date: process.env.BUILD_DATE };

  afterEach(() => {
    if (saved.sha === undefined) delete process.env.GIT_SHA;
    else process.env.GIT_SHA = saved.sha;
    if (saved.date === undefined) delete process.env.BUILD_DATE;
    else process.env.BUILD_DATE = saved.date;
  });


  it("serves the build provenance", async () => {
    process.env.GIT_SHA = "24468f4a384f8c5cf9e0759cf2a0f5b3776484b4";
    process.env.BUILD_DATE = "2026-12-09T12:00:00Z";
    const res = await request(await createApp()).get("/version");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      commit: "24468f4a384f8c5cf9e0759cf2a0f5b3776484b4",
      builtAt: "2026-12-09T12:00:00Z",
    });
  });

  it("serves nulls outside an image build", async () => {
    delete process.env.GIT_SHA;
    delete process.env.BUILD_DATE;
    const res = await request(await createApp()).get("/version");
    expect(res.body).toEqual({ commit: null, builtAt: null });
  });
});
