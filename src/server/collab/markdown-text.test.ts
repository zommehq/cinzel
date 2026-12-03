import { expect, test, vi } from "vitest"
import * as Y from "yjs"
import { COLLAB_MAX_STATE_BYTES } from "./budget"
import { collabStateToMarkdown, markdownToCollabState } from "./content"
import {
  inspectRawTextShadowUpdate,
  markdownToRawTextState,
  mergeRawTextMarkdown,
  prepareRawTextRoom,
  RAW_TEXT_MAX_CHARS,
  RAW_TEXT_METADATA_ROOT,
  RAW_TEXT_ROOT,
  type RawTextVerdict,
  rawTextOf,
  rawTextShadow,
  rawTextStateToMarkdown,
  reconcileRawTextMarkdown,
  validRawTextCache,
} from "./markdown-text"

const GENERATION = "lineage-one"
const SERVER_ORIGIN = "server"
const UNIT = "linha de texto colaborativo com palavras variadas\n"

// The hub's room shape for a raw-text room: the live document with the hub's
// generation written over the seed, and the checkpoint the load produced.
function roomWith(markdown: string) {
  const seed = markdownToRawTextState(markdown)
  if (!seed.ok) throw new Error(`seed refused: ${seed.reason}`)
  // The hub's side of the contract: the room document holds this format's
  // roots before any state is applied to it.
  const live = new Y.Doc()
  prepareRawTextRoom(live)
  Y.applyUpdate(live, seed.update)
  live.getMap(RAW_TEXT_METADATA_ROOT).set("generation", GENERATION)
  return { checkpoint: Y.encodeStateAsUpdate(live), live }
}

// The hub's shadow contract: the shadow mirrors the live document, an update
// is trialled on it, an allowed update reaches the live document, and a
// refusal rebuilds the shadow from the live state.
interface Trial {
  checkpoint: Uint8Array
  live: Y.Doc
  rebuilds: number
  shadow: Y.Doc
}

function trialRoom(markdown = "texto base"): Trial {
  const room = roomWith(markdown)
  const trial: Trial = {
    checkpoint: room.checkpoint,
    live: room.live,
    rebuilds: 0,
    shadow: rawTextShadow(room.live),
  }
  room.live.on("update", (update) => {
    Y.applyUpdate(trial.shadow, update)
  })
  return trial
}

function send(trial: Trial, update: Uint8Array): RawTextVerdict {
  const verdict = inspectRawTextShadowUpdate(trial.shadow, update)
  if (verdict.allowed) Y.applyUpdate(trial.live, update, "client")
  else {
    const old = trial.shadow
    trial.shadow = rawTextShadow(trial.live)
    old.destroy()
    trial.rebuilds++
  }
  return verdict
}

// The update a client holding `live`'s state would send after `mutate`.
function diffFrom(live: Y.Doc, mutate: (client: Y.Doc) => void): Uint8Array {
  const client = new Y.Doc()
  try {
    Y.applyUpdate(client, Y.encodeStateAsUpdate(live))
    const vector = Y.encodeStateVector(client)
    mutate(client)
    return Y.encodeStateAsUpdate(client, vector)
  } finally {
    client.destroy()
  }
}

// A state written by a hostile or stale producer, over the hub's map so a
// refusal says what actually broke.
function stateFrom(
  mutate: (doc: Y.Doc) => void,
  generation: string | null = GENERATION,
): Uint8Array {
  const doc = new Y.Doc()
  try {
    mutate(doc)
    if (generation !== null)
      doc.getMap(RAW_TEXT_METADATA_ROOT).set("generation", generation)
    return Y.encodeStateAsUpdate(doc)
  } finally {
    doc.destroy()
  }
}

const text = (doc: Y.Doc) => doc.getText(RAW_TEXT_ROOT)

const CORPUS = [
  "",
  "Documento sem nenhuma formatação",
  "linha1\r\nlinha2\r\n",
  "tab\there\te\tdois espaços  \nfinal com espaços em branco\n",
  "#   Título   estranho\n\ntexto  com  espaços\n\n<span>literal</span>\n\n![x](y.png)\n",
  "```\ncódigo  com  espaços\n```\n\n    bloco  indentado\n",
  "|a|b|\n|---|---|\n|  x  |  y  |\n",
  "- a\n  - b\n\n1. um\n2. dois\n\n> citação  com  espaços\n\n---\n",
  "café com açúcar — emoji \u{1f600} ǆ\u0301r\u00edcos \u{1f1fa}\u{1f1f8}\n",
  "   \n\t\n   \n",
  "**a_b_c** e *outro* com `código  interno`\n",
  "última linha sem quebra",
]

test("ida e volta do Markdown cru sem nenhuma conversão", () => {
  for (const source of CORPUS) {
    const seed = markdownToRawTextState(source)
    expect(seed.ok, `seed ${JSON.stringify(source.slice(0, 24))}`).toBe(true)
    if (!seed.ok) continue
    expect(
      rawTextStateToMarkdown(seed.update),
      `projection ${JSON.stringify(source.slice(0, 24))}`,
    ).toBe(source)
  }
})

test("o que o codec de rich text reescreve o formato cru preserva byte a byte", () => {
  // The premise of the raw format: the artifact surface is a textarea, so a
  // text the Tiptap round trip rewrites has to open collaboratively too.
  const changing = [
    "linha1\r\nlinha2\r\n",
    "tab\there  e  dois  espaços  \n",
    "#   Título   estranho\n",
    "café com açúcar — \u{1f600}\n",
  ]
  for (const source of changing) {
    const rich = markdownToCollabState(source)
    expect(rich.ok, `rich seed ${JSON.stringify(source)}`).toBe(true)
    if (!rich.ok) continue
    expect(
      collabStateToMarkdown(rich.update),
      `the rich-text codec is expected to change ${JSON.stringify(source)}`,
    ).not.toBe(source)
    const raw = markdownToRawTextState(source)
    expect(raw.ok).toBe(true)
    if (raw.ok) expect(rawTextStateToMarkdown(raw.update)).toBe(source)
  }
})

test("semente marca não representável o texto que o formato não devolve igual", () => {
  // An unpaired surrogate cannot cross the UTF-8 wire format: the encoder
  // answers U+FFFD, so the room would hold a text that is not the one the
  // domain has. The document stays in the normal editor, unwritten.
  for (const legacy of ["a\ud800b", "a\udc00b", "\ud800", "fim\udfff"]) {
    expect(markdownToRawTextState(legacy), JSON.stringify(legacy)).toEqual({
      ok: false,
      reason: "unrepresentable",
    })
  }
  // The control: the same code units in well-formed pairs, and the replacement
  // character itself, are representable.
  for (const fine of ["\ud83d\ude00", "a\ud83d\ude00b", "\ufffd", "a\u0000b"]) {
    const seed = markdownToRawTextState(fine)
    expect(seed.ok, JSON.stringify(fine)).toBe(true)
    if (seed.ok) expect(rawTextStateToMarkdown(seed.update)).toBe(fine)
  }
})

test("semente recusa o texto acima do limite canônico", () => {
  const atLimit = "x".repeat(RAW_TEXT_MAX_CHARS)
  expect(markdownToRawTextState(atLimit).ok).toBe(true)
  expect(markdownToRawTextState(`${atLimit}y`)).toEqual({
    ok: false,
    reason: "tooLong",
  })
})

test("corpo vazio semeia um estado sem texto, projeta a string vazia e vale como cache", () => {
  const room = roomWith("")
  try {
    const bare = new Y.Doc()
    const seed = markdownToRawTextState("")
    if (!seed.ok) throw new Error("seed")
    Y.applyUpdate(bare, seed.update)
    try {
      // A body with no character carries no item, so the state names no root.
      expect(bare.share.size).toBe(0)
    } finally {
      bare.destroy()
    }
    expect(rawTextOf(room.live)).toBe("")
    expect(rawTextStateToMarkdown(room.checkpoint)).toBe("")
    expect(validRawTextCache(room.checkpoint, GENERATION)).toEqual({ ok: true })
  } finally {
    room.live.destroy()
  }
})

test("cache válido é aceito, geração errada e estado sem mapa são recusados", () => {
  const room = roomWith("# Documento\n\ncorpo")
  try {
    expect(validRawTextCache(room.checkpoint, GENERATION)).toEqual({ ok: true })
    expect(validRawTextCache(room.checkpoint, "outra-lineage")).toEqual({
      ok: false,
      reason: "metadata",
    })
    // The seed on its own carries no metadata: it is not a cache state.
    const seed = markdownToRawTextState("# Documento")
    if (!seed.ok) throw new Error("seed")
    expect(validRawTextCache(seed.update, GENERATION)).toEqual({
      ok: false,
      reason: "metadata",
    })
  } finally {
    room.live.destroy()
  }
})

test("estados malformados, de tipo errado ou fora dos limites são recusados", () => {
  // A state that names its text root as a map: the write lands as an attribute
  // the projection does not read, so the state is not this format.
  const mapRoot = stateFrom((doc) => {
    doc.getMap(RAW_TEXT_ROOT).set("chave", "valor")
  })
  // A state that needs history it does not carry: the second run hangs off the
  // first, which stays out of the encoded update.
  const pending = (() => {
    const doc = new Y.Doc()
    try {
      text(doc).insert(0, "primeiro")
      // The vector is taken before the map entry: the update carries the
      // generation and the second run, whose left neighbour stays behind.
      const vector = Y.encodeStateVector(doc)
      doc.getMap(RAW_TEXT_METADATA_ROOT).set("generation", GENERATION)
      text(doc).insert(8, " depois")
      return Y.encodeStateAsUpdate(doc, vector)
    } finally {
      doc.destroy()
    }
  })()
  const cases: Array<[string, Uint8Array, string]> = [
    ["a raiz markdown declarada como mapa", mapRoot, "invalid"],
    [
      "uma raiz estrangeira além de markdown e cinzel",
      stateFrom((doc) => {
        text(doc).insert(0, "texto")
        doc.getMap("estrangeira").set("a", "b")
      }),
      "root",
    ],
    [
      "metadados além da geração",
      stateFrom((doc) => {
        text(doc).insert(0, "texto")
        doc.getMap(RAW_TEXT_METADATA_ROOT).set("extra", "x")
      }),
      "metadata",
    ],
    [
      "um embed dentro do texto",
      stateFrom((doc) => {
        text(doc).insert(0, "abc")
        text(doc).insertEmbed(1, { imagem: "x" })
      }),
      "invalid",
    ],
    [
      "um formato dentro do texto",
      stateFrom((doc) => {
        text(doc).insert(0, "abc")
        text(doc).format(0, 2, { bold: true })
      }),
      "invalid",
    ],
    [
      "uma chave __proto__ no mapa do hub",
      stateFrom((doc) => {
        text(doc).insert(0, "texto")
        doc.getMap(RAW_TEXT_METADATA_ROOT).set("__proto__", "x")
      }),
      "invalid",
    ],
    ["um estado que precisa de histórico ausente", pending, "pending"],
    [
      "o texto acima do limite canônico",
      stateFrom((doc) => {
        text(doc).insert(0, "x".repeat(RAW_TEXT_MAX_CHARS + 1))
      }),
      "tooLong",
    ],
  ]
  for (const [name, state, reason] of cases) {
    expect(validRawTextCache(state, GENERATION), name).toEqual({
      ok: false,
      reason,
    })
  }
  expect(validRawTextCache(new Uint8Array([7, 7, 7, 7]), GENERATION)).toEqual({
    ok: false,
    reason: "invalid",
  })
  expect(
    validRawTextCache(new Uint8Array(COLLAB_MAX_STATE_BYTES + 1), GENERATION),
  ).toEqual({ ok: false, reason: "tooLong" })
})

test("o estado vivo de uma sala honesta continua um cache válido", () => {
  const trial = trialRoom("# Documento\n\ncorpo")
  try {
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(11, " novo")),
      ).allowed,
    ).toBe(true)
    const state = Y.encodeStateAsUpdate(trial.live)
    expect(validRawTextCache(state, GENERATION)).toEqual({ ok: true })
    expect(rawTextStateToMarkdown(state)).toBe("# Documento novo\n\ncorpo")
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("mutações incrementais do editor são aceitas com o tamanho projetado", () => {
  const trial = trialRoom("alpha beta")
  try {
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(5, " XX")),
      ),
    ).toEqual({ allowed: true, projectedChars: 13 })
    expect(rawTextOf(trial.live)).toBe("alpha XX beta")
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).delete(0, 5)),
      ),
    ).toEqual({ allowed: true, projectedChars: 8 })
    expect(rawTextOf(trial.live)).toBe(" XX beta")
    // A well-formed astral pair (a keystroke the domain keeps) is text.
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(0, "\u{1f600}")),
      ),
    ).toEqual({ allowed: true, projectedChars: 10 })
    expect(rawTextOf(trial.live)).toBe("\u{1f600} XX beta")
    expect(rawTextOf(trial.shadow)).toBe(rawTextOf(trial.live))
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("tudo que o formato cru não admite é recusado antes de tocar a sala", () => {
  const trial = trialRoom("base")
  try {
    const bytes = () => Y.encodeStateAsUpdate(trial.live).byteLength
    const before = bytes()
    const hostile: Array<[string, (client: Y.Doc) => void, string]> = [
      [
        "escrever a geração do hub",
        (c) => c.getMap(RAW_TEXT_METADATA_ROOT).set("generation", "forjada"),
        "metadata",
      ],
      [
        "reescrever a geração com o valor que ela já tem",
        (c) => c.getMap(RAW_TEXT_METADATA_ROOT).set("generation", GENERATION),
        "metadata",
      ],
      [
        "apagar a geração do hub",
        (c) => c.getMap(RAW_TEXT_METADATA_ROOT).delete("generation"),
        "metadata",
      ],
      [
        "criar uma chave no mapa do hub",
        (c) => c.getMap(RAW_TEXT_METADATA_ROOT).set("extra", "x"),
        "metadata",
      ],
      [
        "abrir uma raiz estrangeira",
        (c) => c.getMap("extra").set("a", "b"),
        "root",
      ],
      [
        "abrir o fragmento default do rich text",
        (c) => c.getXmlFragment("default").insert(0, [new Y.XmlText("x")]),
        "root",
      ],
      [
        "declarar markdown como mapa e escrever uma chave",
        (c) => c.getMap(RAW_TEXT_ROOT).set("chave", "valor"),
        "invalid",
      ],
      [
        "um embed no meio do texto",
        (c) => text(c).insertEmbed(1, { imagem: "x" }),
        "invalid",
      ],
      [
        "um formato no meio do texto",
        (c) => text(c).format(0, 2, { bold: true }),
        "invalid",
      ],
      [
        "um tipo compartilhado aninhado no texto",
        (c) => text(c).insertEmbed(1, new Y.XmlElement("p")),
        "invalid",
      ],
      [
        "uma chave __proto__ no mapa do hub",
        (c) => c.getMap(RAW_TEXT_METADATA_ROOT).set("__proto__", "x"),
        "invalid",
      ],
    ]
    for (const [name, mutate, reason] of hostile) {
      const verdict = send(trial, diffFrom(trial.live, mutate))
      expect(verdict.allowed, name).toBe(false)
      expect(verdict.reason, name).toBe(reason)
      expect(rawTextOf(trial.live), name).toBe("base")
    }
    // Nothing reached the live room, so its state never grew, and every
    // refusal left the shadow at the live state again.
    expect(bytes()).toBe(before)
    expect(trial.rebuilds).toBe(hostile.length)
    expect(Y.encodeStateAsUpdate(trial.shadow).byteLength).toBe(before)
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("um surrogate isolado chega como U+FFFD e o par astral é texto normal", () => {
  const trial = trialRoom("base")
  try {
    // yjs writes an unpaired surrogate as U+FFFD in its own encoder, so a
    // payload never carries one: the room cannot hold a body whose projection
    // differs from the one the command stores.
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(0, "\ud800")),
      ),
    ).toEqual({ allowed: true, projectedChars: 5 })
    expect(rawTextOf(trial.live)).toBe("\ufffdbase")
    // A well-formed pair, which yjs stores as two entries, is one keystroke
    // like any other.
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(0, "\u{1f600}")),
      ),
    ).toEqual({ allowed: true, projectedChars: 7 })
    expect(rawTextOf(trial.live)).toBe("\u{1f600}\ufffdbase")
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("uma recusa repetida continua recusada depois de reconstruir a sombra", () => {
  const trial = trialRoom("base")
  try {
    const forged = diffFrom(trial.live, (c) =>
      c.getMap(RAW_TEXT_METADATA_ROOT).set("generation", "forjada"),
    )
    expect(send(trial, forged).reason).toBe("metadata")
    expect(send(trial, forged).reason).toBe("metadata")
    expect(send(trial, forged).reason).toBe("metadata")
    expect(rawTextOf(trial.live)).toBe("base")
    // An honest writer is unaffected by another one's refusals.
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(4, "!")),
      ).allowed,
    ).toBe(true)
    expect(rawTextOf(trial.live)).toBe("base!")
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("uma atualização sem efeito é aceita e um bytes quebrados são recusados", () => {
  const trial = trialRoom("base")
  try {
    // yjs cannot read an empty payload, so it is refused before the trial.
    expect(send(trial, new Uint8Array(0))).toEqual({
      allowed: false,
      reason: "invalid",
    })
    // A client's resend of an update the room already integrated.
    const once = diffFrom(trial.live, (c) => text(c).insert(4, "!"))
    expect(send(trial, once).allowed).toBe(true)
    expect(send(trial, once)).toEqual({ allowed: true, projectedChars: 5 })
    expect(rawTextOf(trial.live)).toBe("base!")
    expect(send(trial, new Uint8Array([9, 9, 9, 9]))).toEqual({
      allowed: false,
      reason: "invalid",
    })
    expect(rawTextOf(trial.live)).toBe("base!")
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("uma atualização que depende de histórico ausente é recusada como pending", () => {
  const trial = trialRoom("base")
  try {
    const offender = new Y.Doc()
    try {
      Y.applyUpdate(offender, Y.encodeStateAsUpdate(trial.live))
      text(offender).insert(4, " primeiro")
      // The room never saw " primeiro": the update that carried it was
      // refused. The next one from the same client hangs off it.
      const vector = Y.encodeStateVector(offender)
      text(offender).insert(13, " depois")
      expect(send(trial, Y.encodeStateAsUpdate(offender, vector))).toEqual({
        allowed: false,
        reason: "pending",
      })
      expect(rawTextOf(trial.live)).toBe("base")
    } finally {
      offender.destroy()
    }
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("o limite canônico vale para o caminho de atualização", () => {
  const trial = trialRoom("x".repeat(RAW_TEXT_MAX_CHARS - 1))
  try {
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(0, "y")),
      ),
    ).toEqual({ allowed: true, projectedChars: RAW_TEXT_MAX_CHARS })
    // One character more than the domain can store: refused, and the room
    // stays exactly where it was.
    expect(
      send(
        trial,
        diffFrom(trial.live, (c) => text(c).insert(0, "z")),
      ),
    ).toEqual({ allowed: false, reason: "tooLong" })
    expect(rawTextOf(trial.live)).toBe(`y${"x".repeat(RAW_TEXT_MAX_CHARS - 1)}`)
  } finally {
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("escrita externa preserva o trabalho das duas sessões e as réplicas convergem", () => {
  const room = roomWith("alpha\nbeta\ngamma")
  const replica = new Y.Doc()
  Y.applyUpdate(replica, room.checkpoint)
  try {
    // Local work on the room and on another session's replica, both after the
    // checkpoint.
    text(room.live).insert(0, "LOCAL-ROOM ")
    text(replica).insert(6, " LOCAL-REPLICA")
    const external = "alpha\nBETA revisada\ngamma"
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toContain("LOCAL-ROOM")
    expect(rawTextOf(room.live)).toContain("BETA revisada")
    // The reconciled checkpoint is a state of this format holding the external
    // text: it is the base of the next external write.
    expect(validRawTextCache(merged, GENERATION)).toEqual({ ok: true })
    expect(rawTextStateToMarkdown(merged)).toBe(external)
    // The other replica merges the same delta and converges with the room.
    Y.applyUpdate(
      replica,
      Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
    )
    Y.applyUpdate(
      room.live,
      Y.encodeStateAsUpdate(replica, Y.encodeStateVector(room.live)),
    )
    expect(rawTextOf(replica)).toBe(rawTextOf(room.live))
    expect(rawTextOf(room.live)).toContain("LOCAL-REPLICA")
  } finally {
    room.live.destroy()
    replica.destroy()
  }
})

test("dois writes externos em sequência não duplicam o delta nem perdem a edição local", () => {
  const room = roomWith("alpha\nbeta\ngamma")
  try {
    const first = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "alpha\nBETA\ngamma",
      SERVER_ORIGIN,
    )
    expect(first).not.toBe(false)
    if (first === false) return
    // Local work between the two external writes.
    text(room.live).insert(0, "LOCAL ")
    const second = mergeRawTextMarkdown(
      room.live,
      first,
      "alpha\nBETA\ngamma\ndelta",
      SERVER_ORIGIN,
    )
    expect(second).not.toBe(false)
    if (second === false) return
    const projection = rawTextOf(room.live)
    expect(projection).toContain("LOCAL")
    // Merging the second write from the old checkpoint would re-apply the
    // first write's delta, and "BETA" would show up twice.
    expect(projection.match(/BETA/g)?.length).toBe(1)
    expect(projection.match(/alpha/g)?.length).toBe(1)
    expect(projection).toContain("delta")
    expect(rawTextStateToMarkdown(second)).toBe("alpha\nBETA\ngamma\ndelta")
  } finally {
    room.live.destroy()
  }
})

test("reconciliar duas vezes o mesmo texto externo não toca no trabalho local", () => {
  const room = roomWith("alpha\nbeta")
  try {
    const first = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "alpha\nBETA",
      SERVER_ORIGIN,
    )
    expect(first).not.toBe(false)
    if (first === false) return
    const afterFirst = rawTextOf(room.live)
    text(room.live).insert(0, "LOCAL ")
    // The same external write again, from the reconciled checkpoint: the
    // external side did not change, so the delta is empty.
    const second = mergeRawTextMarkdown(
      room.live,
      first,
      "alpha\nBETA",
      SERVER_ORIGIN,
    )
    expect(second).not.toBe(false)
    if (second === false) return
    expect(rawTextOf(room.live)).toBe(`LOCAL ${afterFirst}`)
    expect(rawTextOf(room.live).match(/BETA/g)?.length).toBe(1)
    expect(rawTextStateToMarkdown(second)).toBe("alpha\nBETA")
  } finally {
    room.live.destroy()
  }
})

test("as mesmas alterações, locais e externas, repetidas depois de reconciliar não duplicam", () => {
  const room = roomWith("alpha\nbeta")
  try {
    let checkpoint = room.checkpoint
    for (let round = 0; round < 3; round++) {
      const merged = mergeRawTextMarkdown(
        room.live,
        checkpoint,
        `alpha\nBETA round ${round}`,
        SERVER_ORIGIN,
      )
      expect(merged).not.toBe(false)
      if (merged === false) return
      checkpoint = merged
      text(room.live).insert(0, "LOCAL ")
    }
    const projection = rawTextOf(room.live)
    // The local edit of every round is there; the external text is the last
    // one written, never a copy of each round stacked on the others.
    expect(projection.match(/LOCAL/g)?.length).toBe(3)
    expect(projection.match(/BETA round/g)?.length).toBe(1)
    expect(projection).toContain("BETA round 2")
    expect(projection.match(/alpha/g)?.length).toBe(1)
    expect(rawTextStateToMarkdown(checkpoint)).toBe("alpha\nBETA round 2")
  } finally {
    room.live.destroy()
  }
})

test("um delta na fronteira de um par de surrogatos preserva o code point", () => {
  // Cada caso divide um par de surrogatos exatamente na borda do delta: o
  // substituto alto compartilhado no prefixo, o baixo compartilhado no sufixo,
  // e os dois juntos. Com a fronteira ingênua por unidade de código, o trecho
  // mantido termina (ou começa) com um surrogate solto, o wire format do yjs o
  // devolve como U+FFFD, e a sala fica com "��" no lugar do caractere.
  const cases: Array<[string, string]> = [
    ["antes \u{1f600} depois", "antes \u{1f601} depois"],
    ["a\u{1f600}", "b\u{1f200}"],
    ["\u{1f600}meio\u{1f600}", "\u{1f601}meio\u{1f200}"],
    ["\u{1f600}", "\u{1f601}"],
    ["título\n\ncom \u{1f600} no meio", "título\n\ncom \u{1f601} no meio"],
  ]
  for (const [markdown, external] of cases) {
    const label = JSON.stringify({ markdown, external })
    const room = roomWith(markdown)
    const replica = new Y.Doc()
    prepareRawTextRoom(replica)
    Y.applyUpdate(replica, room.checkpoint)
    try {
      const merged = mergeRawTextMarkdown(
        room.live,
        room.checkpoint,
        external,
        SERVER_ORIGIN,
      )
      expect(merged, label).not.toBe(false)
      if (merged === false) continue
      // A sala responde o texto exato.
      expect(rawTextOf(room.live), `sala ${label}`).toBe(external)
      // O checkpoint reconciliado é um estado desta formatagem que projeta o
      // texto exato, e uma réplica construída a partir dele também.
      expect(rawTextStateToMarkdown(merged), `checkpoint ${label}`).toBe(
        external,
      )
      const rebuilt = new Y.Doc()
      prepareRawTextRoom(rebuilt)
      Y.applyUpdate(rebuilt, merged)
      try {
        expect(rawTextOf(rebuilt), `réplica do checkpoint ${label}`).toBe(
          external,
        )
      } finally {
        rebuilt.destroy()
      }
      // A réplica que tinha o checkpoint mergeia o mesmo delta.
      Y.applyUpdate(
        replica,
        Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
      )
      expect(rawTextOf(replica), `réplica viva ${label}`).toBe(external)
    } finally {
      room.live.destroy()
      replica.destroy()
    }
  }
})

test("um texto atual com surrogate solto recusa a reconciliação no lugar", () => {
  // O corte do delta em fronteiras de code point só vale enquanto o texto da
  // sala é well-formed. Pela API pública ele sempre é (a semente e cada
  // atualização são conferidas, e o wire format nunca devolve um surrogate
  // solto), então o estado é construído à mão: a resposta é a recusa, não um
  // delta que troca o caractere.
  const live = new Y.Doc()
  prepareRawTextRoom(live)
  live.getText(RAW_TEXT_ROOT).insert(0, "a\ud800b")
  live.getMap(RAW_TEXT_METADATA_ROOT).set("generation", GENERATION)
  try {
    expect(reconcileRawTextMarkdown(live, "novo texto", SERVER_ORIGIN)).toBe(
      false,
    )
    expect(rawTextOf(live)).toBe("a\ud800b")
  } finally {
    live.destroy()
  }
  // O caminho do checkpoint não pode chegar aí: o bytes do checkpoint já
  // respondeu U+FFFD para o surrogate, e a escrita externa vale por cima dele.
  const room = new Y.Doc()
  prepareRawTextRoom(room)
  room.getText(RAW_TEXT_ROOT).insert(0, "a\ud800b")
  const checkpoint = Y.encodeStateAsUpdate(room)
  room.getMap(RAW_TEXT_METADATA_ROOT).set("generation", GENERATION)
  try {
    expect(rawTextStateToMarkdown(checkpoint)).toBe("a\ufffdb")
    const merged = mergeRawTextMarkdown(
      room,
      checkpoint,
      "novo texto",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    expect(rawTextOf(room)).toBe("novo texto")
  } finally {
    room.destroy()
  }
})

test("um write externo que apaga o texto não apaga a edição local", () => {
  const room = roomWith("alpha\nbeta\ngamma")
  try {
    text(room.live).insert(0, "LOCAL ")
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe("LOCAL ")
    expect(rawTextStateToMarkdown(merged)).toBe("")
  } finally {
    room.live.destroy()
  }
})

test("um checkpoint de corpo vazio reconcilia para o texto externo", () => {
  const room = roomWith("")
  try {
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "primeiro corpo",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe("primeiro corpo")
    expect(rawTextStateToMarkdown(merged)).toBe("primeiro corpo")
  } finally {
    room.live.destroy()
  }
})

test("merge recusa texto externo e checkpoint que a sala não pode aplicar, sem escrever", () => {
  const room = roomWith("alpha\nbeta")
  try {
    const before = rawTextOf(room.live)
    const bytesBefore = Y.encodeStateAsUpdate(room.live)
    expect(
      mergeRawTextMarkdown(
        room.live,
        room.checkpoint,
        "a\ud800b",
        SERVER_ORIGIN,
      ),
    ).toBe(false)
    expect(
      mergeRawTextMarkdown(
        room.live,
        room.checkpoint,
        "x".repeat(RAW_TEXT_MAX_CHARS + 1),
        SERVER_ORIGIN,
      ),
    ).toBe(false)
    // A checkpoint that is not a raw-text state is refused, not merged.
    const foreign = new Y.Doc()
    foreign.getMap("estrangeira").set("a", "b")
    foreign.getMap(RAW_TEXT_METADATA_ROOT).set("generation", GENERATION)
    const foreignState = Y.encodeStateAsUpdate(foreign)
    foreign.destroy()
    expect(
      mergeRawTextMarkdown(
        room.live,
        foreignState,
        "qualquer coisa",
        SERVER_ORIGIN,
      ),
    ).toBe(false)
    expect(rawTextOf(room.live)).toBe(before)
    expect(Y.encodeStateAsUpdate(room.live)).toEqual(bytesBefore)
  } finally {
    room.live.destroy()
  }
})

test("a escrita externa aplica um delta proporcional à mudança, não ao documento", () => {
  const markdown = "alpha\nbeta\ngamma\n".repeat(2000)
  const room = roomWith(markdown)
  const applied: number[] = []
  room.live.on("update", (update, origin) => {
    if (origin === SERVER_ORIGIN) applied.push(update.byteLength)
  })
  try {
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      `${markdown}delta`,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    expect(applied.length).toBe(1)
    // The checkpoint's own state is the size of the document; the update the
    // merge applied is the size of the change.
    expect(applied[0] ?? 0).toBeLessThan(markdown.length / 10)
  } finally {
    room.live.destroy()
  }
})

test("a reconciliação no lugar mantém a linhagem do documento", () => {
  // A remote session built on the old state keeps integrating: the write went
  // through the text's own history, so the replica's delete of a range it saw
  // still resolves and the two states converge.
  const room = roomWith("alpha\nbeta\ngamma")
  const replica = new Y.Doc()
  Y.applyUpdate(replica, room.checkpoint)
  try {
    expect(
      reconcileRawTextMarkdown(room.live, "alpha\nBETA\ngamma", SERVER_ORIGIN),
    ).toBe(true)
    const bytes = Y.encodeStateAsUpdate(room.live)
    // Reconciling the same text again is a no-op on the state.
    expect(
      reconcileRawTextMarkdown(room.live, "alpha\nBETA\ngamma", SERVER_ORIGIN),
    ).toBe(true)
    expect(Y.encodeStateAsUpdate(room.live)).toEqual(bytes)
    text(replica).delete(0, 5)
    Y.applyUpdate(
      replica,
      Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
    )
    Y.applyUpdate(
      room.live,
      Y.encodeStateAsUpdate(replica, Y.encodeStateVector(room.live)),
    )
    expect(rawTextOf(replica)).toBe(rawTextOf(room.live))
    expect(rawTextOf(room.live)).toBe("\nBETA\ngamma")
    expect(reconcileRawTextMarkdown(room.live, "a\ud800b", SERVER_ORIGIN)).toBe(
      false,
    )
    expect(
      reconcileRawTextMarkdown(
        room.live,
        "x".repeat(RAW_TEXT_MAX_CHARS + 1),
        SERVER_ORIGIN,
      ),
    ).toBe(false)
    expect(rawTextOf(room.live)).toBe("\nBETA\ngamma")
  } finally {
    room.live.destroy()
    replica.destroy()
  }
})

test("os documentos descartáveis são destruídos e os do chamador continuam vivos", () => {
  const destroy = vi.spyOn(Y.Doc.prototype, "destroy")
  const trial = trialRoom("base")
  try {
    let calls = destroy.mock.calls.length
    markdownToRawTextState("texto")
    // The seed's own document and its verification candidate.
    expect(destroy.mock.calls.length - calls).toBe(2)

    calls = destroy.mock.calls.length
    validRawTextCache(trial.checkpoint, GENERATION)
    expect(destroy.mock.calls.length - calls).toBe(1)

    calls = destroy.mock.calls.length
    mergeRawTextMarkdown(trial.live, trial.checkpoint, "outro", SERVER_ORIGIN)
    expect(destroy.mock.calls.length - calls).toBe(1)

    calls = destroy.mock.calls.length
    reconcileRawTextMarkdown(trial.live, "ainda outro", SERVER_ORIGIN)
    // In-place reconciliation opens no document of its own.
    expect(destroy.mock.calls.length).toBe(calls)

    // The caller's documents survived every call above.
    expect(trial.live.share.size).toBeGreaterThan(0)
    expect(trial.shadow.share.size).toBeGreaterThan(0)
    expect(rawTextOf(trial.live)).toBe("ainda outro")
    expect(rawTextOf(trial.shadow)).toBe("ainda outro")
  } finally {
    destroy.mockRestore()
    trial.shadow.destroy()
    trial.live.destroy()
  }
})

test("o custo de uma tecla não depende do documento nem do número de itens", () => {
  // Just under the ceiling, with room for the keystrokes the loop accepts.
  const atLimit = UNIT.repeat(
    Math.ceil(RAW_TEXT_MAX_CHARS / UNIT.length),
  ).slice(0, RAW_TEXT_MAX_CHARS - 250)
  const keystrokes = 50
  const measure = (trial: Trial, at: number) => {
    // The updates a client would send, built before the measurement: what a
    // keystroke costs here is the trial, not the fixture. Three sets, so each
    // pass validates updates the shadow has not seen yet.
    const sets = Array.from({ length: 3 }, () =>
      Array.from({ length: keystrokes }, () =>
        diffFrom(trial.live, (c) => text(c).insert(at, "x")),
      ),
    )
    let micros = Number.POSITIVE_INFINITY
    let allAllowed = true
    for (const updates of sets) {
      let accepted = 0
      const started = process.hrtime.bigint()
      for (const update of updates)
        if (inspectRawTextShadowUpdate(trial.shadow, update).allowed) accepted++
      micros = Math.min(
        micros,
        Number(process.hrtime.bigint() - started) / 1000,
      )
      allAllowed &&= accepted === updates.length
    }
    trial.shadow.destroy()
    trial.live.destroy()
    return { allAllowed, microsPerUpdate: micros / keystrokes }
  }

  const big = measure(trialRoom(atLimit), atLimit.length >> 1)
  const small = measure(trialRoom("texto base"), 5)

  // A document the domain really produced: one shared-type item per
  // character, because every keystroke was its own transaction.
  const many = trialRoom("texto colaborativo editado")
  for (let item = 0; item < 3000; item++) text(many.live).insert(0, "y")
  const structCount = [
    ...Y.decodeUpdate(Y.encodeStateAsUpdate(many.live)).structs,
  ].length
  const manyItems = measure(many, 1500)

  console.log(
    JSON.stringify({
      chars: atLimit.length,
      fragmentedItems: structCount,
      bigMicrosPerUpdate: Number(big.microsPerUpdate.toFixed(2)),
      smallMicrosPerUpdate: Number(small.microsPerUpdate.toFixed(2)),
      manyItemsMicrosPerUpdate: Number(manyItems.microsPerUpdate.toFixed(2)),
    }),
  )
  // The guards read the decoded structs, the transaction and the text's own
  // length counter; none of them walks the document. So a keystroke on a
  // ceiling-sized text, or on one with a shared-type item per character,
  // costs the same as on a short text. A validator that projected the body
  // and compared it would put the fragmented case in milliseconds.
  expect(structCount).toBeGreaterThan(3000)
  for (const [name, verdict] of [
    ["ceiling", big],
    ["short", small],
    ["fragmented", manyItems],
  ] as const) {
    expect(verdict.allAllowed, `${name}: a refusal in the loop`).toBe(true)
    expect(verdict.microsPerUpdate, name).toBeLessThan(500)
  }
})

test("projeção e reconciliação no limite do documento", () => {
  const markdown = UNIT.repeat(
    Math.ceil(RAW_TEXT_MAX_CHARS / UNIT.length),
  ).slice(0, RAW_TEXT_MAX_CHARS)
  const room = roomWith(markdown)
  try {
    const projectStart = process.hrtime.bigint()
    expect(rawTextOf(room.live)).toBe(markdown)
    const projectMicros = Number(process.hrtime.bigint() - projectStart) / 1000
    const middle = markdown.length >> 1
    const external = `${markdown.slice(0, middle)}\nREVISTADO\n${markdown.slice(middle + 20)}`
    const mergeStart = process.hrtime.bigint()
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    const mergeMicros = Number(process.hrtime.bigint() - mergeStart) / 1000
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe(external)
    console.log(
      JSON.stringify({
        chars: markdown.length,
        mergeMicros: Number(mergeMicros.toFixed(1)),
        projectMicros: Number(projectMicros.toFixed(1)),
        stateBytes: Y.encodeStateAsUpdate(room.live).byteLength,
      }),
    )
    // The projection walks the item list (one run per contiguous piece), and a
    // ceiling-sized external write is a document-wide pass: checkpoint work,
    // measured in milliseconds, not something to do on every keystroke.
    expect(projectMicros).toBeLessThan(5_000)
    expect(mergeMicros).toBeLessThan(100_000)
  } finally {
    room.live.destroy()
  }
})

test("edições externas em regiões separadas preservam as âncoras locais entre elas", () => {
  // O caso do S4: a escrita externa muda o primeiro e o último parágrafo e
  // não toca no do meio. Com o delta único entre o primeiro e o último
  // caractere alterado, o parágrafo do meio é apagado e reinserido, e a
  // âncora da edição local " LOCAL" cai junto. O merge deve aplicar ranges
  // separados e o resultado é o mesmo que uma sessão veria ao integrar.
  const room = roomWith("first\n\nmiddle\n\nlast")
  const replica = new Y.Doc()
  prepareRawTextRoom(replica)
  Y.applyUpdate(replica, room.checkpoint)
  try {
    // "middle" vai de 7 a 13: a pessoa escreve ao fim dele.
    text(room.live).insert(13, " LOCAL")
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "FIRST\n\nmiddle\n\nLAST",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe("FIRST\n\nmiddle LOCAL\n\nLAST")
    expect(rawTextStateToMarkdown(merged)).toBe("FIRST\n\nmiddle\n\nLAST")
    // A outra réplica mergeia o mesmo delta e as duas convergem.
    Y.applyUpdate(
      replica,
      Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
    )
    Y.applyUpdate(
      room.live,
      Y.encodeStateAsUpdate(replica, Y.encodeStateVector(room.live)),
    )
    expect(rawTextOf(replica)).toBe(rawTextOf(room.live))
    expect(rawTextOf(replica)).toContain("middle LOCAL")
  } finally {
    room.live.destroy()
    replica.destroy()
  }
})

test("três trechos externos independentes deixam intactas as âncoras locais entre eles", () => {
  const room = roomWith("one\n\ntwo\n\nthree\n\nfour\n\nfive")
  try {
    // Âncoras locais nos dois parágrafos que a escrita externa não toca.
    text(room.live).insert(8, " L1") // fim de "two"
    text(room.live).insert(24, " L2") // fim de "four" (desloca +3)
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "ONE\n\ntwo\n\nTHREE\n\nfour\n\nFIVE",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    // Os três trechos mudam e os dois intactos ficam onde estão, com o
    // trabalho local dentro deles.
    expect(rawTextOf(room.live)).toBe(
      "ONE\n\ntwo L1\n\nTHREE\n\nfour L2\n\nFIVE",
    )
    expect(rawTextStateToMarkdown(merged)).toBe(
      "ONE\n\ntwo\n\nTHREE\n\nfour\n\nFIVE",
    )
  } finally {
    room.live.destroy()
  }
})

test("delimitadores repetidos no texto externo não enganam o corte do delta", () => {
  // Um "\n\n" a mais no fim, com o mesmo parágrafo repetido: o sufixo comum
  // é ambíguo por construção e a âncora local tem de sobreviver exatamente.
  const first = roomWith("x\n\ny\n\nz")
  try {
    text(first.live).insert(4, " L") // fim de "y"
    const merged = mergeRawTextMarkdown(
      first.live,
      first.checkpoint,
      "x\n\ny\n\nz\n\nz",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged !== false)
      expect(rawTextOf(first.live)).toBe("x\n\ny L\n\nz\n\nz")
  } finally {
    first.live.destroy()
  }
  // Inserir no meio um trecho igual a um que já existe: o texto de inserção
  // repete o delimitador compartilhado.
  const second = roomWith("a\n\nb")
  try {
    text(second.live).insert(4, "!") // fim de "b"
    const merged = mergeRawTextMarkdown(
      second.live,
      second.checkpoint,
      "a\n\na\n\nb",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged !== false) expect(rawTextOf(second.live)).toBe("a\n\na\n\nb!")
  } finally {
    second.live.destroy()
  }
})

test("edição local dentro do trecho reescrito pelo externo vira conflito controlado", () => {
  // A pessoa escreve dentro da linha que a escrita externa reescreve inteira.
  // Sem range separável, o conflito é resolvido pela regra do CRDT: os dois
  // trabalhos ficam visíveis, nenhum bytes é perdido, e o checkpoint é o
  // texto externo exato.
  const room = roomWith("alpha\nbeta\ngamma")
  const replica = new Y.Doc()
  prepareRawTextRoom(replica)
  Y.applyUpdate(replica, room.checkpoint)
  try {
    text(room.live).insert(8, " [L]") // dentro de "beta"
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      "alpha\nBETA\ngamma",
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    const projection = rawTextOf(room.live)
    expect(projection).toContain("BETA")
    expect(projection).toContain(" [L]")
    expect(projection).toContain("alpha")
    expect(projection).toContain("gamma")
    expect(rawTextStateToMarkdown(merged)).toBe("alpha\nBETA\ngamma")
    Y.applyUpdate(
      replica,
      Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
    )
    Y.applyUpdate(
      room.live,
      Y.encodeStateAsUpdate(replica, Y.encodeStateVector(room.live)),
    )
    expect(rawTextOf(replica)).toBe(rawTextOf(room.live))
  } finally {
    room.live.destroy()
    replica.destroy()
  }
})

test("código com CRLF, CR isolado e tab é reescrito por trecho sem perder bytes", () => {
  const markdown =
    "# título\r\n\r\n```\r\nbloco\tab\u{1f600}\r\rfim\r\n```\r\n\r\nparágrafo final"
  const external =
    "# TÍTULO\r\n\r\n```\r\nbloco\tTAB\u{1f600}\r\rfim\r\n```\r\n\r\nPARÁGRAFO FINAL"
  const room = roomWith(markdown)
  try {
    text(room.live).insert(markdown.indexOf("fim") + 3, " ok")
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    // A linha "fim" não mudou para a escrita externa, então a âncora local
    // fica exatamente onde foi escrita, e o checkpoint é o bytes externo.
    expect(rawTextOf(room.live)).toBe(external.replace("fim", "fim ok"))
    expect(rawTextStateToMarkdown(merged)).toBe(external)
  } finally {
    room.live.destroy()
  }
})

test("repetir a escrita externa multi-trecho não toca na sala nem duplica", () => {
  const room = roomWith("first\n\nmiddle\n\nlast")
  const first = mergeRawTextMarkdown(
    room.live,
    room.checkpoint,
    "FIRST\n\nmiddle\n\nLAST",
    SERVER_ORIGIN,
  )
  expect(first).not.toBe(false)
  if (first === false) return
  text(room.live).insert(13, " LOCAL")
  const before = Y.encodeStateAsUpdate(room.live)
  const second = mergeRawTextMarkdown(
    room.live,
    first,
    "FIRST\n\nmiddle\n\nLAST",
    SERVER_ORIGIN,
  )
  try {
    expect(second).not.toBe(false)
    if (second === false) return
    expect(Y.encodeStateAsUpdate(room.live)).toEqual(before)
    expect(rawTextOf(room.live)).toBe("FIRST\n\nmiddle LOCAL\n\nLAST")
    expect(rawTextStateToMarkdown(second)).toBe("FIRST\n\nmiddle\n\nLAST")
  } finally {
    room.live.destroy()
  }
})

// Corpo longo com mudanças dispersas: dentro do orçamento de refinamento os
// anchors locais entre os trechos sobrevivem; fora dele o merge ainda vale,
// com o range único do corte por prefixo e sufixo (a representação segura no
// limite), e nada é aplicado pela metade.
function lines(count: number): string {
  return Array.from({ length: count }, (_, i) => `linha${i}\n`).join("")
}

test("mudanças dispersas dentro do orçamento preservam a âncora entre elas", () => {
  const markdown = lines(300)
  const external = Array.from({ length: 300 }, (_, i) =>
    i >= 100 && i < 140 && i % 2 === 0 ? `LINHA${i}\n` : `linha${i}\n`,
  ).join("")
  const room = roomWith(markdown)
  try {
    // Linha 119, intocada, no meio do intervalo [100, 140).
    const anchor = markdown.indexOf("linha119\n") + "linha119".length
    text(room.live).insert(anchor, " OK")
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe(
      external.replace("linha119", "linha119 OK"),
    )
    expect(rawTextStateToMarkdown(merged)).toBe(external)
  } finally {
    room.live.destroy()
  }
})

test("mudanças acima do orçamento de refinamento mergem pelo range único sem divergência viva", () => {
  // Duzentas e cinquenta linhas mudadas: o refinamento passa do orçamento de
  // edições e o merge cai no corte único por prefixo e sufixo. Sem trabalho
  // local na sala, a substituição pelo range único continua exata: a sala fica
  // com o texto externo byte a byte e o checkpoint o projeta.
  const markdown = lines(400)
  const external = Array.from({ length: 400 }, (_, i) =>
    i >= 100 && i < 350 ? `LINHA${i}\n` : `linha${i}\n`,
  ).join("")
  const room = roomWith(markdown)
  try {
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe(external)
    expect(rawTextStateToMarkdown(merged)).toBe(external)
  } finally {
    room.live.destroy()
  }
})

test("três inserções puras do externo entram nos três lugares, na sala e no checkpoint", () => {
  // O flush de um bloco sem delete é uma inserção pura: ele não remove nada.
  // Ler o `blockEnd` zerado produzia um `remove` negativo, e o shift acumulado
  // deslocava todo patch seguinte — a terceira âncora aparecia no fim do
  // texto. O caso é exato nas duas réplicas e no checkpoint.
  const base = "abc|def|ghi|jkl"
  const external = "abc+|def+|ghi+|jkl"
  const room = roomWith(base)
  const replica = new Y.Doc()
  prepareRawTextRoom(replica)
  Y.applyUpdate(replica, room.checkpoint)
  try {
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe(external)
    expect(rawTextStateToMarkdown(merged)).toBe(external)
    Y.applyUpdate(
      replica,
      Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
    )
    expect(rawTextOf(replica)).toBe(external)
  } finally {
    room.live.destroy()
    replica.destroy()
  }
  // O mesmo shape com os separadores precedidos de code point astral: as
  // fronteiras dos patches só-inserção continuam entre code points.
  const astralBase = "a\u{1f600}x|b\u{1f600}y|c\u{1f600}z"
  const astralExternal = "a\u{1f600}x+|b\u{1f600}y+|c\u{1f600}z+"
  const astral = roomWith(astralBase)
  try {
    const merged = mergeRawTextMarkdown(
      astral.live,
      astral.checkpoint,
      astralExternal,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(astral.live)).toBe(astralExternal)
    expect(rawTextStateToMarkdown(merged)).toBe(astralExternal)
  } finally {
    astral.live.destroy()
  }
})

test("âncora separada do externo por mais de 16.384 caracteres fica no lugar", () => {
  // O corpo tem uma região intocada maior que o antigo limite de refinamento
  // entre as duas mudanças externas. O refinamento não é limitado pela largura
  // da região, e sim pelos orçamentos de edição e de trabalho: com duas
  // mudanças, ele divide o delta e a âncora local permanece no offset exato.
  const zebra = "z".repeat(17_000)
  const markdown = `first\n\n${zebra}\n\nmiddle\n\nlast`
  const external = `FIRST\n\n${zebra}\n\nmiddle\n\nLAST`
  const anchor = 17_015 // fim de "middle"
  const expectedRoom = `FIRST\n\n${zebra}\n\nmiddle LOCAL\n\nLAST`
  const room = roomWith(markdown)
  const replica = new Y.Doc()
  prepareRawTextRoom(replica)
  Y.applyUpdate(replica, room.checkpoint)
  try {
    text(room.live).insert(anchor, " LOCAL")
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toBe(expectedRoom)
    expect(rawTextOf(room.live).indexOf(" LOCAL")).toBe(anchor)
    expect(rawTextStateToMarkdown(merged)).toBe(external)
    Y.applyUpdate(
      replica,
      Y.encodeStateAsUpdate(room.live, Y.encodeStateVector(replica)),
    )
    Y.applyUpdate(
      room.live,
      Y.encodeStateAsUpdate(replica, Y.encodeStateVector(room.live)),
    )
    expect(rawTextOf(replica)).toBe(expectedRoom)
  } finally {
    room.live.destroy()
    replica.destroy()
  }
})

test("âncoras em corpo no limite canônico, com repetições, CRLF e code points", () => {
  // As variantes do caso grande: texto com o tamanho exato do limite do
  // domínio, um parágrafo repetido (o sufixo comum é ambíguo), corpo com
  // CRLF, e mudanças externas coladas em pares de surrogatos. Em todas, as
  // duas mudanças externas são pequenas e separadas por uma região grande, e
  // a âncora local tem de ficar no offset que a pessoa escreveu.
  const zebra = "z".repeat(17_000)
  const pad =
    RAW_TEXT_MAX_CHARS - "first\n\n".length - "\n\nmiddle\n\nlast".length
  const cases: Array<{ label: string; markdown: string; external: string }> = [
    {
      label: "limite canônico exato",
      markdown: `first\n\n${"z".repeat(pad)}\n\nmiddle\n\nlast`,
      external: `FIRST\n\n${"z".repeat(pad)}\n\nmiddle\n\nLAST`,
    },
    {
      label: "parágrafo repetido",
      markdown: `first\n\n${zebra}\n\nmiddle\n\nmiddle\n\nlast`,
      external: `FIRST\n\n${zebra}\n\nmiddle\n\nmiddle\n\nLAST`,
    },
    {
      label: "corpo com CRLF",
      markdown: `first\r\n\r\n${zebra}\r\n\r\nmiddle\r\n\r\nlast`,
      external: `FIRST\r\n\r\n${zebra}\r\n\r\nmiddle\r\n\r\nLAST`,
    },
    {
      label: "code points astrais nas bordas",
      markdown: `primeiro\u{1f600}\n\n${zebra}\n\nmeio\n\núltimo\u{1f601}`,
      external: `PRIMEIRO\u{1f600}\n\n${zebra}\n\nmeio\n\nÚLTIMO\u{1f601}`,
    },
  ]
  for (const { label, markdown, external } of cases) {
    expect(markdown.length, label).toBeLessThanOrEqual(RAW_TEXT_MAX_CHARS)
    const anchorWord = label.startsWith("code points") ? "meio" : "middle"
    const anchorAt = markdown.lastIndexOf(anchorWord) + anchorWord.length
    const expectedRoom = `${external.slice(0, anchorAt)} LOCAL${external.slice(anchorAt)}`
    const room = roomWith(markdown)
    try {
      text(room.live).insert(anchorAt, " LOCAL")
      const merged = mergeRawTextMarkdown(
        room.live,
        room.checkpoint,
        external,
        SERVER_ORIGIN,
      )
      expect(merged, label).not.toBe(false)
      if (merged === false) continue
      expect(rawTextOf(room.live), label).toBe(expectedRoom)
      expect(rawTextStateToMarkdown(merged), label).toBe(external)
    } finally {
      room.live.destroy()
    }
  }
})

test("orçamento esgotado com divergência viva recusa sem tocar na sala", () => {
  // Duzentas e cinquenta linhas mudadas passam do orçamento de edições, e
  // agora há trabalho local na sala: aplicar o range único desplazaria a
  // edição. A recusa é explícita (false), nenhum bytes da sala muda, o
  // checkpoint do chamador segue o antigo, e repetir a recusa não acumula
  // efeito. Uma escrita externa honesta posterior, dentro do orçamento, ainda
  // mergeia com o trabalho local preservado.
  const markdown = lines(400)
  const external = Array.from({ length: 400 }, (_, i) =>
    i >= 100 && i < 350 ? `LINHA${i}\n` : `linha${i}\n`,
  ).join("")
  const room = roomWith(markdown)
  try {
    const anchor = markdown.indexOf("linha119\n") + "linha119".length
    text(room.live).insert(anchor, " OK")
    const bytesBefore = Y.encodeStateAsUpdate(room.live)
    const expectedRoom = `${markdown.slice(0, anchor)} OK${markdown.slice(anchor)}`
    expect(
      mergeRawTextMarkdown(room.live, room.checkpoint, external, SERVER_ORIGIN),
    ).toBe(false)
    expect(rawTextOf(room.live)).toBe(expectedRoom)
    expect(Y.encodeStateAsUpdate(room.live)).toEqual(bytesBefore)
    expect(
      mergeRawTextMarkdown(room.live, room.checkpoint, external, SERVER_ORIGIN),
    ).toBe(false)
    expect(Y.encodeStateAsUpdate(room.live)).toEqual(bytesBefore)
    // A sala não ficou inutilizada: uma escrita dentro do orçamento mergeia
    // normalmente por cima do checkpoint que nunca mudou.
    const fine = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      `${markdown}FIM`,
      SERVER_ORIGIN,
    )
    expect(fine).not.toBe(false)
    if (fine === false) return
    expect(rawTextOf(room.live)).toContain("linha119 OK")
    expect(rawTextOf(room.live)).toContain("FIM")
    expect(rawTextStateToMarkdown(fine)).toBe(`${markdown}FIM`)
  } finally {
    room.live.destroy()
  }
})

test("reescrita total no limite canônico com divergência recusa com custo limitado", () => {
  // Hostil admissível: o texto externo cabe no domínio, mas reescreve tudo e
  // passa de longe os orçamentos do refinamento. Com divergência viva a
  // recusa vem sem aplicar o range grosseiro, e o custo da recusa é limitado
  // pelos orçamentos de passo, não pelo número real de edições.
  const markdown = "a".repeat(RAW_TEXT_MAX_CHARS)
  const external = "b".repeat(RAW_TEXT_MAX_CHARS)
  const room = roomWith(markdown)
  try {
    text(room.live).insert(0, " OK")
    const bytesBefore = Y.encodeStateAsUpdate(room.live)
    const started = process.hrtime.bigint()
    expect(
      mergeRawTextMarkdown(room.live, room.checkpoint, external, SERVER_ORIGIN),
    ).toBe(false)
    const micros = Number(process.hrtime.bigint() - started) / 1000
    expect(Y.encodeStateAsUpdate(room.live)).toEqual(bytesBefore)
    // O orçamento de trabalho encerra a busca muito antes de ela crescer com
    // o documento: a recusa de um corpo de 200 mil caracteres custa menos de
    // dois segundos de busca no nó de teste.
    expect(micros).toBeLessThan(2_000_000)
  } finally {
    room.live.destroy()
  }
})

test("região além do limite de refinamento merge pelo range único no corpo longo", () => {
  // Corpo de 86 mil caracteres com a primeira e a última linha mudadas: o
  // intervalo entre elas passa do limite de refinamento, e o resultado é o
  // range único — merge válido, checkpoint exato, nada pela metade. Como no
  // caso acima, a âncora local sobrevive ao tombstone da base e o texto
  // externo aparece inteiro, sem duplicação.
  const markdown = `${lines(2000)}`.replace("linha0\n", "LINHA0\n")
  const external = `${markdown.replace("linha0\n", "")}linha1999 LINHA-FIM\n`
  const room = roomWith(markdown)
  try {
    const anchor = markdown.indexOf("linha1000\n") + "linha1000".length
    text(room.live).insert(anchor, " OK")
    const merged = mergeRawTextMarkdown(
      room.live,
      room.checkpoint,
      external,
      SERVER_ORIGIN,
    )
    expect(merged).not.toBe(false)
    if (merged === false) return
    expect(rawTextOf(room.live)).toContain(" OK")
    expect(rawTextOf(room.live).replace(" OK", "")).toBe(external)
    expect(rawTextStateToMarkdown(merged)).toBe(external)
  } finally {
    room.live.destroy()
  }
})
