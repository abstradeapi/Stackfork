#!/usr/bin/env bun
import { connect } from "virtax";
import {
  forkStack,
  labelMachine,
  listForks,
  recover,
  removeFork,
  reportFork,
  restoreStack,
  saveStack,
  stackMembers,
} from "./stack.ts";

function usage(): never {
  console.error(`stackfork — fork a whole Virtax application stack at one instant

usage:
  stackfork label <stack> <machine...> [--tier N]   stamp machines as one stack
  stackfork ls <stack>                              list a stack's member machines
  stackfork fork <stack> [--name ID] [--no-wait]    fork the whole stack onto a new network
  stackfork forks <stack>                           list forks of a stack
  stackfork rm <stack> <fork-id>                    remove a fork, its disks and its points
  stackfork recover [--stack S]                     resume originals left paused by a killed fork
  stackfork save <stack> [--name ID]                capture the stack as a reusable save
  stackfork restore <save-id> [--name ID]           start a copy from a save
  stackfork report <stack> <fork-id>                show copies' outbound access and traffic

env:
  VIRTAX_API, VIRTAX_API_KEY                       read by the virtax SDK (or pass --api/--key)
  STACKFORK_STATE                                  crash-recovery journal path
  STACKFORK_SAVES                                  saved-stack directory
`);
  process.exit(2);
}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

async function main(): Promise<void> {
  const [command, first, ...rest] = process.argv.slice(2);
  if (command === undefined || first === undefined) usage();

  const client = await connect({ endpoint: arg("--api"), apiKey: arg("--key") });
  try {
    switch (command) {
      case "label": {
        const names = rest.filter((word) => !word.startsWith("--"));
        if (names.length === 0) usage();
        const tierText = arg("--tier");
        const tier = tierText !== undefined ? Number(tierText) : undefined;
        const machines = await client.machine.list();
        for (const name of names) {
          const machine = machines.find((m) => m.name === name || m.id === name);
          if (machine === undefined) throw new Error(`no such machine: ${name}`);
          await labelMachine(client, machine, first, tier);
          console.log(`labelled ${machine.name ?? machine.id} as ${first}`);
        }
        break;
      }
      case "ls": {
        for (const machine of await stackMembers(client, first)) {
          console.log(`${machine.id}  ${machine.name ?? ""}  ${machine.phase}`);
        }
        break;
      }
      case "fork": {
        const fork = await forkStack(client, first, { name: arg("--name"), wait: !process.argv.includes("--no-wait") });
        console.log(`fork ${fork.id} on network ${fork.network.name ?? fork.network.id}  (pause ${fork.pauseMs ?? "?"}ms, points ready ${fork.readyMs ?? "?"}ms)`);
        for (const { sourceName, copy } of fork.machines) {
          console.log(`  ${sourceName} -> ${copy.name ?? copy.id} (${copy.id})`);
        }
        break;
      }
      case "forks": {
        for (const fork of await listForks(client, first)) {
          console.log(`${fork.id}  ${fork.machines.length} machines  ${fork.points.length} points  ${fork.network.name ?? ""}`);
        }
        break;
      }
      case "rm": {
        const id = rest.filter((word) => !word.startsWith("--"))[0];
        if (id === undefined) usage();
        const fork = (await listForks(client, first)).find((f) => f.id === id);
        if (fork === undefined) throw new Error(`no such fork: ${id}`);
        await removeFork(client, fork);
        console.log(`removed fork ${id}`);
        break;
      }
      case "recover": {
        const stack = arg("--stack");
        const result = await recover(client, stack !== undefined ? { stack } : {});
        console.log(`resumed ${result.resumed.length} machine(s)`);
        for (const failure of result.failures) console.log(`  failed: ${failure}`);
        if (result.failures.length > 0) process.exitCode = 1;
        break;
      }
      case "save": {
        const save = await saveStack(client, first, { name: arg("--name") });
        console.log(`save ${save.id} of stack ${save.stack} (${save.members.length} points)`);
        break;
      }
      case "restore": {
        const fork = await restoreStack(client, first, { name: arg("--name") });
        console.log(`restored ${fork.id} on network ${fork.network.name ?? fork.network.id}`);
        for (const { sourceName, copy } of fork.machines) {
          console.log(`  ${sourceName} -> ${copy.name ?? copy.id} (${copy.id})`);
        }
        break;
      }
      case "report": {
        const id = rest[0];
        if (id === undefined) usage();
        for (const entry of await reportFork(client, first, id)) {
          const traffic = entry.sent !== undefined ? `  sent=${entry.sent} received=${entry.received}` : "";
          console.log(`${entry.name}  outbound=${entry.outbound}${entry.rules > 0 ? ` (${entry.rules} rules)` : ""}${traffic}`);
        }
        break;
      }
      default:
        usage();
    }
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
