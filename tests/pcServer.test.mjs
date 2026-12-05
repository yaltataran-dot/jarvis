import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pcServer } from '../bridge/pc.mjs'

/**
 * The computer tools the model is offered, by the platform the bridge runs on.
 * On the server (Linux) «открой проект Юг-Трансфер» reached for pc_open_app
 * with Explorer and was refused: off Windows no application can open, so the
 * tool is not offered and the server is not called the user's computer.
 */
const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const tools = (platform) => Object.keys(pcServer({ roots: [ROOT], platform }).instance._registeredTools)

test('on Windows: pc_open_app among the five tools, as before', () => {
  assert.deepEqual(tools('win32'), ['pc_open_app', 'pc_list_dir', 'pc_find_files', 'pc_read_file', 'pc_run_check'])
})

test('off Windows: no pc_open_app — nothing that could open Explorer — the rest unchanged', () => {
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(tools(platform), ['pc_list_dir', 'pc_find_files', 'pc_read_file', 'pc_run_check'], platform)
  }
})
