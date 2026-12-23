import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Client, Device, Machine, MachineId, OciMachine, OciPoint, Point, PointId, Network } from "virtax";
import { loadState, markPaused, markResumed, statePath } from "./state.ts";

export const LABEL_STACK = "stackfork.io/stack";
export const LABEL_FORK = "stackfork.io/fork";
export const LABEL_KIND = "stackfork.io/kind";
export const LABEL_STACK_REF = "stackfork.io/of-stack";
export const LABEL_TIER = "stackfork.io/tier";
export const LABEL_SAVE = "stackfork.io/save";

export interface ForkedMachine {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly copy: OciMachine;
  readonly point?: Point;
}

export interface Fork {
  readonly id: string;
  readonly stack: string;
  readonly network: Network;
  readonly machines: readonly ForkedMachine[];
  readonly points: readonly Point[];
  readonly pauseMs?: number;
  readonly readyMs?: number;
}

export interface ForkOptions {
  readonly name?: string;
  /** Prefix for copied machine names. Defaults to `<stack>-<id>`. */
  readonly prefix?: string;
  /** Wait for every copy to be running before answering. Defaults to true. */
  readonly wait?: boolean;
  /** Timeout for wait phases, in ms. Defaults to 120000. */
  readonly timeout?: number;
  /** Where the crash-recovery journal lives. Defaults to `~/.stackfork/state.json`. */
  readonly statePath?: string;
}

const DB_WORDS = /\b(db|database|postgres|postgresql|mysql|mariadb|mongo|mongodb|sqlite|clickhouse|timescale)\b/;
const BACK_WORDS = /\b(cache|redis|memcached|queue|broker|worker|kafka|rabbit|rabbitmq|elastic|elasticsearch)\b/;
const FRONT_WORDS = /\b(web|frontend|front|api|gateway|nginx|httpd|caddy|proxy|router|lb|haproxy)\b/;

/**
 * Pause order: lower pauses first, higher last. An explicit `stackfork.io/tier`
 * label wins; otherwise front ends (1), then background services (2), then
 * databases (3) are inferred from the machine's name and command.
 */
export function tierOf(machine: Machine): number {
  const explicit = machine.labels?.[LABEL_TIER];
  if (explicit !== undefined && /^\d+$/.test(explicit)) return Number(explicit);
  const command = machine.kind === "oci" ? machine.command.join(" ") : "";
  const text = `${machine.name ?? ""} ${command}`.toLowerCase();
  if (DB_WORDS.test(text)) return 3;
  if (BACK_WORDS.test(text)) return 2;
  if (FRONT_WORDS.test(text)) return 1;
  return 2;
}

export function pauseOrder(machines: readonly Machine[]): Machine[] {
  return [...machines].sort((a, b) => {
    const byTier = tierOf(a) - tierOf(b);
    if (byTier !== 0) return byTier;
    return (a.name ?? a.id).localeCompare(b.name ?? b.id);
  });
}

async function waitPhase(client: Client, machine: Machine, phase: Machine["phase"], timeout = 120_000): Promise<Machine> {
  const started = Date.now();
  let now = await client.machine.get(machine);
  while (now.phase !== phase) {
    if (Date.now() - started > timeout) {
      throw new Error(`timed out waiting for machine ${now.name ?? now.id} to be ${phase} (is ${now.phase})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    now = await client.machine.get(machine);
  }
  return now;
}

/** Machines that carry `stackfork.io/stack=<stack>` and are not themselves a copy. */
export async function stackMembers(client: Client, stack: string): Promise<Machine[]> {
  const members = await client.machine.list({ labels: { [LABEL_STACK]: stack } });
  return members.filter((machine) => machine.labels?.[LABEL_KIND] !== "copy");
}

export async function labelMachine(client: Client, machine: Machine, stack: string, tier?: number): Promise<Machine> {
  const labels: Record<string, string> = { ...(machine.labels ?? {}), [LABEL_STACK]: stack };
  if (tier !== undefined) labels[LABEL_TIER] = String(tier);
  return client.machine.update(machine, { name: machine.name, labels, tags: machine.tags });
}

function copyName(prefix: string, sourceName: string): string {
  return `${prefix}-${sourceName}`.slice(0, 128);
}

function sourceNameOf(machine: Machine): string {
  return machine.name && machine.name.length > 0 ? machine.name : machine.id;
}

async function pauseAll(client: Client, order: readonly Machine[], stack: string, journal: string, timeout: number): Promise<Machine[]> {
  const paused: Machine[] = [];
  try {
    for (const machine of order) {
      if (machine.phase !== "running") continue;
      markPaused(journal, stack, machine.id);
      await client.machine.pause(machine);
      await waitPhase(client, machine, "paused", timeout);
      paused.push(machine);
    }
  } catch (error) {
    await resumeAll(client, paused, journal);
    throw error;
  }
  return paused;
}

async function resumeAll(client: Client, paused: readonly Machine[], journal: string, attempts = 3): Promise<string[]> {
  const failures: string[] = [];
  for (const machine of [...paused].reverse()) {
    let done = false;
    let last = "";
    for (let attempt = 0; attempt < attempts && !done; attempt += 1) {
      try {
        await client.machine.resume(machine);
        await waitPhase(client, machine, "running", 30_000);
        markResumed(journal, machine.id);
        done = true;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
        if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
    if (!done) {
      failures.push(`${machine.name ?? machine.id}: ${last}`);
    }
  }
  return failures;
}

interface Captured {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly point: Point;
}

async function createCopies(
  client: Client,
  stack: string,
  forkId: string,
  prefix: string,
  members: readonly Captured[],
  options: { wait: boolean; timeout: number; pauseMs?: number; readyMs?: number },
): Promise<Fork> {
  const labels = { [LABEL_FORK]: forkId, [LABEL_STACK_REF]: stack, [LABEL_KIND]: "copy" };
  const network = await client.network.create({ name: `${prefix}-net`.slice(0, 128), labels });

  const copies: ForkedMachine[] = [];
  for (const { sourceId, sourceName, point } of members) {
    const bootSource = point.disks["boot"];
    if (bootSource === undefined) {
      throw new Error(`point ${point.id} of ${sourceName} has no boot disk`);
    }
    const boot = await client.disk.copy(bootSource, { name: `${copyName(prefix, sourceName)}-boot`.slice(0, 128) }, { wait: true });

    const devices: Device[] = [];
    for (const device of point.shape.devices) {
      if (device.kind === "block") {
        if (device.name === "boot") continue;
        const frozen = point.disks[device.name];
        if (frozen === undefined) throw new Error(`point ${point.id} has no disk for block ${device.name}`);
        const disk = await client.disk.copy(frozen, { name: `${copyName(prefix, sourceName)}-${device.name}`.slice(0, 128) }, { wait: true });
        devices.push(client.machine.device.block({ name: device.name, disk, ...(device.mountAt !== undefined ? { mountAt: device.mountAt } : {}) }));
      } else {
        devices.push(
          client.machine.device.net({
            name: device.name,
            network,
            // no outbound internet: members still reach each other on this network
            egress: false,
            ...(device.names !== undefined && device.names.length > 0 ? { names: device.names } : {}),
          }),
        );
      }
    }

    if (point.kind !== "oci") throw new Error(`efi stacks are not supported yet (${sourceName})`);
    const from = await client.image.point(point as OciPoint, { disk: boot });
    if (from.kind !== "oci") throw new Error(`efi stacks are not supported yet (${sourceName})`);

    const copy = await client.machine.create({
      name: copyName(prefix, sourceName),
      from,
      devices,
      labels,
      tags: [`stackfork:source=${sourceId}`.slice(0, 63), `stackfork:source-name=${sourceName}`.slice(0, 63)],
    });

    // Every fork shares its source's /etc/machine-id; give this copy its own.
    await client.machine.fs.write(copy, "/etc/machine-id", `${randomUUID()}\n`);

    copies.push({ sourceId, sourceName, copy, point });
  }

  if (options.wait) {
    for (const { copy } of copies) {
      await waitPhase(client, copy, "running", options.timeout);
    }
  }

  return {
    id: forkId,
    stack,
    network,
    machines: copies,
    points: members.map(({ point }) => point),
    ...(options.pauseMs !== undefined ? { pauseMs: options.pauseMs } : {}),
    ...(options.readyMs !== undefined ? { readyMs: options.readyMs } : {}),
  };
}

/**
 * Fork every machine labelled `stackfork.io/stack=<stack>` at one instant:
 * order (front first, database last) -> pause each (journaled) -> capture each
 * -> resume -> wait points ready -> copy disks -> start copies on a new network
 * with no outbound internet and fresh machine ids.
 */
export async function forkStack(client: Client, stack: string, options: ForkOptions = {}): Promise<Fork> {
  const id = options.name ?? `f${Date.now().toString(36)}`;
  const prefix = options.prefix ?? `${stack}-${id}`;
  const wait = options.wait ?? true;
  const timeout = options.timeout ?? 120_000;
  const journal = statePath(options.statePath);

  const sources = await stackMembers(client, stack);
  if (sources.length === 0) {
    throw new Error(`no machines carry the label ${LABEL_STACK}=${stack}`);
  }

  const order = pauseOrder(sources);
  const pausedAt = Date.now();
  const paused = await pauseAll(client, order, stack, journal, timeout);

  const captured: Captured[] = [];
  try {
    for (const machine of order) {
      const point = await client.machine.capture(machine, {
        name: `${prefix}-${sourceNameOf(machine)}-point`.slice(0, 128),
        labels: { [LABEL_FORK]: id, [LABEL_STACK_REF]: stack, [LABEL_KIND]: "copy" },
      });
      captured.push({ sourceId: machine.id, sourceName: sourceNameOf(machine), point });
    }
  } catch (error) {
    await resumeAll(client, paused, journal);
    for (const { point } of captured) await client.point.remove(point).catch(() => {});
    throw error;
  }

  const resumedAt = Date.now();
  const resumeFailures = await resumeAll(client, paused, journal);
  if (resumeFailures.length > 0) {
    throw new Error(
      `originals did not all resume (journal kept at ${journal}; run \`stackfork recover\`): ${resumeFailures.join("; ")}`,
    );
  }
  const pauseMs = resumedAt - pausedAt;

  const readyStarted = Date.now();
  for (const { point } of captured) {
    await client.waitForReady(point, {});
  }
  const readyMs = Date.now() - readyStarted;

  return createCopies(client, stack, id, prefix, captured, { wait, timeout, pauseMs, readyMs });
}

export async function recover(client: Client, options: { statePath?: string; stack?: string } = {}): Promise<{ resumed: string[]; failures: string[] }> {
  const journal = statePath(options.statePath);
  const state = loadState(journal);
  const resumed: string[] = [];
  const failures: string[] = [];
  for (const [machineId, record] of Object.entries(state.paused)) {
    if (options.stack !== undefined && record.stack !== options.stack) continue;
    try {
      const machine = await client.machine.get(machineId as MachineId);
      if (machine.phase === "paused" || machine.phase === "hibernated") {
        await client.machine.resume(machine);
      }
      markResumed(journal, machineId);
      resumed.push(machineId);
    } catch (error) {
      failures.push(`${machineId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { resumed, failures };
}

export async function listForks(client: Client, stack?: string): Promise<Fork[]> {
  const filters: Record<string, string> = { [LABEL_KIND]: "copy" };
  if (stack !== undefined) filters[LABEL_STACK_REF] = stack;
  const copies = await client.machine.list({ labels: filters });
  const points = await client.point.list({ labels: filters }).catch(() => []);
  const networks = await client.network.list({ labels: filters }).catch(() => []);

  const byFork = new Map<string, { copies: OciMachine[]; points: Point[]; network?: Network }>();
  const entry = (forkId: string) => {
    const found = byFork.get(forkId) ?? { copies: [], points: [] };
    byFork.set(forkId, found);
    return found;
  };
  for (const copy of copies) {
    const forkId = copy.labels?.[LABEL_FORK];
    if (forkId !== undefined) entry(forkId).copies.push(copy as OciMachine);
  }
  for (const point of points) {
    const forkId = point.labels?.[LABEL_FORK];
    if (forkId !== undefined) entry(forkId).points.push(point);
  }
  for (const network of networks) {
    const forkId = network.labels?.[LABEL_FORK];
    if (forkId !== undefined) entry(forkId).network = network;
  }

  const forks: Fork[] = [];
  for (const [id, found] of byFork) {
    if (found.network === undefined) continue;
    forks.push({
      id,
      stack: found.network.labels?.[LABEL_STACK_REF] ?? "",
      network: found.network,
      machines: found.copies.map((copy) => {
        const sourceTag = copy.tags?.find((tag) => tag.startsWith("stackfork:source-name="));
        const sourceIdTag = copy.tags?.find((tag) => tag.startsWith("stackfork:source="));
        return {
          sourceId: sourceIdTag?.slice("stackfork:source=".length) ?? "",
          sourceName: sourceTag?.slice("stackfork:source-name=".length) ?? copy.name ?? copy.id,
          copy,
        };
      }),
      points: found.points,
    });
  }
  return forks;
}

/** Remove a fork: its copies, their disks, its points (and the frozen disks of those points), and its network. */
export async function removeFork(client: Client, fork: Fork): Promise<void> {
  for (const { copy } of fork.machines) {
    await client.machine.stop(copy, { force: true }).catch(() => {});
    await client.machine.remove(copy, { disks: "all" }).catch(async () => {
      await client.machine.remove(copy).catch(() => {});
    });
  }
  for (const point of fork.points) {
    await client.point.remove(point).catch(() => {});
  }
  await client.network.remove(fork.network).catch(() => {});
}

export interface SaveOptions {
  readonly name?: string;
  readonly timeout?: number;
  readonly statePath?: string;
  readonly savesDir?: string;
}

export interface Save {
  readonly id: string;
  readonly stack: string;
  readonly createdAt: string;
  readonly members: readonly { sourceId: string; sourceName: string; pointId: string }[];
}

function savesDirOf(override?: string): string {
  return override ?? process.env.STACKFORK_SAVES ?? join(homedir(), ".stackfork", "saves");
}

/** Capture every member and keep the points as a reusable save, resuming the originals afterwards. */
export async function saveStack(client: Client, stack: string, options: SaveOptions = {}): Promise<Save> {
  const id = options.name ?? `s${Date.now().toString(36)}`;
  const timeout = options.timeout ?? 120_000;
  const journal = statePath(options.statePath);
  const sources = await stackMembers(client, stack);
  if (sources.length === 0) throw new Error(`no machines carry the label ${LABEL_STACK}=${stack}`);

  const order = pauseOrder(sources);
  const paused = await pauseAll(client, order, stack, journal, timeout);
  const captured: (Captured & { pointId: string })[] = [];
  try {
    for (const machine of order) {
      const point = await client.machine.capture(machine, {
        name: `${stack}-${id}-${sourceNameOf(machine)}-save`.slice(0, 128),
        labels: { [LABEL_SAVE]: id, [LABEL_STACK_REF]: stack, [LABEL_KIND]: "save" },
      });
      captured.push({ sourceId: machine.id, sourceName: sourceNameOf(machine), pointId: point.id, point });
    }
  } catch (error) {
    await resumeAll(client, paused, journal);
    for (const { point } of captured) await client.point.remove(point).catch(() => {});
    throw error;
  }
  const failures = await resumeAll(client, paused, journal);
  if (failures.length > 0) {
    throw new Error(`originals did not all resume (journal kept at ${journal}; run \`stackfork recover\`): ${failures.join("; ")}`);
  }
  for (const { point } of captured) await client.waitForReady(point, {});

  const save: Save = {
    id,
    stack,
    createdAt: new Date().toISOString(),
    members: captured.map(({ sourceId, sourceName, pointId }) => ({ sourceId, sourceName, pointId })),
  };
  const dir = savesDirOf(options.savesDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(save, null, 2)}\n`);
  return save;
}

export function readSave(id: string, savesDir?: string): Save {
  const path = join(savesDirOf(savesDir), `${id}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as Save;
}

/** Start a copy of a saved stack from its saved points, on a new network with no outbound internet. */
export async function restoreStack(
  client: Client,
  saveId: string,
  options: { name?: string; waits?: boolean; timeout?: number; savesDir?: string } = {},
): Promise<Fork> {
  const save = readSave(saveId, options.savesDir);
  const forkId = options.name ?? `r${Date.now().toString(36)}`;
  const prefix = `${save.stack}-${forkId}`;
  const members: Captured[] = [];
  for (const member of save.members) {
    const point = await client.point.get(member.pointId as PointId);
    await client.waitForReady(point, {});
    members.push({ sourceId: member.sourceId, sourceName: member.sourceName, point });
  }
  return createCopies(client, save.stack, forkId, prefix, members, { wait: options.waits ?? true, timeout: options.timeout ?? 120_000 });
}

/** What outbound access a copy has, and its network traffic counters when the cluster reports them. */
export interface CopyReport {
  readonly name: string;
  readonly machineId: string;
  readonly outbound: "blocked" | "allowed" | "rules";
  readonly rules: number;
  readonly sent?: number;
  readonly received?: number;
}

export async function reportFork(client: Client, stack: string, forkId: string): Promise<CopyReport[]> {
  const fork = (await listForks(client, stack)).find((each) => each.id === forkId);
  if (fork === undefined) throw new Error(`no such fork: ${forkId}`);
  const reports: CopyReport[] = [];
  for (const { copy } of fork.machines) {
    const fresh = await client.machine.get(copy);
    const net = fresh.devices.find((device) => device.kind === "net");
    const egress = net?.kind === "net" ? net.egress : false;
    const outbound = egress === false ? "blocked" : egress === true ? "allowed" : "rules";
    const rules = Array.isArray(egress) ? egress.length : 0;
    reports.push({
      name: fresh.name ?? fresh.id,
      machineId: fresh.id,
      outbound,
      rules,
      ...(net?.kind === "net" && net.traffic !== undefined ? { sent: net.traffic.sent, received: net.traffic.received } : {}),
    });
  }
  return reports;
}
