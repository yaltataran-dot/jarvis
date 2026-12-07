#!/usr/bin/env node
// JARVIS's memory by hand — see bridge/memoryAdmin.mjs for what each command does
// and why the ones that verify, retire or delete only run in an interactive terminal.
//
//   node scripts/memory.mjs help

import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { knowledgeDir, openKnowledge } from '../bridge/knowledge.mjs';
import { NO_DEFAULT_DB, createMemory, runMemory } from '../bridge/memoryAdmin.mjs';
import { exportChanges, importChanges } from '../bridge/memoryTransfer.mjs';

const transferHelp = '  export-changes --baseline B [--to F]   сохранить изменения после резервной копии\n' +
  '  import-changes F                      перенести изменения после отката';

function runTransfer(command, args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: command === 'export-changes' ? { baseline: { type: 'string' }, to: { type: 'string' } } : {},
    });
  } catch (err) {
    console.error(`Не понял аргументы: ${err.message}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const exporting = command === 'export-changes';
  if (exporting ? !values.baseline || positionals.length : positionals.length !== 1) {
    console.error(transferHelp);
    return 2;
  }
  try {
    const file = join(knowledgeDir(), 'knowledge.db');
    const result = exporting
      ? exportChanges({ file, baseline: values.baseline, to: values.to ?? `${file}.changes-${Date.now()}.jsonl` })
      : importChanges({ file, from: positionals[0] });
    writeFileSync(1, JSON.stringify(result, null, 2) + '\n');
    return 0;
  } catch (err) {
    console.error(`Ошибка переноса памяти: ${err.message}`);
    return 1;
  }
}

const [command, ...args] = process.argv.slice(2);
if (command === 'export-changes' || command === 'import-changes') process.exit(runTransfer(command, args));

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
    out: (s) => console.log(['help', '--help', '-h'].includes(command ?? 'help')
      ? `${s}\nПеренос памяти при откате:\n${transferHelp}`
      : s),
    err: (s) => console.error(s),
  },
});
rl?.close();
kb?.close();
process.exit(code);
