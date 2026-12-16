# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`y-durableobjects` is a library for real-time collaboration in Cloudflare Workers using Yjs and Durable Objects. It provides WebSocket-based synchronization for Yjs documents with persistent storage.

## Common Development Commands

### Build and Development

- `pnpm build` - Build the library using tsdown. This also writes `exports` in `package.json`, from the entries in `tsdown.config.ts`
- `pnpm typecheck` - Run TypeScript type checking
- `pnpm typegen` - Generate the types of the bindings into `.cloudflare/types` with the Cloudflare CLI (`cf`). `pnpm typecheck` and `pnpm lint` run it first
- `pnpm lint` - Run all linters (ESLint and Prettier)
- `pnpm fmt` - Format code with Prettier and ESLint
- `pnpm test` - Run tests with Vitest

### Testing

- Tests use Vitest 5 and run inside workerd through `@cloudflare/vitest-plugin`
- Storage is isolated per test file, not per test: use unique room IDs or `reset()` from `cloudflare:test`
- Run a single test: `pnpm test path/to/test.test.ts`
- Tests are configured with `vitest.config.ts` using Cloudflare Workers environment
- `cloudflare.config.ts` declares the test worker `src/e2e/index.ts`. A binding gets the type of its class only if `worker` is the definition of the worker: with its name as a string, the namespace has no class

### Mutation Testing

- `pnpm mutation` - Mutate the library sources and report what the tests miss
- `pnpm mutation:diff` - Same, limited to the changes since `origin/main`
- `mutator.config.json` selects the sources; `.claude/skills/` holds the `mutator` and `mutation-test-loop` skills, installed with `npx skills` (`skills-lock.json`)
- There is no score threshold, so a surviving mutant never fails CI

### Executable Specification

- `spec/durable-object.qnt` is a [Quint](https://quint.sh) model of the SQLite design in `docs/superpowers/specs/`: the rules, the properties and the states worth reaching. `spec/design.qnt` holds its instances and concrete scenarios
- `pnpm spec` - Type check, run the scenarios, simulate with a fixed seed, and check that the specification is able to fail (about a minute; runs in CI)
- `pnpm spec:traces` - Sample runs of the model into `spec/traces.json`. Needed after every change of the model. `src/e2e/trace.test.ts` replays them against the real Durable Object
- `pnpm spec:sensitivity "timer"` - Only the observations and broken rules whose name contains "timer"
- `pnpm spec:verify` - Visit every reachable state of four small instances with TLC. Needs Java 21 and downloads Apalache, so it does not run in CI
- Run one `quint verify` at a time
- A new rule needs an `isBroken("...")` switch, and a new property a row in `EXPECTED` of `spec/check-sensitivity.mjs`
- Simulation samples random runs. It finds counterexamples but proves nothing; `spec:verify` is exhaustive only within the bounds of its instances

### Agent Skills for Users

- `plugins/y-durableobjects/skills/` holds skills for people who use this library, `.claude-plugin/marketplace.json` offers them as a Claude Code plugin. Update them together with the README when the public API or the cost changes
- `claude plugin validate .` checks the manifests. `version` is left out on purpose: users then get every commit, while a fixed version would keep them on an old copy
- Keep `skills-lock.json`: because of it, `npx skills add` does not offer the skills of `.claude/skills/` to users

### Release Process

- `pnpm release` - Publish packages using changesets

## Architecture

### Core Components

1. **YDurableObjects** (`src/yjs/index.ts`)

   - Main Durable Object class extending Cloudflare's DurableObject
   - Manages WebSocket connections and Yjs document synchronization
   - Takes `{ flushInterval }` as its third constructor argument
   - Provides JS RPC methods: `getYDoc()` and `updateYDoc()`, which takes a raw Yjs update
   - If a write fails, closes all connections with 1011 and aborts the instance

2. **WSSharedDoc** (`src/yjs/remote/ws-shared-doc.ts`)

   - Yjs document wrapper with WebSocket notification support
   - Manages awareness protocol for collaborative features
   - Replies to the requester, sends updates to everyone but the sender, and awareness to everyone (y-websocket relies on hearing its own)

3. **UpdateWriter** (`src/yjs/persistence/index.ts`)

   - Decides when updates are written: the first one at once, the following ones together
   - Owns the only timer, which exists only while updates are pending
   - `onUnsavedUpdate()` also reports updates that wait for their dependencies, for which Yjs fires no event

4. **UpdateStorage** (`src/yjs/storage/index.ts`)

   - Keeps the document in the SQLite table `updates`: the tail in row 0, the snapshot in the rows from 1
   - A write costs one billed row. Every index, `AUTOINCREMENT` or extra table would add to the bill

5. **AwarenessOwners** (`src/yjs/awareness/index.ts`)

   - Knows which connection owns which awareness state, and keeps both in the WebSocket attachment over hibernation

6. **Hono Integration** (`src/index.ts`)
   - Provides `yRoute()` helper for easy Hono app integration
   - Handles WebSocket upgrade and connection routing

### Message Protocol

- Uses binary WebSocket messages for Yjs synchronization
- Message types defined in `src/yjs/message-type/index.ts`
- Supports sync, awareness, and auth message types

### Development Constraints

1. **Cloudflare Workers Environment**

   - Code must be compatible with Workers runtime
   - Uses Cloudflare-specific APIs (DurableObject, WebSocketPair)
   - Dependencies and `cloudflare:*` stay external. Only v1 is bundled, for `y-durableobjects/v1`

2. **TypeScript Strict Mode**

   - Strict boolean expressions enforced
   - No explicit any allowed
   - Consistent type imports/exports required

3. **Code Style**
   - Kebab-case for filenames
   - No console.log in production code
   - Import ordering enforced by ESLint
   - Prettier formatting required

### Testing Approach

Tests follow these patterns:

- Unit tests for individual components
- Integration tests using Cloudflare Workers test environment
- WebSocket connection tests with mock implementations
- Storage tests with real SQLite. `RowMeter` counts the billed rows, `TestRoom` hibernates, crashes and breaks a Durable Object, and `FakeClock` controls its timers
