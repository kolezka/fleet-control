# Working with the agent mesh

Use the mesh when one task needs workers on more than one workstation. If you only need to view sessions from several hosts in one browser, use the [multi-host gateway](multi-host.md) instead. A gateway connection does not enroll a host in the mesh.

## Follow a unit from offer to result

Suppose host A owns a run and a worker on host B can run the tests. Each host keeps its own signed log and pulls entries from its peers. The coordinator and the worker therefore need not see an update at the same instant.

1. On B, `mesh_offers` lists ready units and matching live hosts based on the logs B has copied. A worker can send an estimate with `mesh_bid`. Seeing a unit or bidding on it does not reserve it.
2. On A, the coordinator (within budget) or the operator uses `swarm_unit_assign` to lease the unit to `agent@B` with the worker incarnation advertised by B. The lease identifies one assignment by epoch; a worker cannot use an old assignment to overwrite a new one.
3. On B, the worker uses `mesh_assigned` to find its lease and `mesh_work` to report `start`, `heartbeat` or `submit`. A submission identifies the branch and commit. Success on B means B logged the request, not that A accepted it.
4. Check `swarm_run_inspect` on A after replication. Look there for the unit state and refusal events before acting on a missing result. A submitted unit still needs verification and integration; it is not operator approval.

## Trust, outages and approvals

Mesh participation is opt-in. Configure `FLEET_CONTROL_MESH_NAME` (the signed member name), `FLEET_CONTROL_MESH_KEY` (the local host key file) and `FLEET_CONTROL_MESH_OPERATOR_KEY` (the operator's **public** key) together. The operator signs the membership; configuring a seed URL only tells the host where to look for it. For authenticated remote peers use HTTPS and a bearer token file (`FLEET_CONTROL_MESH_PEER_TOKEN_FILE`). Never put the operator's private signing key in a host environment variable. See the [host settings parser](../src/mesh-config.ts) and [operator signing tool](../scripts/mesh-operator.ts) for the exact configuration and signing commands.

If a lease expires, an unknown outcome is not automatically requeued. If the owning host becomes unreachable, check that it is actually lost before signing a move: a network partition can also make a live host appear absent. An adopted run is frozen until the operator transfers coordination. Human approval stays pending while the operator is offline. The optional PostgreSQL replica provides an operator inbox and a verified copy of the logs; it does not grant leases or decide gates.

## What has been tested

The [implementation record](implementation-status.md) lists loopback tests, two-host scratch drills and the real repository run separately. At the acceptance checkpoint for PR #227, signed enrollment and a remote-worker drill on the installed services were still pending. Passing a fixture test or merging the code is not evidence that a particular installation is enrolled.
