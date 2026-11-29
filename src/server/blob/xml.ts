/** Bounded, non-expanding XML subset for S3 responses; no DTD or custom entities. */
export interface XmlNode {
  name: string
  text: string
  children: XmlNode[]
}

export function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function decode(value: string): string {
  if (/&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/.test(value))
    throw new Error("BLOB_RESPONSE")
  return value.replace(
    /&(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/g,
    (_match, entity: string) => {
      const named: Record<string, string> = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
      }
      if (named[entity]) return named[entity]
      const code = entity.startsWith("#x")
        ? Number.parseInt(entity.slice(2), 16)
        : Number(entity.slice(1))
      if (
        !(
          code === 9 ||
          code === 10 ||
          code === 13 ||
          (code >= 32 && code <= 0xd7ff) ||
          (code >= 0xe000 && code <= 0xfffd) ||
          (code >= 0x10000 && code <= 0x10ffff)
        )
      )
        throw new Error("BLOB_RESPONSE")
      return String.fromCodePoint(code)
    },
  )
}

export function parseXml(source: string): XmlNode {
  if (
    source.length > 1048576 ||
    Array.from(source).some(
      (char) =>
        char.charCodeAt(0) < 32 && ![9, 10, 13].includes(char.charCodeAt(0)),
    )
  )
    throw new Error("BLOB_RESPONSE")
  const input = source.replace(
    /^\s*<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>/i,
    "",
  )
  const document: XmlNode = { name: "", text: "", children: [] }
  const stack = [document]
  let offset = 0
  let nodes = 0
  while (offset < input.length) {
    const rest = input.slice(offset)
    const current = stack[stack.length - 1]
    if (rest[0] !== "<") {
      const end = rest.indexOf("<")
      const text = rest.slice(0, end === -1 ? undefined : end)
      current.text += decode(text)
      offset += text.length
      continue
    }
    const token =
      /^<(\/?)([A-Za-z][A-Za-z0-9]*)(\s+xmlns=["']https?:\/\/s3\.amazonaws\.com\/doc\/2006-03-01\/["'])?\s*(\/?)>/.exec(
        rest,
      )
    if (!token || (token[1] && (token[3] || token[4])))
      throw new Error("BLOB_RESPONSE")
    offset += token[0].length
    if (token[1]) {
      if (stack.length === 1 || current.name !== token[2])
        throw new Error("BLOB_RESPONSE")
      stack.pop()
      continue
    }
    nodes++
    if (nodes > 20000 || stack.length > 8 || (token[3] && stack.length !== 1))
      throw new Error("BLOB_RESPONSE")
    const child: XmlNode = { name: token[2], text: "", children: [] }
    current.children.push(child)
    if (!token[4]) stack.push(child)
  }
  if (
    stack.length !== 1 ||
    document.text.trim() ||
    document.children.length !== 1
  )
    throw new Error("BLOB_RESPONSE")
  return document.children[0]
}

export function xmlField(node: XmlNode, name: string): string {
  const children = node.children.filter((child) => child.name === name)
  if (children.length !== 1 || children[0].children.length)
    throw new Error("BLOB_RESPONSE")
  return children[0].text
}
