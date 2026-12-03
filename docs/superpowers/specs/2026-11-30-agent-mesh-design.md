Design record, originally proposed on 2026-11-30. The owner selected approach B (decisions in sections 7.1 and 7.2). The phases 1-6 implementation merged in [PR #227](https://github.com/kolezka/fleet-control/pull/227). This document preserves the design, including proposals that differ from the code. See [implementation status](../../implementation-status.md) for deviations, test evidence and deployment limits.

## 1. Intent

Today Fleet Control is a set of hosts (`.4`, `.15`) driven from one operator panel. A central PostgreSQL service on `.15` holds commands and supervisor identities; each host runs its own agents. Work is assigned to one named session at a time.

The target is an agent mesh:

- hosts find each other and advertise what they can run (agents, models, free capacity);
- work is offered to the mesh, not to a fixed session, and the best-fitting agent takes it;
- several agents, possibly on several hosts, work on one task together, with one integrator;
- no single machine is required for the mesh to keep working; losing `.15` must not stop work already in progress elsewhere.

The owner earlier asked for several agents (for example five) to work on one thing instead of one agent per platform. That is the main user-visible outcome. Decentralization serves it; it is not the goal by itself.

## 2. What must not change

These are existing owner decisions. The mesh is built under them, not around them.

1. Hosts own execution. The MacBook is a client and may go offline.
2. A claim is a reservation, not acceptance or completion. Queued, claimed, accepted, running, completed, verified, reviewed, approved are separate facts.
3. Unknown outcomes are never retried automatically. No automatic requeue, no successor command (option A, confirmed 2026-11-15).
4. Each agent process has an incarnation credential; a newer incarnation fences the older one. This generalises to every lease in the mesh (section 5.3).
5. A human gate stays blocked while the operator is offline. Disconnection is never approval. An agent never approves its own sensitive request.
6. No typing into a running agent session. Work is pulled cooperatively (`cooperative_claim`, `cooperative_wait`, waker).
7. Terminal Deck layout stays: full window, host-grouped left navigation, right supervisor panel.
8. Bun only. Source layering per `docs/source-layout.md`.

## 3. Goals, non-goals, anti-goals

Goals:

- G1. Mesh membership with cryptographic host identity, replacing the static `FLEET_CONTROL_PEERS` list.
- G2. Capability and capacity advertisement per host and per agent.
- G3. Work offered to the mesh and matched to an agent by explicit policy.
- G4. Swarm runs: one task, several agents, one integrator, independent review.
- G5. No single point of failure for runs already in progress; central becomes optional.
- G6. One audit trail of who did what, under which incarnation, verifiable on any host.

Non-goals (for this plan):

- Internet-wide P2P with untrusted strangers. The mesh is the owner's hosts plus explicitly enrolled ones.
- Byzantine fault tolerance. Enrolled hosts are trusted to run code; signatures detect mistakes and stale actors, not a hostile owner.
- Replacing git as the code exchange format.

Anti-goals (failure even if it "works"):

- An unrestricted autonomous swarm. Earlier `v2/` design notes, known from project memory and not present in this checkout, list it as a non-goal; it stays one.
- Agents that change their own prompts, skills or permissions without review (spore-style "self-evolution").
- Agents that start other agents or spend money without a budget the operator set.
- Token economies, reputation markets or bidding that can override a human decision.
- Any path that turns a dropped connection or a timeout into a retry or an approval.

## 4. Approaches considered

A. **Full P2P rewrite (spore model).** libp2p, gossip, DHT, no coordinator, consensus-free market. Gives true decentralization. Costs: throws away the PostgreSQL fencing model that took weeks to prove, no ordering guarantee for approvals, new runtime outside Bun's ecosystem, and spore itself does not demonstrate several agents on one task. Rejected.

B. **Federated mesh over the tailnet, evolving what exists (recommended).** Keep HTTPS over Tailscale as transport. Give every host a signing key and its own append-only event log. Hosts gossip membership and capabilities. Each swarm run has exactly one owning host (its coordinator) holding a fenced lease; any host can become coordinator of a new run; if the owner host dies, the run is frozen and a human (or an explicit policy) transfers the lease with a higher epoch. Central PostgreSQL becomes one optional peer (archive, operator inbox), not the authority. Keeps every invariant in section 2.

C. **Keep central, add swarm runs only.** Implement G4 (several agents on one task) on today's central service. Smallest step, fastest to the user-visible outcome, but `.15` stays a single point of failure and nothing is decentralized.

Recommendation: B, delivered so that its first useful milestone is C. Phases 1 to 3 give multi-agent runs on the current architecture; phases 4 to 6 remove the central dependency. If the owner only wants the multi-agent outcome, stop after phase 3.

## 5. Design (approach B)

### 5.1 Identity and membership

- Each host generates an Ed25519 key on install (`host-key`, mode 0600, never leaves the host). Host ID = hash of the public key; the human name stays a label.
- Enrollment: the existing token-and-paste enrollment flow gains a signed membership record: `{hostId, publicKey, name, endpoints, enrolledBy, epoch}` signed by an already-enrolled operator key. The operator key lives on the MacBook (or a hardware key), not on hosts.
- Revocation: a signed revocation record with a higher epoch. Hosts reject messages from revoked keys.
- Transport: Tailscale (existing), HTTPS with the existing token checks plus message signatures. No libp2p in this plan.
- Membership gossip: each host periodically pulls the membership set from peers it knows and merges by `(hostId, epoch)`. With two or three hosts a full pull is enough; no DHT.

### 5.2 Capabilities and capacity

Each host publishes a signed, short-lived descriptor (TTL about 60 s):

- agent kinds it can start (Claude Code, DSH with provider/model pairs, already advertised for DSH);
- running agents with their observed model (existing model observer) and state (idle, busy, waiting for a human);
- limits: max concurrent agents, budget remaining (operator-set), labels (`os=macos`, `gpu`, repository checkouts present).

A stale descriptor means "unknown", never "free". This follows the existing rule that a failed host read marks state unknown, not stopped.

### 5.3 Work model

New domain objects (types in `domain/`, storage in `data/`):

- **Task**: a unit of work with acceptance criteria, repository and base commit, required labels, budget, and a required human gate list.
- **Swarm run**: one task decomposed into **work units** by a coordinator agent. Each unit has an owner scope (files, contract), dependencies, and a verification command.
- **Offer**: a work unit published to the mesh with requirements.
- **Bid** (optional, advisory): an agent's estimate (time, model, why it fits). Bids never assign work by themselves.
- **Assignment**: decided by policy (`first-fit`, `prefer-host`, `operator-picks`). Default policy is `operator-picks` for anything outside an approved run budget.
- **Lease**: `(unitId, agentIncarnation, epoch, expiresAt)`. A lease is renewed by heartbeat. An expired lease does not requeue the unit: the unit goes to `outcome_unknown` and waits for the coordinator or the operator, as with claims today.

Fencing generalises the incarnation model: every write about a unit carries the lease epoch; the owning log rejects writes with a lower epoch. Coordinator ownership of a run is itself a lease with an epoch.

### 5.4 Several agents on one task

The flow reuses phased-delivery roles, spread over hosts:

1. Operator submits a task. A coordinator agent (on any host with capacity) claims the run lease.
2. Coordinator decomposes the task into units with explicit owned paths and shared contracts. The decomposition is a phase with a human gate by default.
3. Units are offered; workers on any host claim them, each in its own git worktree on its own host, branched from the run's base commit.
4. Workers push branches to the shared remote (GitHub or a bare repo on a host). Git is the shared state for code; the mesh log carries only metadata.
5. The coordinator integrates in its own worktree, reruns each unit's verification, and resolves contract conflicts. It is the single integrator.
6. A fresh reviewer from another model family reviews the integrated revision.
7. The human gate approves the phase revision. Approval does not start the next phase.

Limits per run: max agents, max wall time, max spend, max fix rounds. Exceeding any limit stops new offers and raises a request; it never kills running work silently.

### 5.5 Durable state without a central authority

- Each host keeps an append-only, signed, hash-chained event log (SQLite, `bun:sqlite`), extending the existing host journal.
- Every event is owned by exactly one writer: unit events by the lease holder, run events by the run coordinator, gate decisions by the operator key. No multi-writer records, so no CRDT or consensus is needed.
- Hosts replicate each other's logs by pulling ranges after a cursor (the existing cursor pattern). Any host can verify any event's signature and chain.
- Gate decisions are signed by the operator key and are valid on every host. An offline operator means pending gates stay pending everywhere.
- Central PostgreSQL becomes a peer that stores a full replica and serves the operator inbox. Losing it loses convenience, not state.

Failure cases:

- Coordinator host dies: run is frozen. Workers finish their current unit and report into their own logs. A new coordinator lease (higher epoch) is granted only by the operator or by a run-level policy the operator set in advance. Nothing reruns automatically.
- Worker host dies mid-unit: lease expires, unit becomes `outcome_unknown`, coordinator decides (inspect branch, reassign, or drop), never an automatic retry.
- Network split: each side keeps its own log; no side can approve gates without the operator key; the coordinator lease prevents two coordinators for one run.

### 5.6 Operator interface

- Terminal Deck left navigation stays host-grouped. Add a mesh status line per host (descriptor age, capacity) and a "Runs" group listing swarm runs that span hosts.
- Right supervisor panel gains a run view: units, owner agent and host, lease state, verification and review results, pending gates.
- MCP for the local assistant: `mesh_status`, `task_submit`, `run_inspect`, `gate_answer` (operator-signed), `unit_reassign` (operator only).

### 5.7 Shared skills and lessons

Optional, late: a git repository of reviewed skills that hosts pull. Changes go through a normal review. No automatic publication by agents.

## 6. Phased delivery

Each phase ends with its own PR, tests run, independent review and an owner decision before the next.

| Phase | Deliverable | Acceptance | Needs authorization |
|---|---|---|---|
| 0 | This document approved; decisions in section 7 answered | Owner answers | none |
| 1 | Domain types: task, swarm run, work unit, lease with epoch; unit state machine including `outcome_unknown`; layering tests | Offline tests: epoch fencing rejects stale writes; lease expiry never requeues; mutation control proves each guard | none (local) |
| 2 | Swarm runs on the current central service (approach C slice): coordinator claims a run, decomposes, workers claim units via cooperative tools, integrator merges, reviewer reviews | Local real-agent smoke: 1 coordinator plus 3 workers plus 1 reviewer on one fixture repo, correct integrated result, no file changes outside owned paths | paid agent runs |
| 3 | Run view in Terminal Deck and MCP tools | Browser check desktop and narrow; layout unchanged otherwise | none (local) |
| 4 | Host keys, signed membership, capability descriptors, gossip over tailnet; replaces `FLEET_CONTROL_PEERS` | Offline tests for signature, revocation, stale descriptor = unknown; two-host test on `.4` and `.15` | key install and deploy on both hosts |
| 5 | Signed hash-chained per-host logs, pull replication, operator-signed gates valid on any host | Tests: tampered event rejected; replica converges; gate decision verifiable offline | deploy |
| 6 | Mesh-wide offers and leases without central; central demoted to replica peer | Kill-the-coordinator and kill-`.15` drills on test fleets: in-flight units finish, nothing reruns, run resumes only after operator transfer | drills on real hosts |
| 7 | Optional: reviewed skill repository; additional enrolled hosts | Per owner | per host |

Stopping after phase 3 gives the multi-agent outcome with today's architecture. Phases 4 to 6 are the decentralization.

## 7. Decisions only the owner can make

1. Approach: B (federated mesh, recommended), A (full P2P) or C (multi-agent on central only)?
2. Who may assign units: operator only, coordinator within an approved budget, or advisory bids plus coordinator?
3. Where the operator signing key lives: MacBook keychain, hardware key, or both.
4. Shared code remote for runs: GitHub repositories, or a bare repository on a host?
5. Coordinator failover: operator-only transfer, or a pre-approved per-run policy?
6. Default per-run limits (agents, wall time, spend).
7. Which real project gets the first swarm run. `.4` has no real fleet yet.

### 7.1 Owner answers (2026-12-01)

| # | Decision | Answer |
|---|---|---|
| 1 | Approach | B, federated mesh over the tailnet |
| 2 | Unit assignment | Coordinator assigns within the operator-approved run budget; anything outside the budget goes to the operator |
| 3 | Operator signing key | MacBook keychain |
| 4 | Shared code remote | GitHub repositories |
| 5 | Coordinator failover | Operator-only transfer; no pre-approved policy |
| 6 | Default per-run limits | 5 agents, 48 hours wall time, 1000 USD spend |
| 7 | First real swarm run | https://github.com/kolezka/spiderfoottoe |

Consequences for the design:

- Section 5.3: the default assignment policy is coordinator-assigns inside the approved budget; `operator-picks` applies outside it. Bids stay advisory.
- Section 5.5: a dead coordinator freezes the run until the operator grants a new coordinator lease. No run-level failover policy is implemented.
- Section 5.1: gate decisions are signed only while the MacBook is online and unlocked. A keychain key cannot sign from a host, which matches invariant 5.
- The limits are ceilings a run may not exceed, not spending authorization. Each paid run (phase 2 smoke, the first spiderfoottoe run) still needs its own approval.

### 7.2 Owner answers (2026-12-03)

| # | Question | Answer |
|---|---|---|
| 1 | Cross-family review while Codex is not logged in | Claude reviewers are accepted; reports say they are the same family |
| 2 | Narrowed phase 6 (one owning host per run, operator-signed moves) | Build the rest: mesh-wide offers, advisory bids, workers on other hosts, central PostgreSQL as a replica peer |
| 3 | Mesh on the installed services with a real operator key | Yes. The builder generates the key and keeps it in the keychain itself |

The key is made on the Mac mini (`.4`), where this work runs, and kept in its login keychain. Section 7.1 named the MacBook. Moving the key there means copying it or making a new key and issuing a new membership.

## 8. Left to the builder

Message encoding (JSON with detached Ed25519 signatures is the default), table layouts, gossip interval, descriptor TTL tuning, exact MCP tool shapes, and UI details within the existing tokens.

## 9. Sources

- Current architecture: `docs/architecture.md`, `docs/HANDOFF.md`, `docs/owner-decisions.md`, `docs/claim-recovery-proposal.md`.
- Prior art read 2026-11-30: https://github.com/jiusanzhou/spore (README, docs/ARCHITECTURE.md). Useful: offer, progress and verify messages, ACP runtime adapter, signed identities. Not adopted: token economy, self-evolution, autonomous spawning, libp2p. Its own README reports SWE-bench results with "no swarm involvement" and its swarm demo runs independent tasks.
- Not yet read: p2p-swarm, microsoft/Agensh (repository name unverified).
