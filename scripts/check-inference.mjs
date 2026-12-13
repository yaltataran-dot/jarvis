// Exercise the native paths pulled in by the browser TTS dependency.
// The one-element ONNX Identity graph below is synthetic and needs no downloads.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { KokoroTTS } from 'kokoro-js'

const fromKokoro = createRequire(import.meta.resolve('kokoro-js'))
const fromTransformers = createRequire(fromKokoro.resolve('@huggingface/transformers'))
const sharp = fromTransformers('sharp')
const { RawImage } = fromKokoro('@huggingface/transformers')
const ort = fromTransformers('onnxruntime-node')
assert.equal(typeof KokoroTTS.from_pretrained, 'function')
const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'white' } }).png().toBuffer()
const image = await RawImage.fromBlob(new Blob([png], { type: 'image/png' }))
assert.deepEqual([image.width, image.height], [3, 2])

// All fields and lengths in this fixture fit in a one-byte protobuf varint.
const field = (number, bytes) => [8 * number + 2, bytes.length, ...bytes]
const str = (number, value) => field(number, Buffer.from(value))
const node = [...str(1, 'x'), ...str(2, 'y'), ...str(4, 'Identity')]
const tensor = [8, 1, ...field(2, field(1, [8, 1]))]
const value = name => [...str(1, name), ...field(2, field(1, tensor))]
const graph = [...field(1, node), ...str(2, 'test'), ...field(11, value('x')), ...field(12, value('y'))]
const model = Uint8Array.from([8, 8, ...field(7, graph), ...field(8, [16, 13])])
const session = await ort.InferenceSession.create(model, { executionProviders: ['cpu'], intraOpNumThreads: 1 })
try {
  const { y } = await session.run({ x: new ort.Tensor('float32', Float32Array.of(42), [1]) })
  assert.equal(y.data[0], 42)
} finally {
  await session.release()
}
console.log('Kokoro import, Transformers image decoding and ONNX CPU inference passed')
