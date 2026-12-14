export interface BuildInfo {
  /** Full git SHA of the commit the image was built from; null outside an image build. */
  commit: string | null;
  /** ISO-8601 UTC timestamp of the image build; null outside an image build. */
  builtAt: string | null;
}

/**
 * Reads the build provenance baked into the image by the Dockerfile
 * (GIT_SHA / BUILD_DATE build args). Empty or unset values map to null.
 */
export function getBuildInfo(env: NodeJS.ProcessEnv = process.env): BuildInfo {
  return {
    commit: env.GIT_SHA || null,
    builtAt: env.BUILD_DATE || null,
  };
}
