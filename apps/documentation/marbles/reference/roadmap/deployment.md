---
title: Marbles Deployment Targets
description: Explore planned Marbles deployment targets across containers, serverless backends, and network protocols, plus the engine seams required.
sidebar:
  label: Deployment targets
date: 2026-11-12
lastModified: 2027-01-01
---

Marbles runs today as one process per machine, hosting every workspace in
one engine subprocess it replaces on a change, driven from a terminal. The same engine should also run as a
service: on a container host, as a library inside a serverless backend, and
behind a network protocol that dashboards and MCP clients can reach.

## Goals

- The lib defines steps, workflows, triggers, runs, and sessions once. A
  driver decides where state lives, what ticks the schedules, and where
  agents execute. The CLI and daemon are one driver; a serverless backend
  is another.
- Marbles is reachable over a network with authentication, a health
  endpoint, and structured logs, so an operator can run it unattended.
- Everything the dashboard can do works without a terminal, and anything
  that asks a person can wait for an answer that arrives later over the
  wire.
- Every path, store, and executor has a default and an override, so one
  build runs on a laptop, in a container with a volume, or against tables
  in a hosted database.
- Isolation and long-running agent compute come from a pluggable sandbox:
  a local microVM, a hosted sandbox such as Vercel Sandbox, or a remote
  sandbox service of our own.

## Targets

| Target | Class | What hosts the engine |
| --- | --- | --- |
| Plain image (Docker, a VM) | Container | The daemon, with a volume at `FOUNDRY_ROOT` |
| Railway, Render | Container | The daemon, with the platform's persistent disk |
| Cloudflare Containers | Container | The daemon; disk is ephemeral, so state needs R2 or a snapshot |
| Cloudflare Workers | Isolate | Cannot host the engine; a gateway in front of a container, or a client |
| Convex | Isolate plus Node actions | The lib, driven by cron and backed by tables; agents execute remotely |

Container targets can run the daemon once the gaps below close. Isolate
targets cannot run a long-lived process, spawn children, open a Unix
socket, or keep filesystem state, so they take the library profile.

## Where things stand

What already supports these targets:

- Headless operation exists. A non-terminal `marbles` attaches and
  streams; `marbles start` launches the background daemon and attaches the
  current workspace while `marbles stop` drains and shuts it down; SIGTERM
  drains; the daemon re-hosts every workspace marked `hosted` on restart.
- The scheduler is externally drivable. `tick()` takes an injected clock,
  signal, and scheduled flag; the loop takes an injected sleep. Monitors
  record what they last saw in the trigger store, so a poll in another
  process works.
- Storage is an interface per thing the engine keeps: `RunStore`,
  `TriggerStore`, `AutomationStore` and `UsageStore`, each
  with an in-memory implementation and one in the Marbles database (SQLite).
  `@foundry/workflows`
  ships `ExecutionCoordinator` over `ExecutionRepository` and `RunJournal`
  contracts for runs, suspensions, queues, and frames.
- Sandboxes are injected. The engine takes `containers` as a value or a
  factory, and `@foundry/sandbox` defines the files, commands, processes,
  and ports facets a backend implements.
- The wire protocol is one step from JSON-RPC: id, method, params, result,
  error, and id-less notifications over a `Transport` interface. Methods
  are namespaced `workspace.*`.
- Every location is parameterized through `layout()` in `src/paths.ts`, from one
  base directory (`FOUNDRY_ROOT`) with per-directory overrides (`MARBLES_DIR`,
  `FOUNDRY_WORKSPACES_DIR`, `FOUNDRY_ARTIFACTS_DIR`, `FOUNDRY_PROCESSES_DIR`).

What blocks them:

- The only transports are a `0o600` Unix socket and stdio MCP. There is no
  HTTP, WebSocket, authentication, or health endpoint.
- There is no foreground daemon mode that attaches multiple workspaces at boot
  (`marbles start` detaches into the background for one workspace), so a fresh
  container has no foreground supervisor entrypoint until a client attaches one.
- Run persistence is hard-wired. The engine builds an in-memory
  orchestrator store hydrated from run files on disk, and writes run files
  plus the run extras (ledger, session, literals) itself. Nothing lets a
  caller supply a store.
- Run ownership lives in memory. Held runs, run scopes, and queue
  concurrency assume one long-lived instance owns active runs.
- Construction is node-bound. The engine wires the node file observer, git,
  and home and temp directories unconditionally. The workspace bucket is
  host-side on purpose: the Bun plugin loader and source watching load
  authoring files from disk.
- Lock liveness is pid-only. Locks record a pid and check it with a zero
  signal. In a container pids restart low, so a stale lock on a volume can
  look alive.
- Credentials are host-login shaped. Codex reads `auth.json` under the
  instance's `CODEX_HOME` (default `~/.codex`); Claude Code sandboxes never
  read the host Claude login and instead mount a local persistent sandbox login
  under `~/.foundry/auth/claude-code/`, or accept an API key or explicit
  `claude setup-token` token. Plan logins must never be forwarded to hosted
  third-party sandbox backends.
- Sandboxes need a hypervisor. The microVM backend needs nested
  virtualization, which container hosts do not give, and the in-memory
  backend cannot run a real CLI, so agent steps that use a sandbox fail on
  those hosts.
- A tick launches its run and awaits it in-process. Serverless invocations
  are capped (Convex Node actions: ten minutes, 512 MB), and a harness turn
  mid-CLI cannot be suspended, so a long agent step cannot finish inside
  one invocation.
- One module uses structured logging; everything else prints lines.

## Solutions

### Protocol: JSON-RPC 2.0 over any transport

Adopt JSON-RPC 2.0 framing in the process protocol: the `jsonrpc` field,
string or number ids, and `code`, `message`, `data` errors. The change is
confined to the protocol and channel modules; the `Transport` interface
carries it over the Unix socket, a WebSocket, or HTTP unchanged. MCP is
JSON-RPC 2.0, so one framing serves the daemon and the MCP server.

Plain HTTP loses the server-to-client direction that carries status lines
and workspace state. Mirror MCP Streamable HTTP: POST for requests, a
server-sent event stream for notifications. A WebSocket transport is the
other option for the daemon.

### Service surface: HTTP, auth, health, logs

Add an HTTP listener beside the socket with a bearer token, a health
endpoint that reports the daemon and each engine generation, and MCP over Streamable
HTTP as a second binding of the same server. Move printed lines to
structured events with a line renderer for terminals.

### Boot: attach at start

`marbles start --foreground --attach <source>` (repeatable), plus an
environment variable form for images, so a container runs the daemon in the
foreground and hosts its workspaces with no separate client call. Keep
`marbles stop` and the `hosted` record as the drain and restart paths.

### State: open the run store seam

Accept an `OrchestratorStore` on the engine options and give the run
extras a home in it, defaulting to the in-memory store hydrated from run
files. A durable implementation then supplies `ExecutionRepository` and
`RunJournal`. Implement Marbles' own stores for the same backend. Convex tables are
the first proof; a SQL backend is the second.

Rebuild run ownership from the store on start, so an engine constructed
cold for one tick adopts held runs and scopes the way a restarted daemon
does today.

### Locks that survive a container restart

Record a start time or boot id beside the pid in process and lock files,
and treat a pid whose start time does not match as stale.

### Credentials from the environment

An environment route for every harness: Claude through the existing token
variable, Codex through access token and account id variables, Pi through
its own auth. Document the image contract: which variables the image
needs.

### Sandboxes: a backend per host

Three backends behind the same facets: the local microVM for machines with
a hypervisor, a hosted sandbox (Vercel Sandbox) for container and
serverless hosts, and a remote sandbox service of our own exposing the same
facets over the same JSON-RPC. In the serverless profile the sandbox is
also the long-running compute: an agent step hands off to it and later
ticks poll it. Sandbox auth injects the session's credentials (API keys,
user-supplied Claude setup tokens, or Codex login tokens) into the sandbox, so
choosing a third-party backend decides where those credentials may go.

### Two drivers over one lib

- The container driver is today's daemon and engine generations with the service surface
  above, one replica per Marbles directory.
- A serverless driver, Convex first, imports the lib and defines its steps
  statically, so the workspace bucket is not involved. A cron calls
  `tick()` per schedule; tables implement the state store and the run
  store; monitors are HTTP only; agent steps hand off to a remote sandbox;
  dashboards and MCP clients speak JSON-RPC over HTTP. Workers on
  Cloudflare are a gateway or a client in front of either driver.

### Packaging

A Dockerfile that builds the app, installs the harness CLIs,
sets `FOUNDRY_ROOT` to a volume, and runs `marbles start --foreground --attach`.
Platform notes for Railway, Render, and Cloudflare Containers follow from
it.

## Order

1. JSON-RPC 2.0 framing, then an HTTP transport with a token and a health
   endpoint, and MCP over Streamable HTTP.
2. Boot-time attach, lock liveness, environment credentials, a Dockerfile.
   After this the daemon runs on a plain image, Railway, and Render, except
   for agent steps that need a sandbox (step 4).
3. The run store seam and cold-start ownership, with Convex adapters as
   the proof.
4. A hosted sandbox backend, then the remote sandbox service.
5. Structured logs throughout.
