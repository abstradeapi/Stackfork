# stackfork

Fork a whole multi-machine application **stack** on [Virtax](https://virtax.dev) at one instant.

Virtax forks one machine at a time: a `point` is a snapshot with memory, and a fork is a machine started from it. Real applications are several machines — web, worker, database, cache — wired together on a network. `stackfork` treats them as one unit:

- **Capture the whole stack in order** — front ends pause first, the database last; each member is captured, then all resume (even after a failed step).
- **Start an isolated copy** — every member is forked onto one **new network** with **no outbound internet**, so the copy can't reach production, while services inside the copy still find each other by name.
- **Fresh identity** — Virtax deliberately leaves `/etc/machine-id` alone, so every fork shares it. `stackfork` writes a new one into each copy.
- **Crash recovery** — paused machines are journaled before every step; a killed `fork` leaves a journal, and `stackfork recover` resumes the originals.
- **Manage as one** — list and remove a fork (machines, disks, points and network) with one command.
- **Save / restore** — keep a stack's points as a named save and start fresh copies from it later.

## Why it helps Virtax

Points are the platform's headline primitive, but a live multi-service stack is the real unit teams need to branch: a deployment preview against real data, an upgrade rehearsal, a test copy cut off from the internet. `stackfork` builds that on the four primitives — no core changes, pure SDK/CLI on top of `machine`, `disk`, `network`, `point` — and exercises pause/capture/resume, copy-on-write disk copies, new-network remapping, egress blocking and per-fork machine identity together.

## How it connects to Virtax

Everything goes through the public [`virtax`](https://www.npmjs.com/package/virtax) TypeScript SDK over the Control API:

| Step | Virtax call |
| --- | --- |
| Discover the stack | `machine.list({ labels })` |
| Freeze members in order | `machine.pause` / `machine.resume` |
| Snapshot each | `machine.capture` then `waitForReady(point)` |
| Copy disks | `disk.copy(point.disks[...])` |
| Isolated network | `network.create` |
| Fork each member | `image.point(point, { disk })` → `machine.create` (nets remapped, `egress: false`) |
| Fresh id | `machine.fs.write(copy, "/etc/machine-id", ...)` |
| Recover after a kill | `machine.get` → `machine.resume` |

No cluster plugins, no host services, no patched binaries — it runs with a normal `VIRTAX_API` + `VIRTAX_API_KEY` against any Virtax cluster.

## Install

```sh
bun install        # or: npm install
```

## Use

Set the cluster endpoint and an API key (`vx key create`), then:

```sh
# 1. Stamp your running machines as one stack (optional --tier N sets pause order)
bun src/cli.ts label shop web-1 db-1 cache-1

# 2. Confirm members
bun src/cli.ts ls shop

# 3. Fork the whole stack at one instant onto a new network
bun src/cli.ts fork shop --name demo

# 4. Inspect: forks, outbound access, traffic counters
bun src/cli.ts forks shop
bun src/cli.ts report shop demo

# 5. Save the stack's points and start copies from them later
bun src/cli.ts save shop --name v1
bun src/cli.ts restore v1 --name preview

# 6. Remove a fork (machines, disks, points, network)
bun src/cli.ts rm shop demo

# 7. Resume originals left paused by a killed fork
bun src/cli.ts recover --stack shop
```

Environment: `VIRTAX_API`, `VIRTAX_API_KEY` (or pass `--api` / `--key`); `STACKFORK_STATE` (journal, default `~/.stackfork/state.json`), `STACKFORK_SAVES` (default `~/.stackfork/saves`).

## Test

Tests run against the **fake control plane** that ships with the SDK (`virtax/testing`), so no cluster is needed:

```sh
bun test          # 10 tests, fake control plane
bunx tsc --noEmit # typecheck
```

What the suite proves:

1. `stackMembers` finds every machine carrying the stack label.
2. `pauseOrder` pauses front ends first and the database last; an explicit `stackfork.io/tier` label overrides.
3. `forkStack` pauses in order, then produces one copy per source on a **new network** with `egress: false` (and does **not** inherit source egress rules); each copy has a **distinct, fresh `/etc/machine-id`**; originals are left **running and untouched**; the fork is listed and reports `outbound=blocked`.
4. `removeFork` removes copies, **their disks**, **their points**, and the network.
5. A **failed capture** resumes the originals and leaves no copies or journal entries.
6. A **failed resume** keeps the journal and reports it; `recover` brings the originals back.
7. `save` / `restore` starts a fresh isolated copy from saved points.
8. An unknown stack is refused.

### Tests on a real cluster (fake can't prove these)

| Test | How | Pass when |
| --- | --- | --- |
| Consistency | Write numbered orders nonstop, then fork | Copy has no gaps or half-written rows |
| No lost data | Compare original with the writer's log | Every acknowledged order is there |
| Isolation | Delete all orders in the copy | Original unchanged |
| No outside access | Call an external site from the copy | Call fails |
| Names | Copy's web app looks up `db` | Reaches the copy's database |
| Failure | Kill the tool mid-fork, run `recover` | All originals running |
| Speed | Fork 10 times | Median/worst pause in README |

## Layout

```
src/stack.ts   library: labelMachine, stackMembers, pauseOrder, forkStack, recover,
               listForks, removeFork, saveStack, restoreStack, reportFork
src/state.ts   crash-recovery journal (paused machine ids)
src/cli.ts     command line on top of the library
test/          bun tests against virtax/testing's fake control plane
```

## Notes / limits

- **Atomicity.** There is no single cluster-wide instant across machines; members are paused one after another (front → cache → db), then captured. Committed database data is preserved because a point captures memory *and* disks together; in-flight cross-machine connections in the copy are broken by design (new IPs) and must reconnect.
- **Version 1 scope.** `oci` machines only, one cluster. `efi` machines run no Virtax init and are refused.
- **Pause cost.** Originals stay paused until every capture call answers (not until points are ready — `stackfork` resumes before `waitForReady`, then copies disks). Measure the pause on your machines.
- **Consistency hook.** A paused machine skips Virtax's `before-capture` guest hook, so app-level quiescing (fsfreeze, DB flush) is not done here. `serveGuestService` is the intended add-on if you want app-consistent points.
- **Reconnection demo.** Inside the copy, service DNS names (`known-as`) still resolve; addresses change in place. Run the app and watch it reconnect.

## What is new

Built during the Virtax holiday hackathon (21 Dec – 2 Jan): the stack abstraction (ordered multi-machine capture, isolated re-wiring with egress blocked, per-fork identity, crash-recovery journal, save/restore, single-unit destroy), the CLI, and the test suite. It uses only the public SDK.

## License

MIT — your code is yours.
