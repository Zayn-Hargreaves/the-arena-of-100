# Arena of 100 - Agent Instructions

## Project Overview

Real-time multiplayer quiz battle royale game. 100 players compete, wrong answer = eliminated. Last player standing wins.

## Tech Stack

- **Monorepo**: pnpm + Turborepo
- **Frontend**: Next.js 15 + React 19 + Zustand + Tailwind CSS
- **Backend**: NestJS + Fastify + Socket.io
- **Database**: PostgreSQL (Prisma ORM)
- **Cache**: Redis
- **Infra**: Docker Compose

## Project Structure

```
arena-of-100/
├── apps/
│   ├── api/          # NestJS backend
│   └── web/          # Next.js frontend
├── packages/
│   ├── shared/       # Shared types/events/constants
│   └── game-core/    # Pure game logic
├── infrastructure/   # Docker Compose files
└── memory-bank/      # Project documentation
    └── spec/         # Feature specs (e.g., class-cards-phase.md)
```

## Essential Commands

### Setup & Run

```bash
# 1. Start infrastructure (PostgreSQL + Redis)
docker compose -f infrastructure/docker-compose.yml up -d

# 2. Install dependencies
pnpm install

# 3. Setup database
cp apps/api/.env.example apps/api/.env
pnpm db:push

# 4. Run development servers
pnpm dev
```

### Testing

```bash
# Run all tests
pnpm test

# Run game-core tests only
pnpm --filter @arena/game-core test

# Watch mode
pnpm --filter @arena/game-core test:watch
```

### Database

```bash
# Generate Prisma client
pnpm db:generate

# Run migrations
pnpm db:migrate

# Open Prisma Studio
pnpm db:studio
```

## Package Boundaries

- **@arena/shared**: Shared types, events, constants - consumed by all other packages
- **@arena/game-core**: Pure game logic (state machine) - no external dependencies
- **@arena/api**: Backend (NestJS + Fastify + Socket.io) - depends on shared and game-core
- **@arena/web**: Frontend (Next.js) - depends only on shared

## Distributed Architecture Guardrails (Single Source of Truth)

Full matrix & invariants: [System Patterns §4](memory-bank/systemPatterns.md) · Exact enums: [state.ts](packages/shared/src/state.ts) · Pre-push review skill: `.agents/skills/distributed-arch-review/SKILL.md`.

- **Exact Lifecycles**:
  - `MatchStatus`: `CREATED → TOPIC_VOTING → COUNTDOWN → ROUND_ACTIVE → ROUND_EVALUATING → ROUND_RESULT → FINISHED`.
  - `RoomStatus`: `WAITING → COUNTDOWN → STARTING → IN_GAME → FINISHED` (never mix `WAITING` into `MatchStatus`; spectators travel on socket `JoinMode`, not `PlayerStatus`).
- **4-Tier Storage Ownership**: T0 Node memory (ephemeral, bounded + evicted), T1 Redis cache (derived, key builders + read/write generation guard), T2 Redis authoritative (`match:owner`, `match:fence`, `match:state` single-blob CAS + `match:state-revision`, `match:cmd` Streams, `match:tombstone`, `matchmaking:queue:zset`), T3 PostgreSQL (durable, ascending-ID row/advisory locks & bulk SQL).
- **Single-Writer Rule**: Non-owner nodes MUST forward match mutations via `MatchCommandService` (`makeCommandEnvelope` → `match:cmd:<id>`). Never mutate `MatchStateMachine` directly on non-owners.
- **`PersistOutcome` Before Side Effects**: Gate broadcasts, timers, and DB follow-ups on `APPLIED`; scope lease renew/release to fence/token; never map unknown Lua replies to CAS miss.
- **Lua & Redis Hygiene**: Use exported key builders, respect `REDIS_KEY_PREFIX`, use `defineCommand`/`EVALSHA`, isolate blocking `XREADGROUP` readers, retain rollback/retry markers on partial failure.
- **Timers & Replay**: Arm timers from persisted deadlines (`phaseEndsAt`, `roundResultStartedAt`, `offerExpiresAt`), separate offer timers from phase timers, re-check cancel/phase after `await`, keep live events and snapshot/delta replay fields symmetric.
- **Pre-Push Self-Review**: Before opening/updating a PR touching Redis, `match/`, `room/`, `matchmaking/`, `game-core`, or `apps/web/src/stores/`, run the `distributed-arch-review` skill checklist.

## Key Architecture Facts

- **Server-Authoritative**: All timing/validation on server (anti-cheat)
- **Event Sourcing**: All actions as immutable events (audit + replay)
- **Clean Architecture**: Domain logic isolated from infrastructure
- **Modular Monolith**: Single deployable with clear boundaries

## Critical Workflow Order

1. Always start Docker infrastructure first (`docker compose up -d`)
2. Install dependencies (`pnpm install`)
3. Setup database (`pnpm db:push`)
4. Run dev servers (`pnpm dev`)

## Repo-Specific Conventions

- **No account creation**: Guest login only for Time-to-Fun optimization
- **WebSocket events**: All real-time communication via Socket.io
- **State machine**: Match lifecycle managed by server-side state machine
- **Reconnect support**: Auto-sync state when players reconnect
- **Tie-break system**: Fair winner determination by response time

## Testing Quirks

- Game logic tests in `@arena/game-core` package
- Integration tests for API endpoints
- WebSocket event testing for real-time features

## MCP Servers

- **CodeGraphContext**: Code graph indexing for semantic code navigation and understanding. Use `cgc` CLI to re-index when major structural changes are made.
- **shadcn**: UI component generation (frontend agent).

## Common Gotchas

- Database must be running before `pnpm db:push`
- Environment variables required in `apps/api/.env`
- Port conflicts: API runs on 3001, Web on 3000
- Redis required for session and game state management

## Documentation

### Core Memory-Bank Files (read these first, in order)

1. [Product Context](memory-bank/productContext.md)
2. [System Patterns](memory-bank/systemPatterns.md)
3. [Progress](memory-bank/progress.md)
4. [Active Context](memory-bank/activeContext.md)

### Memory-Bank Read Policy

- The 4 files above are the **only default memory-bank context** for agents.
- Other files under `memory-bank/` are **supplementary / legacy notes**.
- Do **not** read supplementary docs by default.
- Read supplementary docs only when:
  - the user explicitly asks for them, or
  - one of the 4 core files explicitly points to them.

### Active Spec Docs

- **[class-cards-phase.md](memory-bank/spec/class-cards-phase.md)** — source of truth cho Phase 1-3 (Daily Challenge + Class+Card Hybrid + Integration). Locked 2026-07-30. Read khi làm việc với Class system, Card effects, Daily Challenge. Scope gồm (non-exhaustive): `packages/shared/src/cards.ts`, `classes.ts`, `events.ts`, `packages/game-core/src/card-engine.ts`, `class-engine.ts`, `MatchStateMachine`, `MatchHandler`, card validators ở API boundary, card UI components và `apps/web/src/app/daily/`. Full touch list và phases xem spec **§5.2 / §5.3**. Package rules giữ nguyên: `@arena/shared` owns types/events/constants; `@arena/api` depends on shared + game-core; `@arena/web` depends only on shared.

<!-- gitnexus:start -->

# GitNexus — Code Intelligence

This project is indexed by GitNexus as **the-arena-of-100** (12720 symbols, 34658 relationships, 765 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource                                          | Use for                                  |
| ------------------------------------------------- | ---------------------------------------- |
| `gitnexus://repo/the-arena-of-100/context`        | Codebase overview, check index freshness |
| `gitnexus://repo/the-arena-of-100/clusters`       | All functional areas                     |
| `gitnexus://repo/the-arena-of-100/processes`      | All execution flows                      |
| `gitnexus://repo/the-arena-of-100/process/{name}` | Step-by-step execution trace             |

## CLI

| Task                                         | Read this skill file                               |
| -------------------------------------------- | -------------------------------------------------- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md`       |
| Blast radius / "What breaks if I change X?"  | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?"             | `.claude/skills/gitnexus-debugging/SKILL.md`       |
| Rename / extract / split / refactor          | `.claude/skills/gitnexus-refactoring/SKILL.md`     |
| Tools, resources, schema reference           | `.claude/skills/gitnexus-guide/SKILL.md`           |
| Index, status, clean, wiki CLI commands      | `.claude/skills/gitnexus-cli/SKILL.md`             |

<!-- gitnexus:end -->

## OpenCode Kit Routing

This project also uses the OpenCode Kit (migrated from Antigravity). For agent routing protocol, automatic agent selection, and the "Applying knowledge of @..." workflow, see `.opencode/rules/GEMINI.md` and `.opencode/skills/intelligent-routing/SKILL.md`.

> **Note — clean checkout**: `.opencode/` and `opencode.json` are listed in `.gitignore` and will **not** be present after a fresh `git clone`. To provision the OpenCode Kit before using the routing docs:
>
> ```bash
> # 1. Install the OpenCode CLI (one-time, global)
> npm install -g opencode-ai
>
> # 2. Verify the installation and available commands
> opencode --version
> opencode --help   # confirm "plugin" subcommand is listed
>
> # 3. Install the official OpenCode Kit package/bootstrap command locally to generate .opencode/ and opencode.json
> opencode plugin @opencode-ai/plugin
>
> # 4. From the repo root, launch the TUI and run the /init slash command to create/update AGENTS.md
> opencode
> # Inside the TUI, type:  /init
> ```
>
> **Post-Provisioning Verification**:
> You must verify that the following files have been successfully generated in your workspace:
>
> - `.opencode/rules/GEMINI.md`
> - `.opencode/skills/intelligent-routing/SKILL.md`
>   Setup is incomplete if either file is missing.
>
> The TUI slash command `/init` only creates or updates the `AGENTS.md` file; it does not generate the `.opencode/` directory or `opencode.json` configuration file. The `opencode plugin @opencode-ai/plugin` command is required to bootstrap those files. If your version of `opencode-ai` does not show `/init` in the TUI help, upgrade: `npm install -g opencode-ai@latest`.
>
> Until the kit is provisioned the `.opencode/rules/GEMINI.md` and `.opencode/skills/intelligent-routing/SKILL.md` references above will not resolve. The rest of the agent instructions in this file are always available without this step.
