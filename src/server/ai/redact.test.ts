import { describe, expect, test } from "vitest"
import {
  createAiSecretStreamRedactor,
  redactAiSecrets,
  redactForAudit,
  sanitizeDiagnosticText,
  sanitizeSseModel,
  truncateForAudit,
} from "./redact"

describe("audit redaction", () => {
  test("redacts URLs and secrets recursively without changing ordinary text", () => {
    const value = {
      details: [
        "Authorization: Bearer abc.def-123",
        "provider sk-live123 and credential egk_123456",
        "key=0123456789abcdef password:0123456789abcdef",
        "See https://example.test/run?token=private-value&view=full",
        "Ordinary project notes stay as written.",
      ],
      normal: "short token=abc and key:tiny values are not secrets",
    }

    expect(redactForAudit(value)).toEqual({
      details: [
        "Authorization: Bearer [redacted]",
        "provider [redacted] and credential [redacted]",
        "key=[redacted] password:[redacted]",
        "See https://example.test/run?token=REDACTED&view=full",
        "Ordinary project notes stay as written.",
      ],
      normal: "short token=abc and key:tiny values are not secrets",
    })
  })

  test("masks only the Bearer token and preserves the sentence suffix", () => {
    // Mutation captured: allowing ordinary spaces inside a Bearer token consumes the sentence suffix.
    const value = [
      "Send a Bearer token in the Authorization header.",
      "The bearer of bad news arrived yesterday.",
      "Use Bearer tokens for this API.",
    ].join("\n")

    expect(redactForAudit(value)).toBe(
      [
        "Send a Bearer [redacted] in the Authorization header.",
        "The Bearer [redacted] bad news arrived yesterday.",
        "Use Bearer [redacted] for this API.",
      ].join("\n"),
    )
  })

  test("redacts seven-character Bearer tokens after ASCII whitespace", () => {
    // Mutation captured: restoring the eight-character minimum leaves short credentials visible.
    for (const separator of ["\t", "\n", "\r", "\v", "\f"]) {
      expect(redactForAudit(`Bearer${separator}abc1234`)).toBe(
        "Bearer [redacted]",
      )

      const url = `See https://audit.example/run?note=Bearer${separator}abc1234`
      const result = redactForAudit(url)
      expect(result).not.toContain("abc1234")
    }

    const encodedUrl =
      "See https://audit.example/run?note=Bearer%20abc1234&view=full"
    expect(redactForAudit(encodedUrl)).not.toContain("abc1234")
  })

  test("preserves whitespace and Markdown after the masked Bearer token", () => {
    // Mutation captured: allowing trailing controls in the token match eats the next word or heading break.
    const value = [
      "Bearer abc1234\nfor this API",
      "Bearer abc1234\r\nfor this API",
      "Bearer abc1234\tfor this API",
      "Authorization: Bearer abcdefghijkl\n# NextHeading\n\nParagraph stays.",
    ].join("\n")
    const expected = [
      "Bearer [redacted]\nfor this API",
      "Bearer [redacted]\r\nfor this API",
      "Bearer [redacted]\tfor this API",
      "Authorization: Bearer [redacted]\n# NextHeading\n\nParagraph stays.",
    ].join("\n")

    expect(redactForAudit(value)).toBe(expected)
  })

  test("preserves prose punctuation after a control-split Bearer token", () => {
    const value = [
      "Bearer abc1234\nDocumentation. follows",
      "Bearer abc1234\r\nDocumentation. follows",
      "Bearer abc1234\tDocumentation. follows",
    ].join("\n")
    const expected = [
      "Bearer [redacted]\nDocumentation. follows",
      "Bearer [redacted]\r\nDocumentation. follows",
      "Bearer [redacted]\tDocumentation. follows",
    ].join("\n")

    expect(redactForAudit(value)).toBe(expected)
  })

  test("redacts an encoded Bearer credential from URL values", () => {
    let encoded = "Bearer\ta\tsyntheticcredential123"
    for (let index = 0; index < 5; index += 1) {
      encoded = encodeURIComponent(encoded)
    }
    const result = redactForAudit(
      `See https://example.test/run?note=${encoded}`,
    )

    expect(result).toBe("See https://example.test/run?note=REDACTED")
    expect(result).not.toContain("syntheticcredential123")
  })

  test("redacts mixed-case Bearer credentials at zero, one, and five encodings", () => {
    // Mutation captured: case-sensitive or shallow inspection exposes an audit credential.
    for (const prefix of ["bearer", "BEARER", "BeArEr"]) {
      for (const depth of [0, 1, 5]) {
        let encoded = `${prefix}\tsyntheticcredential123`
        for (let index = 0; index < depth; index += 1) {
          encoded = encodeURIComponent(encoded)
        }
        const result = redactForAudit(
          `See https://example.test/run?note=${encoded}`,
        )
        expect(result).toMatch(
          /See https:\/\/example\.test\/run\?note=(?:REDACTED|Bearer \[redacted\]|\[redacted\])$/,
        )
        expect(result).not.toContain("syntheticcredential123")
      }
    }
  })

  test("redacts raw and encoded whitespace inside Bearer before URL matching", () => {
    // Mutation captured: matching URLs before cleaning whitespace truncates split Bearer credentials.
    const controls = ["\t", "\n", "\r", "\v", "\f"]
    const prefixes = ["bearer", "BEARER", "BeArEr"]
    for (const control of controls) {
      for (let split = 1; split < "Bearer".length; split += 1) {
        for (const prefix of prefixes) {
          for (const internalSeparator of [control, " "]) {
            for (const separator of [" ", ...controls]) {
              const credential =
                prefix.slice(0, split) +
                internalSeparator +
                prefix.slice(split) +
                separator +
                "syntheticcredential123"
              for (const depth of [0, 1, 5]) {
                let encoded = credential
                for (let index = 0; index < depth; index += 1) {
                  encoded = encodeURIComponent(encoded)
                }
                const result = redactForAudit(
                  `See https://audit.example/run?note=${encoded}`,
                )
                expect(result).not.toContain("syntheticcredential123")
                expect(result).toMatch(/REDACTED|\[redacted\]/)
              }
            }
          }
        }
      }
    }
  })

  test("redacts control-split Bearer letters, separators, and token prefixes", () => {
    // Mutation captured: skipping control-aware pre-redaction leaks credentials before URL matching.
    const controls = ["\t", "\n", "\r", "\v", "\f", "\u0000", "\u007f"]
    const prefixes = ["bearer", "BEARER", "BeArEr"]
    for (const control of controls) {
      for (const prefix of prefixes) {
        for (
          let bearerSplit = 1;
          bearerSplit < prefix.length;
          bearerSplit += 1
        ) {
          for (let tokenSplit = 1; tokenSplit <= 7; tokenSplit += 1) {
            const token = `${"a".repeat(tokenSplit) + control}syntheticcredential123`
            const credential =
              prefix.slice(0, bearerSplit) +
              control +
              prefix.slice(bearerSplit) +
              control +
              token
            for (const depth of [0, 1, 5]) {
              let encoded = credential
              for (let index = 0; index < depth; index += 1) {
                encoded = encodeURIComponent(encoded)
              }
              const result = redactForAudit(
                `See https://audit.example/run?note=${encoded}`,
              )
              expect(result).not.toContain("syntheticcredential123")
              expect(result).toMatch(/REDACTED|\[redacted\]/)
            }
          }
        }
      }
    }
  })

  test("preserves benign Markdown whitespace and control characters", () => {
    // Mutation captured: globally stripping controls damages stored Markdown and ordinary text.
    const values = [
      `# Big\n\n${"lorem ipsum ".repeat(3_000)}`,
      "# Windows\r\n\t- indented item\r\n",
      "ordinary\u0000 text\u007f stays unchanged",
    ]
    for (const value of values) {
      expect(redactForAudit(value)).toBe(value)
    }
  })

  test("preserves object structure and cycles while sanitizing values", () => {
    const input: { note: string; self?: unknown } = {
      note: "Authorization: Bearer syntheticcredential123",
    }
    input.self = input
    const expected: { note: string; self?: unknown } = {
      note: "Authorization: Bearer [redacted]",
    }
    expected.self = expected

    expect(redactForAudit(input)).toEqual(expected)
  })

  test("truncates JSON within the limit and appends the marker", () => {
    const result = truncateForAudit("abcdefghijklmnopqrstuvwxyz", 20)

    expect(result.length).toBe(20)
    expect(result).toMatch(/^abcdefgh…\[truncated\]$/)
    expect(truncateForAudit("short", 20)).toBe("short")
  })
})

describe("exact configured-secret redaction", () => {
  const KEY = "opaque-gateway-key-12345"

  test("redacts a whole key and leaves the surrounding text alone", () => {
    expect(redactAiSecrets(`answer ${KEY} end`, [KEY])).toBe(
      "answer [redacted] end",
    )
    expect(redactAiSecrets("no secret here", [KEY])).toBe("no secret here")
  })

  test("redacts two distinct keys in one text", () => {
    const other = "legacy-secret-value-999"
    expect(redactAiSecrets(`a ${KEY} b ${other} c`, [KEY, other])).toBe(
      "a [redacted] b [redacted] c",
    )
  })

  test("does not redact a key shorter than eight characters", () => {
    expect(redactAiSecrets("x ab12cd3", ["ab12cd3"])).toBe("x ab12cd3")
  })

  test("skips the redaction entirely when no key is configured", () => {
    expect(redactAiSecrets("x opaque-gateway-key-12345", [])).toBe(
      "x opaque-gateway-key-12345",
    )
  })

  test("redacts a key split across two chunks without leaking it", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    const first = redactor.push("preface ")
    const second = redactor.push(KEY.slice(0, 12))
    const third = redactor.push(`${KEY.slice(12)} tail`)
    const flushed = redactor.flush()
    const clientText = first + second + third + flushed

    expect(flushed).toBe("[redacted] tail")
    expect(clientText).not.toContain(KEY)
    expect(clientText).not.toContain(KEY.slice(0, 2))
    expect(clientText).toContain("[redacted] tail")
  })

  test("redacts a key split across many small chunks", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    const halves = [
      "preface ",
      KEY.slice(0, 5),
      KEY.slice(5, 10),
      KEY.slice(10),
      " tail",
    ]
    const out =
      halves.map((part) => redactor.push(part)).join("") + redactor.flush()
    expect(out).not.toContain(KEY)
    expect(out).not.toContain(KEY.slice(0, 2))
    expect(out).toContain("[redacted] tail")
  })

  test("redacts ordinary text unchanged as it streams", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    const out =
      redactor.push("hello") +
      redactor.push(" world") +
      redactor.push(" from the assistant") +
      redactor.flush()
    expect(out).toBe("hello world from the assistant")
  })

  test("redacts a whole key already present in the first delta", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    const emitted = redactor.push(`answer ${KEY} end`) + redactor.flush()
    expect(emitted).not.toContain(KEY)
    expect(emitted).toContain("[redacted]")
  })
})

describe("SSE model cap", () => {
  test("caps the model at 200 characters", () => {
    const model = `x${"y".repeat(10_000)}`
    const capped = sanitizeSseModel(model, [])
    expect(capped.length).toBeLessThanOrEqual(200)
    expect(capped).not.toContain("y".repeat(200))
  })

  test("strips the key before capping the model", () => {
    const key = "opaque-gateway-key-12345"
    const capped = sanitizeSseModel(`${key} ${"z".repeat(10_000)}`, [key])
    expect(capped).not.toContain(key)
    expect(capped).toContain("[redacted]")
    expect(capped.length).toBeLessThanOrEqual(200)
  })
})

describe("diagnostic argument sanitizer", () => {
  test("escapes CR and LF", () => {
    expect(sanitizeDiagnosticText("line one\r\nline two\nline three")).toBe(
      "line one\\r\\nline two\\nline three",
    )
  })

  test("caps the argument at 2,000 characters", () => {
    const message = `before\n${"x".repeat(20_000)}`
    const sanitized = sanitizeDiagnosticText(message)
    expect(sanitized.length).toBeLessThanOrEqual(2_000)
    expect(sanitized).not.toContain("\r")
    expect(sanitized).not.toContain("\n")
  })
})

describe("stream release at the end of the stream", () => {
  const KEY = "opaque-gateway-key-12345"

  test("a clean end releases ordinary text ending in a short key prefix", () => {
    // The innocent-suffix regression: a legitimate tail that is also a key
    // prefix shorter than a sensitive fragment (five characters) must go out
    // as the text it is, not as `[redacted]`.
    for (const suffix of ["stop", "opa", "opaq"]) {
      const redactor = createAiSecretStreamRedactor([KEY])
      const text = `the plan is set ${suffix}`
      const emitted = redactor.push(text) + redactor.flushAtCleanEnd()
      expect(emitted).toBe(text)
      expect(emitted).not.toContain("[redacted]")
    }
  })

  test("a clean end keeps a five-character or longer key prefix redacted", () => {
    for (const suffix of ["opaqu", "opaque", "opaque-gate"]) {
      const redactor = createAiSecretStreamRedactor([KEY])
      const emitted =
        redactor.push(`the plan is set ${suffix}`) + redactor.flushAtCleanEnd()
      expect(emitted).toBe("the plan is set [redacted]")
    }
  })

  test("a clean end redacts a whole key that lands on the tail", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    const emitted =
      redactor.push(`the plan is ${KEY}`) + redactor.flushAtCleanEnd()
    expect(emitted).toBe("the plan is [redacted]")
  })

  test("masks every configured key when two keys share an initial prefix", () => {
    const keys = ["fixture-long-key-value", "final-key"]
    for (const key of keys) {
      const clean = createAiSecretStreamRedactor(keys)
      const interrupted = createAiSecretStreamRedactor(keys)
      expect(clean.push(`answer ${key}`) + clean.flushAtCleanEnd()).toBe(
        "answer [redacted]",
      )
      expect(interrupted.push(`answer ${key}`) + interrupted.flush()).toBe(
        "answer [redacted]",
      )
    }
  })

  test("masks the entire span of overlapping configured keys", () => {
    const redactor = createAiSecretStreamRedactor([
      "fixture-one-shared",
      "shared-fixture-two",
    ])
    const output =
      redactor.push("answer fixture-one-shared-fixture-two") +
      redactor.flushAtCleanEnd()
    expect(output).toBe("answer [redacted]")
  })

  test("the conservative flush keeps masking every key-prefix run", () => {
    // Error and cancel paths keep the conservative release: even a two-
    // character run that an ordinary sentence would explain stays masked,
    // because a stream that did not end cleanly may have cut the key there.
    const redactor = createAiSecretStreamRedactor([KEY])
    const emitted = redactor.push("the plan is set stop") + redactor.flush()
    expect(emitted).toBe("the plan is set st[redacted]")
  })

  test("a boundary keeps the prefix in the state and a clean end releases it", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    expect(redactor.push("the plan is set op")).toBe("")
    expect(redactor.flushForBoundary()).toBe("the plan is set ")
    expect(redactor.hasPending()).toBe(true)
    // The stream ends cleanly with the run still under the sensitive size:
    // the kept tail is ordinary text again.
    expect(redactor.flushAtCleanEnd()).toBe("op")
  })

  test("a continuation of the same stream resolves a kept prefix as redacted", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    expect(redactor.push("the plan is set op")).toBe("")
    const boundary = redactor.flushForBoundary()
    const rest =
      redactor.push("aque-gateway-key-12345!") + redactor.flushAtCleanEnd()
    const clientText = boundary + rest
    expect(clientText).toBe("the plan is set [redacted]!")
    expect(clientText).not.toContain(KEY.slice(0, 5))
  })
})

describe("split-key tail regressions", () => {
  const KEY = "opaque-gateway-key-12345"
  const OTHER = "legacy-secret-value-999"

  test("redacts a key started by a single character at the end of a delta", () => {
    const redactor = createAiSecretStreamRedactor([KEY, OTHER])
    const emitted =
      redactor.push(`a ${KEY.slice(0, 1)}`) +
      redactor.push(`${KEY.slice(1)} b ${KEY} ${OTHER}`) +
      redactor.flush()

    expect(emitted).not.toContain(KEY)
    expect(emitted).not.toContain(KEY.slice(0, 2))
    expect(emitted).toContain("[redacted]")
  })

  test("redacts a key sent character by character", () => {
    const redactor = createAiSecretStreamRedactor([KEY])
    const emitted =
      [...KEY].map((character) => redactor.push(character)).join("") +
      redactor.flush()

    expect(emitted).not.toContain(KEY)
    expect(emitted).not.toContain(KEY.slice(0, 2))
    expect(emitted).toContain("[redacted]")
  })
})
