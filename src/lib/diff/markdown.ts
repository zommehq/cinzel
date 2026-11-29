export type DiffLine = {
  kind: "equal" | "added" | "removed"
  text: string
}

const MAX_LCS_CELLS = 4_000_000

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  return text.replace(/\r\n/g, "\n").split("\n")
}

function allRemovedThenAdded(before: string[], after: string[]): DiffLine[] {
  const result: DiffLine[] = []
  for (const text of before) result.push({ kind: "removed", text })
  for (const text of after) result.push({ kind: "added", text })
  return result
}

export function diffLines(before: string, after: string): DiffLine[] {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  const beforeLength = beforeLines.length
  const afterLength = afterLines.length

  if (beforeLength * afterLength > MAX_LCS_CELLS) {
    return allRemovedThenAdded(beforeLines, afterLines)
  }

  const stride = afterLength + 1
  const lcs = new Uint32Array((beforeLength + 1) * stride)

  for (let beforeIndex = beforeLength - 1; beforeIndex >= 0; beforeIndex -= 1) {
    const row = beforeIndex * stride
    const nextRow = (beforeIndex + 1) * stride
    for (let afterIndex = afterLength - 1; afterIndex >= 0; afterIndex -= 1) {
      const cell = row + afterIndex
      if (beforeLines[beforeIndex] === afterLines[afterIndex]) {
        lcs[cell] = (lcs[nextRow + afterIndex + 1] ?? 0) + 1
      } else {
        lcs[cell] = Math.max(lcs[nextRow + afterIndex] ?? 0, lcs[cell + 1] ?? 0)
      }
    }
  }

  const result: DiffLine[] = []
  let beforeIndex = 0
  let afterIndex = 0

  while (beforeIndex < beforeLength && afterIndex < afterLength) {
    const beforeLine = beforeLines[beforeIndex]
    const afterLine = afterLines[afterIndex]
    if (beforeLine === afterLine) {
      result.push({ kind: "equal", text: beforeLine ?? "" })
      beforeIndex += 1
      afterIndex += 1
      continue
    }

    const removeScore = lcs[(beforeIndex + 1) * stride + afterIndex] ?? 0
    const addScore = lcs[beforeIndex * stride + afterIndex + 1] ?? 0
    if (removeScore >= addScore) {
      result.push({ kind: "removed", text: beforeLine ?? "" })
      beforeIndex += 1
    } else {
      result.push({ kind: "added", text: afterLine ?? "" })
      afterIndex += 1
    }
  }

  while (beforeIndex < beforeLength) {
    result.push({ kind: "removed", text: beforeLines[beforeIndex] ?? "" })
    beforeIndex += 1
  }
  while (afterIndex < afterLength) {
    result.push({ kind: "added", text: afterLines[afterIndex] ?? "" })
    afterIndex += 1
  }

  return result
}

export function diffStats(lines: DiffLine[]): {
  added: number
  removed: number
} {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.kind === "added") added += 1
    if (line.kind === "removed") removed += 1
  }
  return { added, removed }
}
