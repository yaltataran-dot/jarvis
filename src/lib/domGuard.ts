/**
 * React and a page translator (Chrome's, Yandex Browser's, an extension) both
 * own the same text nodes.
 *
 * The translator moves each text node into a `<font>` wrapper it inserts. React
 * keeps the old parent in its fibers, so the next update of that text calls
 * `parent.removeChild(text)` or `parent.insertBefore(node, text)` on a parent
 * that no longer holds it, and the DOM throws NotFoundError. React treats this
 * as a render error: the whole interface unmounts, and the voice loop stops
 * with it.
 *
 * index.html asks translators to leave the page alone (`translate="no"`). This
 * is the second lock, for those that ignore the request. When the node has
 * moved, the change React asked for is applied where the node actually is,
 * instead of throwing. Nothing changes when the node is where React thinks it
 * is: the original method runs as before.
 */

export interface DomRepair {
  op: 'removeChild' | 'insertBefore'
  at: string
}

const MAX_KEPT = 20
const repairs: DomRepair[] = []

/** The repairs made on this page load, for `window.__jarvisDomRepairs`. */
export const domRepairs = (): readonly DomRepair[] => repairs

type NodeProto = {
  removeChild<T extends Node>(this: Node, child: T): T
  insertBefore<T extends Node>(this: Node, node: T, child: Node | null): T
}

const INSTALLED = Symbol.for('jarvis.domGuard')

/** The ancestor of `node` (or `node` itself) whose parent is `parent`, or null. */
function childOf(parent: Node, node: Node): Node | null {
  let n: Node | null = node
  while (n && n.parentNode !== parent) n = n.parentNode
  return n
}

export function installDomGuard(proto: NodeProto = Node.prototype as unknown as NodeProto, log: (r: DomRepair) => void = defaultLog): () => void {
  const marked = proto as unknown as Record<symbol, boolean>
  if (marked[INSTALLED]) return () => {}
  const removeChild = proto.removeChild
  const insertBefore = proto.insertBefore

  const note = (op: DomRepair['op']) => {
    const r = { op, at: new Date().toISOString() }
    if (repairs.length < MAX_KEPT) repairs.push(r)
    log(r)
  }

  proto.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child && child.parentNode !== this) {
      note('removeChild')
      // Moved into a translator's wrapper: removed from where it is now. Already
      // gone: nothing left to do, which is what React wanted.
      if (child.parentNode) removeChild.call(child.parentNode, child)
      return child
    }
    return removeChild.call(this, child) as T
  }

  proto.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null): T {
    if (child && child.parentNode !== this) {
      note('insertBefore')
      // Before the wrapper that now holds the reference node, if it is still
      // inside this parent; otherwise at the end, where React's order puts it
      // when the reference has been dropped.
      const anchor = childOf(this, child)
      return insertBefore.call(this, node, anchor) as T
    }
    return insertBefore.call(this, node, child) as T
  }

  marked[INSTALLED] = true
  return () => {
    proto.removeChild = removeChild
    proto.insertBefore = insertBefore
    delete marked[INSTALLED]
  }
}

function defaultLog(r: DomRepair): void {
  if (repairs.length === 1) {
    console.warn(`[jarvis] DOM changed outside React (page translator or extension); ${r.op} repaired instead of failing.`)
  }
}

/** Whether an error is the DOM conflict above rather than a fault in the interface's own code. */
export function isDomConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, message } = error as { name?: unknown; message?: unknown }
  return name === 'NotFoundError'
    || (typeof message === 'string'
      && /(?:removeChild|insertBefore)\b.*(?:not a child|не является)|node to be (?:removed|inserted before) is not a child/i.test(message))
}
