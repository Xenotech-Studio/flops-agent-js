# `flops_agent_js`

Native TypeScript/JavaScript port of the Python `flops_agent` v0.3.0 service-oriented agent kernel.

- **1:1 package layout & public contract**: mirrors `src/flops_agent/{crypto,engine,entities,executor,providers,safety,seams,tools}` + `wire.ts` + top-level exports (`__version__ = "0.3.0"`, `__all__`).
- **Strict TypeScript** (`"strict": true`) with runtime input validation at every public boundary (`crypto`, `StreamAccumulator`, `parse_tool_arguments`, `ToolRegistry`, `MemoryInbox`, `Session`, `OpenAIStreamClient`).
- **Zero runtime dependencies**: uses Node.js >= 20 built-ins (`node:crypto`, `fetch`, `ReadableStream`).

## Scripts

```bash
yarn install
yarn typecheck
yarn build
yarn test
```

## Documentation & Parity

See [docs/parity-matrix.md](./docs/parity-matrix.md) for the complete 1:1 module, API, and Python → TypeScript runtime adaptation mapping.
