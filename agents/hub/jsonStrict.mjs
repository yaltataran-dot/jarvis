// Strict JSON helpers shared by plan and verdict parsing.
/** A tiny tokenizer: JSON.parse silently keeps the last of two equal keys, which would let a text hide a field. */
export function hasDuplicateKeys(src) {
  const stack = []
  let i = 0
  const str = () => {
    let j = i + 1
    while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
    const value = src.slice(i + 1, j)
    i = j + 1
    return value
  }
  let expectKey = false
  while (i < src.length) {
    const c = src[i]
    if (c === '{') { stack.push(new Set()); expectKey = true; i++ } else if (c === '[') { stack.push(null); expectKey = false; i++ } else if (c === '}' || c === ']') { stack.pop(); expectKey = false; i++ } else if (c === ',') { expectKey = stack.at(-1) instanceof Set; i++ } else if (c === '"') {
      const value = str()
      if (expectKey && stack.at(-1) instanceof Set) {
        const keys = stack.at(-1)
        if (keys.has(value)) return true
        keys.add(value)
        expectKey = false
      }
    } else i++
  }
  return false
}

