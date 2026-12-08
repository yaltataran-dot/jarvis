import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { piperSpeak, piperVoices, defaultPiperVoice, stopPiper } from '../bridge/piper.mjs'

// A real synthesis, so it only runs where a voice is installed
// (scripts/windows/install-voice.ps1). Elsewhere it is skipped, not failed.
const voices = piperVoices('ru')

test('piper speaks Russian through the bridge module', { skip: !voices.length && 'no piper voice installed' }, async () => {
  assert.ok(defaultPiperVoice('ru'))
  const t0 = Date.now()
  const first = await piperSpeak('Готово, сэр.', 'ru')
  const loaded = Date.now() - t0
  // The best of three different sentences (none of them cached). `npm test`
  // runs the test files side by side on every core, and one warm sentence
  // measured once took 2324 ms there against 160–200 ms alone: the scheduler,
  // not Piper. A real slowdown makes all three slow, so the budget stays.
  const warm = []
  const wavs = [first]
  for (const line of ['Плюс двенадцать, облачно.', 'Встреча через десять минут.', 'Музыка поставлена на паузу.']) {
    const t = Date.now()
    wavs.push(await piperSpeak(line, 'ru'))
    warm.push(Date.now() - t)
  }
  for (const wav of wavs) {
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.ok(wav.length > 20_000, `wav too short: ${wav.length}`)
  }
  const best = Math.min(...warm)
  console.log(`  first ${loaded} ms (includes model load), warm ${warm.join('/')} ms`)
  // A warm sentence must be quicker than the one before it takes to play.
  assert.ok(best < 2000, `warm synthesis too slow: ${warm.join('/')} ms`)
})

test('Ruslan is the default, and only Russian voices are offered in Russian', { skip: !voices.length && 'no piper voice installed' }, () => {
  if (voices.includes('ru_RU-ruslan-medium') && !process.env.JARVIS_PIPER_VOICE) {
    assert.equal(defaultPiperVoice('ru'), 'ru_RU-ruslan-medium')
    assert.equal(voices[0], 'ru_RU-ruslan-medium')
  }
  for (const v of voices) assert.ok(v.startsWith('ru_'), `${v} offered for Russian`)
})

async function piperFixture(t, name) {
  const dir = mkdtempSync(resolve('.jarvis-piper-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'piper'))
  mkdirSync(join(dir, 'voices'))
  writeFileSync(join(dir, 'piper', process.platform === 'win32' ? 'piper.exe' : 'piper'), '')
  for (const id of ['ru_RU-ruslan-medium', 'ru_RU-dmitri-medium', 'en_GB-alan-medium', 'ru_RU-denis-medium']) {
    writeFileSync(join(dir, 'voices', `${id}.onnx`), '')
    if (id !== 'ru_RU-denis-medium') writeFileSync(join(dir, 'voices', `${id}.onnx.json`), '{}')
  }

  const previous = {
    JARVIS_PIPER_DIR: process.env.JARVIS_PIPER_DIR,
    JARVIS_PIPER_VOICE: process.env.JARVIS_PIPER_VOICE,
    JARVIS_PIPER_LENGTH_SCALE: process.env.JARVIS_PIPER_LENGTH_SCALE,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.JARVIS_PIPER_DIR = dir
  process.env.JARVIS_PIPER_VOICE = ''
  process.env.JARVIS_PIPER_LENGTH_SCALE = '0.94'
  const fixture = await import(`../bridge/piper.mjs?${name}`)
  t.after(fixture.stopPiper)
  return fixture
}

test('voice discovery ranks Ruslan first, filters by language, and requires a config', async (t) => {
  const fixture = await piperFixture(t, 'voice-discovery')
  assert.deepEqual(fixture.piperVoices('ru'), ['ru_RU-ruslan-medium', 'ru_RU-dmitri-medium'])
  assert.deepEqual(fixture.piperVoices('en'), ['en_GB-alan-medium'])
  assert.equal(fixture.defaultPiperVoice('ru'), 'ru_RU-ruslan-medium')
})

test('Piper falls back to the default voice and caches each style separately', async (t) => {
  // A protocol fixture returns its arguments so the test can inspect voice and style.
  const spawn = t.mock.method(childProcess, 'spawn', (_exe, args) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {}
    child.stdin.on('data', (line) => {
      const { text, output_file } = JSON.parse(line)
      writeFileSync(output_file, JSON.stringify({
        text,
        model: args[args.indexOf('--model') + 1],
        lengthScale: args[args.indexOf('--length_scale') + 1],
      }))
      child.stdout.write(`${output_file}\n`)
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  const fixture = await piperFixture(t, 'worker-protocol')
  const text = 'Здравствуйте!'
  const normal = await fixture.piperSpeak(text, 'ru', 'no-such-voice')
  assert.equal(JSON.parse(normal).text, text)
  assert.equal(JSON.parse(normal).lengthScale, '0.94')
  assert.match(JSON.parse(normal).model, /ru_RU-ruslan-medium\.onnx$/)
  assert.equal(await fixture.piperSpeak(text, 'ru'), normal)
  const announce = await fixture.piperSpeak(text, 'ru', null, 'announce')
  assert.equal(JSON.parse(announce).lengthScale, '0.9')
  assert.notDeepEqual(announce, normal)
  assert.equal(await fixture.piperSpeak(text, 'ru', null, 'announce'), announce)
  assert.equal(await fixture.piperSpeak(text, 'ru', null, 'shout'), normal)
  assert.equal(spawn.mock.callCount(), 2)
})

test('a repeated short line comes from the cache', { skip: !voices.length && 'no piper voice installed' }, async () => {
  const first = await piperSpeak('Да, сэр?', 'ru')
  const t0 = Date.now()
  const again = await piperSpeak('Да, сэр?', 'ru')
  assert.ok(Date.now() - t0 < 20, 'cache miss')
  assert.equal(again, first)
})

test('the announce style is its own rendering, and cached apart from answers', { skip: !voices.length && 'no piper voice installed' }, async () => {
  const line = 'Здравствуйте!'
  const normal = await piperSpeak(line, 'ru', null, 'normal')
  const announce = await piperSpeak(line, 'ru', null, 'announce')
  assert.equal(announce.subarray(0, 4).toString('ascii'), 'RIFF')
  // Different settings, different audio — not the normal line served from the cache.
  assert.notEqual(announce, normal)
  assert.ok(!announce.equals(normal), 'announce returned the normal rendering')
  // And the announcer's own repeat is cached.
  const t0 = Date.now()
  assert.equal(await piperSpeak(line, 'ru', null, 'announce'), announce)
  assert.ok(Date.now() - t0 < 20, 'announce line not cached')
  // An unknown style is an ordinary answer.
  assert.equal(await piperSpeak(line, 'ru', null, 'shout'), normal)
})

test('an unknown voice falls back to the default', { skip: !voices.length && 'no piper voice installed' }, async () => {
  const wav = await piperSpeak('Проверка.', 'ru', 'no-such-voice')
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
})

test('every installed voice can speak', { skip: voices.length < 2 && 'fewer than two voices' }, async () => {
  for (const v of voices) {
    const wav = await piperSpeak('Слушаю.', 'ru', v)
    assert.ok(wav.length > 10_000, `${v} produced ${wav.length} bytes`)
  }
})

// The worker is a child process holding stdin open; unload it so the run ends.
test.after(stopPiper)
