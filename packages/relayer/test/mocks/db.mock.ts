import { vi } from "vitest";

export function createDbMock() {
  return {
    initialized: true,
    createNewRequest: vi.fn(),
    updateBroadcastedRequest: vi.fn(),
    updateFailedRequest: vi.fn(),
    recordRelayRevert: vi.fn(),
    countRelayReverts: vi.fn().mockResolvedValue(0),
    pruneOlderThan: vi.fn().mockResolvedValue({ requests: 0, reverts: 0 }),
  };
}
