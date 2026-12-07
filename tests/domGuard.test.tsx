import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDomGuard, isDomConflict } from '../src/lib/domGuard.ts'
import { ErrorBoundary, AUTO_RETRY_LIMIT, AUTO_RETRY_MS } from '../src/ui/ErrorBoundary.tsx'
import { resetFaults } from '../src/lib/faultLog.ts'

/** A DOM node small enough to test with, failing the way the real DOM does. */
class FakeNode {
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  constructor(public name: string) {}
  removeChild(child: FakeNode): FakeNode {
    const i = this.childNodes.indexOf(child)
    if (i < 0) throw Object.assign(new Error("Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node."), { name: 'NotFoundError' })
    this.childNodes.splice(i, 1)
    child.parentNode = null
    return child
  }
  insertBefore(node: FakeNode, ref: FakeNode | null): FakeNode {
    if (ref && ref.parentNode !== this) throw Object.assign(new Error("Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node."), { name: 'NotFoundError' })
    node.parentNode?.removeChild(node)
    const i = ref ? this.childNodes.indexOf(ref) : this.childNodes.length
    this.childNodes.splice(i, 0, node)
    node.parentNode = this
    return node
  }
  append(...nodes: FakeNode[]) { for (const n of nodes) this.insertBefore(n, null) }
}

/** What Chrome's translator does to a text node: wraps it in <font> in place. */
function translate(text: FakeNode): FakeNode {
  const parent = text.parentNode!
  const font = new FakeNode('font')
  parent.insertBefore(font, text)
  font.append(text)
  return font
}

const names = (n: FakeNode) => n.childNodes.map((c) => c.name)
let restore = () => {}
beforeEach(() => { restore(); restore = () => {}; resetFaults() })

test('without the guard a translated text node makes removeChild throw NotFoundError (the reported fault)', () => {
  const p = new FakeNode('p'); const t = new FakeNode('text'); p.append(t); translate(t)
  assert.throws(() => p.removeChild(t), (e: Error) => isDomConflict(e))
})

test('removeChild of a translated node removes it from its real parent instead of throwing', () => {
  const logged: string[] = []
  restore = installDomGuard(FakeNode.prototype as never, (r) => logged.push(r.op))
  const p = new FakeNode('p'); const t = new FakeNode('text'); p.append(t); const font = translate(t)
  assert.equal(p.removeChild(t), t)
  assert.equal(t.parentNode, null)
  assert.deepEqual(font.childNodes, [])
  assert.deepEqual(logged, ['removeChild'])
})

test('removeChild of a node already gone is a no-op, not a crash', () => {
  restore = installDomGuard(FakeNode.prototype as never, () => {})
  const p = new FakeNode('p'); const t = new FakeNode('text')
  assert.equal(p.removeChild(t), t)
})

test('insertBefore a translated node goes before its wrapper, keeping React order', () => {
  restore = installDomGuard(FakeNode.prototype as never, () => {})
  const p = new FakeNode('p'); const a = new FakeNode('a'); const t = new FakeNode('text'); p.append(a, t); translate(t)
  const n = new FakeNode('new')
  p.insertBefore(n, t)
  assert.deepEqual(names(p), ['a', 'new', 'font'])
})

test('insertBefore a reference that left this parent entirely appends', () => {
  restore = installDomGuard(FakeNode.prototype as never, () => {})
  const p = new FakeNode('p'); const other = new FakeNode('other'); const t = new FakeNode('text'); other.append(t)
  p.insertBefore(new FakeNode('new'), t)
  assert.deepEqual(names(p), ['new'])
})

test('normal operations are untouched and unlogged', () => {
  const logged: string[] = []
  restore = installDomGuard(FakeNode.prototype as never, (r) => logged.push(r.op))
  const p = new FakeNode('p'); const a = new FakeNode('a'); const b = new FakeNode('b'); p.append(b)
  p.insertBefore(a, b); p.removeChild(b)
  assert.deepEqual(names(p), ['a'])
  assert.deepEqual(logged, [])
})

test('installing twice does not wrap twice; uninstall restores the originals', () => {
  const orig = FakeNode.prototype.removeChild
  const undo = installDomGuard(FakeNode.prototype as never, () => {})
  const wrapped = FakeNode.prototype.removeChild
  installDomGuard(FakeNode.prototype as never, () => {})
  assert.equal(FakeNode.prototype.removeChild, wrapped)
  undo()
  assert.equal(FakeNode.prototype.removeChild, orig)
})

test('isDomConflict: DOM conflicts yes, ordinary interface faults no', () => {
  assert.ok(isDomConflict(Object.assign(new Error('x'), { name: 'NotFoundError' })))
  assert.ok(isDomConflict(new Error("Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.")))
  assert.ok(!isDomConflict(new TypeError('Cannot read properties of undefined')))
  assert.ok(!isDomConflict('string'))
})

/** Drive the boundary the way React does, without a DOM. */
function boundary(scope: 'ui' | 'scene') {
  const b = new ErrorBoundary({ scope, children: null })
  b.setState = ((u: unknown) => {
    const next = typeof u === 'function' ? (u as (s: typeof b.state) => object)(b.state) : u
    b.state = { ...b.state, ...(next as object) }
  }) as typeof b.setState
  return b
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const conflict = () => Object.assign(new Error('The node to be removed is not a child of this node.'), { name: 'NotFoundError' })

test('a DOM conflict remounts the interface by itself (the voice loop comes back with the mount)', async () => {
  const b = boundary('ui')
  b.componentDidCatch(conflict(), { componentStack: '' })
  assert.ok(b.state.fault, 'the recovery screen first')
  await wait(AUTO_RETRY_MS + 50)
  assert.equal(b.state.fault, null)
  assert.equal(b.state.attempt, 1)
})

test('a conflict that keeps coming back stops on the recovery screen, no remount loop', async () => {
  const b = boundary('ui')
  for (let i = 0; i < AUTO_RETRY_LIMIT; i++) {
    b.componentDidCatch(conflict(), { componentStack: '' })
    await wait(AUTO_RETRY_MS + 50)
  }
  assert.equal(b.state.attempt, AUTO_RETRY_LIMIT)
  b.componentDidCatch(conflict(), { componentStack: '' })
  await wait(AUTO_RETRY_MS + 50)
  assert.ok(b.state.fault, 'stays on the recovery screen with its Retry button')
  assert.equal(b.state.attempt, AUTO_RETRY_LIMIT)
})

test('an ordinary fault is not retried automatically; the scene boundary is not either', async () => {
  const ui = boundary('ui'); ui.componentDidCatch(new TypeError('boom'), { componentStack: '' })
  const scene = boundary('scene'); scene.componentDidCatch(conflict(), { componentStack: '' })
  await wait(AUTO_RETRY_MS + 50)
  assert.ok(ui.state.fault); assert.ok(scene.state.fault)
})

test('a manual Retry during the wait cancels the automatic one: one remount, not two', async () => {
  const b = boundary('ui')
  b.componentDidCatch(conflict(), { componentStack: '' })
  b.retry()
  await wait(AUTO_RETRY_MS + 50)
  assert.equal(b.state.attempt, 1)
})

test('unmounting cancels a pending automatic retry', async () => {
  const b = boundary('ui')
  b.componentDidCatch(conflict(), { componentStack: '' })
  b.componentWillUnmount()
  await wait(AUTO_RETRY_MS + 50)
  assert.equal(b.state.attempt, 0)
})
