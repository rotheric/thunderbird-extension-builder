// Imported first by src/adapters/mcp/client.ts, the only module that may import the MCP client, so
// the guard cannot be bypassed or reordered by a caller.
//
// Zod 4 probes `new Function("")` when an object schema is created and, when it works, compiles a
// fast path with `new Function`. The extension CSP forbids that, and Firefox reports the caught
// probe as a CSP violation even though the throw is swallowed. `jitless` makes Zod skip both the
// probe and the fast path. ES modules evaluate in import order, so importing this module first
// sets the flag before the MCP client creates its schemas. docs/compatibility.md ("Eval
// allowlist") records the one remaining occurrence in the bundle as guarded by this flag.
import { z } from "zod/v4";

z.config({ jitless: true });
