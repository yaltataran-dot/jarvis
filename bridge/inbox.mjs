export function createInbox() {
  const inbox = []
  let deliver = null
  let closed = false
  return {
    get closed() {
      return closed
    },
    put(item) {
      if (deliver) {
        const resolve = deliver
        deliver = null
        resolve(item)
      } else {
        inbox.push(item)
      }
    },
    next: () => inbox.shift(),
    wait: () =>
      new Promise((resolve) => {
        deliver = resolve
      }),
    close() {
      closed = true
      deliver?.(null)
    },
  }
}
