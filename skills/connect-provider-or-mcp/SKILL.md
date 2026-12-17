---
name: connect-provider-or-mcp
description: Configure or add a model provider (Ollama, an OpenAI-compatible server, OpenAI, Anthropic) or a Streamable HTTP MCP server with header, bearer or OAuth authentication. Use when the user names a model, an API key or an external tool server.
---

# Connect a provider or an MCP server

Read `docs/provider-and-mcp-auth.md` and `docs/capabilities.md` first.

1. Most requests need no code: the user enters the provider, model, address and API key in the settings page (generative and
   embedding models are configured separately) or the onboarding wizard. Explain where the key is stored (`storage.local`, not an
   operating-system vault) and which data the provider will receive.
2. For a local Ollama, the user must start Ollama with `OLLAMA_ORIGINS=moz-extension://*`, otherwise it refuses the extension.
3. A new provider kind is code: add its capability row in `src/adapters/models/capabilities.ts` and the table in
   `docs/capabilities.md` together (a test compares them), and build its client behind the `ModelClient` port in `src/adapters/pi/`
   or a new adapter wired in `src/composition.ts`. Every request goes through the permitted fetch, which checks the host permission
   for exactly that origin first.
4. An MCP server is added in the settings page with its address and authentication (`none`, `header`, `bearer` or `oauth`). Tools
   are discovered, and only the ones the user selects are registered. Each call asks for confirmation with the address; a workflow's
   call instead needs the tool on its allow-list and the server in its grant. Tool descriptions and results are untrusted text.
5. OAuth uses `identity.launchWebAuthFlow` with PKCE. It works against the local mock authorization server in the tests, but
   no real authorization server has been verified yet (MV-5): tell the user so and record the result if they try one. An
   authorization server on another origin needs its own host permission: the settings page names it and offers "Allow <origin>
   and sign in", and nothing is sent to it before the user allows it (see `docs/provider-and-mcp-auth.md`). Tell the user which
   authorization server the MCP server points to.
6. Run `npm test` and the checks in `skills/build-and-verify/SKILL.md`. Live provider behaviour is verified by hand (MV-4).
