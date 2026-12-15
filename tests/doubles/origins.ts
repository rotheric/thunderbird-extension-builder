import type { OriginPermissions } from "../../src/domain";

/**
 * Host permissions that are all granted: for the tests that exercise something other than the permission (the composition root asks
 * `origins.has` before every model and MCP request, E1, and a composition built without a browser has no `browser.permissions`). The
 * tests that are about the permission use `FakeOrigins` (tests/application/onboarding-rig.ts), which starts with none.
 */
export const allowAllOrigins: OriginPermissions = {
  has: async () => true,
  request: async () => true,
  remove: async () => true,
};
