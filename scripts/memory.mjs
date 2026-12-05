#!/usr/bin/env node
// JARVIS's memory by hand — see bridge/memoryAdmin.mjs for what each command does
// and why the ones that verify, retire or delete only run in an interactive terminal.
//
//   node scripts/memory.mjs help

import { createInterface } from 'node:readline/promises';
import { openKnowledge } from '../bridge/knowledge.mjs';
import { NO_DEFAULT_DB, createMemory, runMemory } from '../bridge/memoryAdmin.mjs';

// A person is at a terminal only if both ends are one. A pipe on either side is not a person.
const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : null;

// migrate, restore and migrate-check change or copy a file themselves; the CLI holds no
// connection of its own to it. (Opening never migrates — see bridge/knowledge.mjs.)
const own = !NO_DEFAULT_DB.has(process.argv[2] ?? 'help');
let kb = null;
try {
  if (own) kb = openKnowledge();
} catch (err) {
  console.error(`База знаний не открылась: ${err.message}`);
  process.exit(1);
}

const code = await runMemory(process.argv.slice(2), {
  // A schema-1 base opens in compatibility mode and has no memory yet: mem is null, kb still answers status.
  mem: kb && !kb.needsMigration ? createMemory(kb) : null,
  kb,
  io: {
    tty,
    ask: (q) => (rl ? rl.question(q) : Promise.resolve('')),
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  },
});
rl?.close();
kb?.close();
process.exit(code);
