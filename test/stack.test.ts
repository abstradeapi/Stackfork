import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, GiB, type Client, type OciMachine } from "virtax";
import { control, Failed, type Control } from "virtax/testing";
import {
  forkStack,
  labelMachine,
  LABEL_FORK,
  LABEL_KIND,
  listForks,
  pauseOrder,
  recover,
  removeFork,
  reportFork,
  restoreStack,
  saveStack,
  stackMembers,
  tierOf,
} from "../src/stack.ts";

let cluster: Control | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  await cluster?.close();
  client = undefined;
  cluster = undefined;
});

async function makeStack(c: Client, stack: string): Promise<{ networkId: string; machines: OciMachine[] }> {
  const network = await c.network.create({ name: `${stack}-net` });
  const image = await c.image.oci("docker.io/library/busybox:1.37", { name: `${stack}-boot` });
  const machines: OciMachine[] = [];
  for (const [name, cmd] of [["web", "httpd"], ["db", "postgres"], ["cache", "redis"]] as const) {
    const disk = await c.disk.copy(image.disk, { name: `${stack}-${name}-boot` }, { wait: true });
    const machine = await c.machine.create({
      name,
      cpus: 1,
      memory: GiB(1),
      from: await c.image.oci(disk),
      command: [cmd],
      devices: [c.machine.device.net({ name: "eth0", network, names: [name] })],
    });
    await labelMachine(c, machine, stack);
    machines.push((await c.machine.get(machine)) as OciMachine);
  }
  return { networkId: network.id, machines };
}

async function setup(handlers?: NonNullable<Parameters<typeof control>[0]>["handlers"]): Promise<{ c: Client; state: string; saves: string }> {
  cluster = await control(handlers !== undefined ? { handlers } : {});
  client = await connect({ endpoint: "api.virtax.example" });
  const state = join(mkdtempSync(join(tmpdir(), "stackfork-state-")), "state.json");
  const saves = mkdtempSync(join(tmpdir(), "stackfork-saves-"));
  await makeStack(client, "shop");
  return { c: client, state, saves };
}

function netOf(machine: { devices: readonly { kind: string }[] }) {
  return machine.devices.find((d) => d.kind === "net") as { kind: "net"; network: string; egress: unknown } | undefined;
}

test("stackMembers finds every labelled machine", async () => {
  const { c } = await setup();
  const members = await stackMembers(c, "shop");
  expect(members.map((m) => m.name).sort()).toEqual(["cache", "db", "web"]);
});

test("pauseOrder pauses front ends first and databases last", async () => {
  const { c } = await setup();
  const members = await stackMembers(c, "shop");
  expect(pauseOrder(members).map((m) => m.name)).toEqual(["web", "cache", "db"]);
  expect(tierOf(members.find((m) => m.name === "db")!)).toBe(3);
  expect(tierOf(members.find((m) => m.name === "web")!)).toBe(1);
  expect(tierOf(members.find((m) => m.name === "cache")!)).toBe(2);
});

test("labelMachine honours an explicit tier label", async () => {
  const { c } = await setup();
  const db = (await stackMembers(c, "shop")).find((m) => m.name === "db")!;
  await labelMachine(c, db, "shop", 0);
  const updated = await c.machine.get(db);
  expect(tierOf(updated)).toBe(0);
  expect(pauseOrder(await stackMembers(c, "shop")).map((m) => m.name)[0]).toBe("db");
});

test("forkStack pauses in order, copies onto a new egress-blocked network, and gives each copy a fresh machine-id", async () => {
  const { c, state } = await setup();
  const fixture = await makeStack(c, "shop2");
  for (const m of fixture.machines) await c.machine.fs.write(m, "/etc/machine-id", "shared-source-id\n");

  const fork = await forkStack(c, "shop2", { name: "t1", statePath: state });

  // Pause calls went front -> cache -> db.
  const pauseCalls = cluster!.server.calls.filter((call) => call.method === "Machine.Pause");
  const pausedIds = pauseCalls.map((call) => (call.request as { machine: string }).machine);
  const byId = new Map<string, string | undefined>((await stackMembers(c, "shop2")).map((m) => [m.id, m.name]));
  expect(pausedIds.map((id) => byId.get(id))).toEqual(["web", "cache", "db"]);

  expect(fork.machines.length).toBe(3);
  expect(fork.points.length).toBe(3);
  expect(fork.pauseMs).toBeGreaterThanOrEqual(0);
  expect(fork.readyMs).toBeGreaterThanOrEqual(0);

  // Copies run on a new network with outbound access blocked.
  expect(fork.network.id).not.toBe(fixture.networkId);
  for (const { copy } of fork.machines) {
    expect(netOf(copy)?.network).toBe(String(fork.network.id));
    expect(netOf(copy)?.egress).toBe(false);
  }

  // Each copy has its own machine-id, distinct from the source's shared one.
  const ids = new Set<string>();
  for (const { copy } of fork.machines) {
    const value = await c.machine.fs.readText(copy, "/etc/machine-id");
    expect(value.trim()).not.toBe("shared-source-id");
    expect(value.trim()).toMatch(/^[0-9a-f-]{36}$/);
    ids.add(value.trim());
  }
  expect(ids.size).toBe(3);

  // Originals still run untouched on the original network.
  const originals = await stackMembers(c, "shop2");
  expect(originals.length).toBe(3);
  expect(originals.every((m) => m.phase === "running")).toBe(true);
  for (const m of originals) expect(netOf(m)?.network).toBe(String(fixture.networkId));

  // The fork is discoverable and reports no outbound access.
  expect((await listForks(c, "shop2")).map((f) => f.id)).toContain("t1");
  const report = await reportFork(c, "shop2", "t1");
  expect(report.length).toBe(3);
  expect(report.every((r) => r.outbound === "blocked")).toBe(true);
});

test("copies do not inherit the source network's egress rules", async () => {
  const { c, state } = await setup();
  for (const m of await stackMembers(c, "shop")) {
    await c.machine.setEgress(m, "eth0", [{ action: "allow", to: "0.0.0.0/0" }]);
  }
  const fork = await forkStack(c, "shop", { name: "t3", statePath: state });
  for (const { copy } of fork.machines) expect(netOf(copy)?.egress).toBe(false);
  expect(fork.network.labels?.[LABEL_FORK]).toBe("t3");
});

test("removeFork removes copies, their disks, their points and the network", async () => {
  const { c, state } = await setup();
  const fork = await forkStack(c, "shop", { name: "t2", statePath: state });
  const disksBefore = (await c.disk.list()).length;
  const pointIds = fork.points.map((p) => p.id);

  await removeFork(c, fork);

  expect((await c.disk.list()).length).toBeLessThan(disksBefore);
  const remainingPoints = (await c.point.list()).map((p) => p.id);
  for (const pointId of pointIds) expect(remainingPoints).not.toContain(pointId);
  expect((await c.network.list()).map((n) => n.id)).not.toContain(fork.network.id);
  expect((await c.machine.list({ labels: { [LABEL_KIND]: "copy" } })).length).toBe(0);
});

test("a failed capture resumes the originals and leaves no partial copies", async () => {
  const { c, state } = await setup({
    "Machine.Capture": () => {
      throw new Failed("conflict", "capture failed in test");
    },
  });
  let message = "";
  try {
    await forkStack(c, "shop", { name: "bad", statePath: state });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("capture failed in test");
  const originals = await stackMembers(c, "shop");
  expect(originals.every((m) => m.phase === "running")).toBe(true);
  expect((await c.machine.list({ labels: { [LABEL_KIND]: "copy" } })).length).toBe(0);
  const journal = JSON.parse(readFileSync(state, "utf8")) as { paused: Record<string, unknown> };
  expect(Object.keys(journal.paused).length).toBe(0);
});

test("a failed resume reports the journal and recover brings the originals back", async () => {
  const { c, state } = await setup({
    "Machine.Resume": () => {
      throw new Failed("conflict", "resume failed in test");
    },
  });
  let message = "";
  try {
    await forkStack(c, "shop", { name: "bad2", statePath: state });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("did not all resume");
  const journal = JSON.parse(readFileSync(state, "utf8")) as { paused: Record<string, unknown> };
  expect(Object.keys(journal.paused).length).toBe(3);

  // Simulate a fresh process after a kill: the machines are paused, the journal says so.
  await client?.close();
  await cluster?.close();
  cluster = await control();
  client = await connect({ endpoint: "api.virtax.example" });
  await makeStack(client, "shop");
  const members = await stackMembers(client, "shop");
  for (const m of members) await client.machine.pause(m);
  writeFileSync(
    state,
    JSON.stringify({ paused: Object.fromEntries(members.map((m) => [m.id, { stack: "shop", since: new Date().toISOString() }])) }),
  );

  const result = await recover(client, { statePath: state });
  expect(result.failures).toEqual([]);
  expect(result.resumed.length).toBe(3);
  expect((await stackMembers(client, "shop")).every((m) => m.phase === "running")).toBe(true);
});

test("save and restore starts a fresh isolated copy from saved points", async () => {
  const { c, state, saves } = await setup();
  const save = await saveStack(c, "shop", { name: "s1", statePath: state, savesDir: saves });
  expect(save.members.length).toBe(3);
  expect((await stackMembers(c, "shop")).every((m) => m.phase === "running")).toBe(true);

  const restored = await restoreStack(c, "s1", { name: "r1", savesDir: saves });
  expect(restored.machines.length).toBe(3);
  for (const { copy } of restored.machines) {
    expect(netOf(copy)?.network).toBe(String(restored.network.id));
    expect(netOf(copy)?.egress).toBe(false);
  }
  expect((await listForks(c, "shop")).map((f) => f.id)).toContain("r1");
});

test("forkStack refuses an unknown stack", async () => {
  const { c } = await setup();
  let message = "";
  try {
    await forkStack(c, "nope", { statePath: join(tmpdir(), "unused.json") });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("no machines carry the label");
});
