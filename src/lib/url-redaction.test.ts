import { describe, expect, test } from "vitest"
import { ExternalUrlError, normalizeExternalUrl } from "./url-redaction"

function encodeAtDepth(value: string, depth: number): string {
  let encoded = value
  for (let index = 0; index < depth; index += 1) {
    encoded = encodeURIComponent(encoded)
  }
  return encoded
}

describe("normalizeExternalUrl", () => {
  test("trims surrounding whitespace and preserves an ordinary URL", () => {
    // Mutation captured: skipping trim preserves surrounding whitespace in output.
    expect(
      normalizeExternalUrl("  https://github.com/o/r/pull/12?tab=files  "),
    ).toBe("https://github.com/o/r/pull/12?tab=files")
  })

  test("preserves original Bearer casing in benign paths, hosts, and queries", () => {
    // Mutation captured: canonicalizing benign Bearer spelling changes persisted URLs.
    const urls = [
      "https://example.com/docs/BEARER",
      "https://example.com/docs/bearer",
      "https://example.com/docs/BEARERTOKEN",
      "https://example.com/BEARERS",
      "https://bearer.example/docs",
      "https://x.io/?q=bearer+of+words",
      "https://x.io/?q=BEARER",
      "https://github.com/o/r/pull/12?tab=files",
    ]
    for (const url of urls) {
      expect(normalizeExternalUrl(url), url).toBe(url)
    }
  })

  test("redacts sensitive query values and preserves other parameters", () => {
    // Mutation captured: removing a sensitive-name pattern exposes its value.
    expect(normalizeExternalUrl("https://x.io/a?id=1&access_token=abc#k")).toBe(
      "https://x.io/a?id=1&access_token=REDACTED#k",
    )

    const input =
      "https://x.io/?id=1&access_token=abc&X-Amz-Signature=s&X-Amz-Credential=c&X-Amz-Date=d&Password=p&password=q&token"
    const result = normalizeExternalUrl(input)

    expect(result).toBe(
      "https://x.io/?id=1&access_token=REDACTED&X-Amz-Signature=REDACTED&X-Amz-Credential=REDACTED&X-Amz-Date=d&Password=REDACTED&password=REDACTED&token",
    )
    expect(result).not.toContain("abc")
  })

  test("redacts sensitive fragment values and leaves an anchor unchanged", () => {
    // Mutation captured: omitting fragment handling leaves access_token exposed.
    expect(normalizeExternalUrl("https://x.io/cb#access_token=t&state=s")).toBe(
      "https://x.io/cb#access_token=REDACTED&state=s",
    )
    expect(normalizeExternalUrl("https://x.io/cb#k")).toBe("https://x.io/cb#k")
  })

  test("matches complete sensitive name tokens after NFKC and bounded decoding", () => {
    // Mutation captured: substring matching masks benign author and keyword filters.
    const sensitiveNames = [
      "access_token",
      "apiKey",
      "APIKey",
      "APIToken",
      "HMACSignature",
      "X-Amz-Signature",
      "client_secret",
      "auth",
      "authorization",
      "password",
      "passwd",
      "token",
      "secret",
      "credential",
      "signature",
      "sig",
      "key",
      "session",
      "code",
      "pwd",
      "%EF%BD%94oken",
      "%2574oken",
      "to%09ken",
    ]
    for (const name of sensitiveNames) {
      const output = normalizeExternalUrl(
        `https://x.io/?${name}=private-marker`,
      )
      expect(output, name).toBe(`https://x.io/?${name}=REDACTED`)
    }

    const benignNames = [
      "author",
      "assignee",
      "keyword",
      "designId",
      "monkey",
      "tab",
      "sort",
    ]
    for (const name of benignNames) {
      expect(
        normalizeExternalUrl(`https://x.io/?${name}=ordinary-value`),
        name,
      ).toBe(`https://x.io/?${name}=ordinary-value`)
    }
  })

  test("redacts one and two times encoded nested URLs and preserves redirects", () => {
    // Mutation captured: omitting nested decoding leaves the inner access token persisted.
    const nested =
      "https://nested.example/path?access_token=nested-private-marker&view=full"
    const once = encodeURIComponent(nested)
    const twice = encodeURIComponent(once)

    const cases: Array<{ depth: number; encoded: string }> = [
      { depth: 1, encoded: once },
      { depth: 2, encoded: twice },
    ]
    for (const { encoded, depth } of cases) {
      const output = normalizeExternalUrl(
        `https://outer.example/?redirect=${encoded}`,
      )
      expect(output).not.toContain("nested-private-marker")
      const expectedNested =
        "https://nested.example/path?access_token=REDACTED&view=full"
      expect(decodeURIComponent(output.split("redirect=")[1] ?? "")).toBe(
        depth === 1 ? expectedNested : encodeURIComponent(expectedNested),
      )
      expect(new URL(output).searchParams.get("redirect")).toBe(
        depth === 1 ? expectedNested : encodeURIComponent(expectedNested),
      )
    }

    const rawNested = normalizeExternalUrl(
      "https://outer.example/?redirect=https://nested.example/?token=raw-private-marker",
    )
    expect(rawNested).not.toContain("raw-private-marker")
    expect(rawNested).toContain("token=REDACTED")
    expect(new URL(rawNested).searchParams.get("redirect")).toContain(
      "token=REDACTED",
    )

    for (const depth of [3, 4, 5]) {
      let overEncoded = nested
      for (let index = 0; index < depth; index += 1) {
        overEncoded = encodeURIComponent(overEncoded)
      }
      expect(() =>
        normalizeExternalUrl(`https://outer.example/?redirect=${overEncoded}`),
      ).toThrow(ExternalUrlError)
      expect(() =>
        normalizeExternalUrl(`https://outer.example/#redirect=${overEncoded}`),
      ).toThrow(ExternalUrlError)
    }
    expect(normalizeExternalUrl("https://x.io/path?view=full#section")).toBe(
      "https://x.io/path?view=full#section",
    )
    expect(normalizeExternalUrl("https://x.io/?note=ordinary-text")).toBe(
      "https://x.io/?note=ordinary-text",
    )
  })

  test("normalizes leading whitespace in redirects through two encodings without rejecting prefixes", () => {
    // Mutation captured: failing to trim decoded URL candidates leaves a nested URL with leading whitespace.
    for (const depth of [0, 1, 2]) {
      const nested = "  https://nested.example/review?view=full"
      const encoded = depth === 0 ? nested : encodeURIComponent(nested)
      const value = depth === 2 ? encodeURIComponent(encoded) : encoded
      const output = normalizeExternalUrl(
        `https://outer.example/?redirect=${value}`,
      )
      expect(new URL(output).searchParams.get("redirect")).toBe(
        depth === 0
          ? "https://nested.example/review?view=full"
          : depth === 1
            ? "https://nested.example/review?view=full"
            : encodeURIComponent("https://nested.example/review?view=full"),
      )
    }

    expect(
      normalizeExternalUrl(
        "https://outer.example/?note=xhttps://example.test/path",
      ),
    ).toBe("https://outer.example/?note=xhttps://example.test/path")
  })

  test("rejects nested URLs whose leading whitespace appears after three to five encodings", () => {
    // Mutation captured: reducing nested URL scanning to two decodes persists a hidden redirect.
    for (const depth of [3, 4, 5]) {
      const encoded = encodeURIComponent(
        "  https://nested.example/review?view=full",
      )
      let value = encoded
      for (let index = 1; index < depth; index += 1) {
        value = encodeURIComponent(value)
      }
      for (const location of ["query", "fragment"]) {
        const input =
          location === "query"
            ? `https://outer.example/?redirect=${value}`
            : `https://outer.example/#redirect=${value}`
        expect(() => normalizeExternalUrl(input), input).toThrow(
          ExternalUrlError,
        )
      }
    }
  })

  test("supports semicolon parameters and masks decoded high-confidence credentials", () => {
    // Mutation captured: dropping credential signature checks stores provider tokens.
    const output = normalizeExternalUrl(
      "https://x.io/?view=full;token=semicolon-marker&note=ghp_1234567890abcdef&other=github_pat_1234567890abcdef&k=sk-live1234567890&b=Bearer%20syntheticcredential123&jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
    )
    expect(output).toBe(
      "https://x.io/?view=full&token=REDACTED&note=REDACTED&other=REDACTED&k=REDACTED&b=REDACTED&jwt=REDACTED",
    )
  })

  test("detects encoded Bearer separators before removing controls", () => {
    const separators = ["%09", "%0A", "%0D", "%0B"]
    for (const prefix of ["bearer", "BEARER", "BeArEr"]) {
      for (const separator of separators) {
        for (const depth of [1, 2, 3, 4, 5]) {
          let encoded = `${prefix}${separator}syntheticcredential123`
          for (let index = 1; index < depth; index += 1) {
            encoded = encodeURIComponent(encoded)
          }

          expect(
            normalizeExternalUrl(`https://x.io/?note=${encoded}`),
            `${prefix} ${separator} depth ${depth} query value`,
          ).toBe("https://x.io/?note=REDACTED")
          expect(
            normalizeExternalUrl(`https://x.io/#note=${encoded}`),
            `${prefix} ${separator} depth ${depth} fragment value`,
          ).toBe("https://x.io/#note=REDACTED")

          for (const input of [
            `https://x.io/?${encoded}=private-marker`,
            `https://x.io/?${encoded}`,
            `https://x.io/path/${encoded}`,
          ]) {
            expect(() => normalizeExternalUrl(input), input).toThrow(
              ExternalUrlError,
            )
          }
        }
      }
    }

    expect(
      normalizeExternalUrl(
        "https://x.io/?note=Bearer%20syntheticcredential123&other=Bearer+syntheticcredential123",
      ),
    ).toBe("https://x.io/?note=REDACTED&other=REDACTED")
    expect(() =>
      normalizeExternalUrl("https://x.io/#Bearer%0Asyntheticcredential123"),
    ).toThrow(ExternalUrlError)
  })

  test("preserves a Bearer separator while removing controls inside short token prefixes", () => {
    // Mutation captured: stripping every control before preserving the Bearer separator leaves a reconstructible token.
    const controls = ["\t", "\n", "\r", "\v", "\f", "\u0000", "\u007f"]
    for (const control of controls) {
      for (let split = 1; split <= 7; split += 1) {
        const credential = `Bearer${control}${"a".repeat(split)}${control}${"b".repeat(16)}`
        for (const depth of [0, 1, 5]) {
          const encoded = encodeAtDepth(credential, depth)
          expect(
            normalizeExternalUrl(`https://x.io/?note=${encoded}`),
            `control ${control.charCodeAt(0)} split ${split} depth ${depth} query value`,
          ).toBe("https://x.io/?note=REDACTED")
          expect(
            normalizeExternalUrl(`https://x.io/#note=${encoded}`),
            `control ${control.charCodeAt(0)} split ${split} depth ${depth} fragment value`,
          ).toBe("https://x.io/#note=REDACTED")

          for (const input of [
            `https://x.io/?${encoded}=private-marker`,
            `https://x.io/?${encoded}`,
            `https://x.io/cb#${encoded}=private-marker`,
            `https://x.io/cb#${encoded}`,
            `https://x.io/path/${encoded}`,
          ]) {
            expect(
              () => normalizeExternalUrl(input),
              `control ${control.charCodeAt(0)} split ${split} depth ${depth}: ${input}`,
            ).toThrow(ExternalUrlError)
          }
        }
      }
    }
  })

  // The exhaustive Bearer matrix (8 controls x 5 splits x 3 prefixes x 9
  // separators x 3 depths = 3240 combinations, 7 assertions each) used to
  // run in a single case: ~1.6 s alone and 5-9 s under full-suite load,
  // which can hit vitest's 5 s timeout. One case per control keeps every
  // combination and assertion while staying well below the timeout.
  const bearerControls = [" ", "\t", "\n", "\r", "\v", "\f", "\u0000", "\u007f"]
  const bearerPrefixes = ["bearer", "BEARER", "BeArEr"]
  const bearerSeparators = [" ", ...bearerControls]
  const bearerControlLabel = (control: string): string =>
    `U+${control.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`

  test.each(
    bearerControls.map((control) => ({
      control,
      label: bearerControlLabel(control),
    })),
  )(
    "redacts Bearer credentials with control $label and whitespace separators inside the word",
    ({ control }) => {
      // Mutation captured: requiring contiguous Bearer letters and ordinary separators persists split credentials.
      let combinations = 0
      for (let split = 1; split < "Bearer".length; split += 1) {
        for (const prefix of bearerPrefixes) {
          for (const separator of bearerSeparators) {
            const credential =
              prefix.slice(0, split) +
              control +
              prefix.slice(split) +
              separator +
              "syntheticcredential123"
            for (const depth of [0, 1, 5]) {
              combinations += 1
              const encoded = encodeAtDepth(credential, depth)
              const context = `${prefix} internal=${control.charCodeAt(0)} separator=${separator.charCodeAt(0)} split=${split} depth=${depth}`
              expect(
                normalizeExternalUrl(`https://x.io/?note=${encoded}`),
                `${context} query value`,
              ).toBe("https://x.io/?note=REDACTED")
              expect(
                normalizeExternalUrl(`https://x.io/#note=${encoded}`),
                `${context} fragment value`,
              ).toBe("https://x.io/#note=REDACTED")

              for (const input of [
                `https://x.io/?${encoded}=private-marker`,
                `https://x.io/?${encoded}`,
                `https://x.io/cb#${encoded}=private-marker`,
                `https://x.io/cb#${encoded}`,
                `https://x.io/path/${encoded}`,
              ]) {
                expect(() => normalizeExternalUrl(input), context).toThrow(
                  ExternalUrlError,
                )
              }
            }
          }
        }
      }
      // The per-control slice of the original matrix: 5 splits x 3 prefixes
      // x 9 separators x 3 depths; the eight cases cover all 3240 combinations.
      expect(combinations).toBe(5 * 3 * 9 * 3)
    },
  )

  test("retains control-stripped ghp detection, benign text, and malformed escapes", () => {
    expect(
      normalizeExternalUrl(
        "https://x.io/?note=ghp_1234567890abcdef&ordinary=author+keyword&bad=%ZZ",
      ),
    ).toBe("https://x.io/?note=REDACTED&ordinary=author+keyword&bad=%ZZ")
    expect(
      normalizeExternalUrl("https://x.io/?note=gh%09p_1234567890abcdef"),
    ).toBe("https://x.io/?note=REDACTED")

    for (const separator of ["\t", "\n", "\r", "\v", "\f"]) {
      expect(
        normalizeExternalUrl(
          `https://x.io/?note=Bearer${separator}syntheticcredential123`,
        ),
      ).toBe("https://x.io/?note=REDACTED")
      expect(() =>
        normalizeExternalUrl(
          `https://x.io/path/Bearer${separator}syntheticcredential123`,
        ),
      ).toThrow(ExternalUrlError)
    }
  })

  test("rejects high-confidence credentials in paths and loose fragments", () => {
    // Mutation captured: accepting suspicious paths stores credential-like URL components.
    for (const input of [
      "https://x.io/path/ghp_1234567890abcdef",
      "https://x.io/path/%2567hp_1234567890abcdef",
      "https://x.io/path/%252567hp_1234567890abcdef",
      "https://x.io/cb#Bearer%20syntheticcredential123",
      "https://x.io/cb#eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
    ]) {
      expect(() => normalizeExternalUrl(input), input).toThrow(ExternalUrlError)
    }
  })

  test("rejects high-confidence credential parameter names and flags", () => {
    for (const input of [
      "https://x.io/?ghp_1234567890abcdef=value",
      "https://x.io/?ghp_1234567890abcdef",
      "https://x.io/cb#ghp_1234567890abcdef=value",
      "https://x.io/cb#ghp_1234567890abcdef",
    ]) {
      expect(() => normalizeExternalUrl(input), input).toThrow(ExternalUrlError)
    }
  })

  test("rejects encoded credential signatures in query names, flags, and paths through five decodes", () => {
    // Mutation captured: lowering signature decoding or retaining controls inside a token persists a credential marker.
    for (const depth of [3, 4, 5]) {
      const token = "ghp_1234567890abcdef"
      const encodedToken = encodeAtDepth(`${token}\t`, depth)
      const controlledToken = encodeAtDepth("gh\tp_1234567890abcdef", depth)
      const maskedValue = normalizeExternalUrl(
        `https://x.io/?note=${encodedToken}`,
      )
      expect(maskedValue).toBe("https://x.io/?note=REDACTED")
      expect(normalizeExternalUrl(`https://x.io/#note=${encodedToken}`)).toBe(
        "https://x.io/#note=REDACTED",
      )

      for (const input of [
        `https://x.io/?${encodedToken}=private-marker`,
        `https://x.io/?${encodedToken}`,
        `https://x.io/path/${encodedToken}`,
        `https://x.io/path/${controlledToken}`,
      ]) {
        expect(() => normalizeExternalUrl(input), input).toThrow(
          ExternalUrlError,
        )
      }
    }

    expect(
      normalizeExternalUrl(
        "https://x.io/?author=alice&keyword=design&tab=files",
      ),
    ).toBe("https://x.io/?author=alice&keyword=design&tab=files")
  })

  test("handles a maximum length URL within the bounded decoding budget", () => {
    const prefix = "https://x.io/?note="
    const url = `${prefix}${"a".repeat(2048 - prefix.length)}`
    expect(url).toHaveLength(2048)
    expect(normalizeExternalUrl(url)).toBe(url)
  })

  test("keeps maximum-length URL normalization work bounded", () => {
    const prefix = "https://x.io/?note="
    const url = `${prefix}${"%25".repeat(
      Math.floor((2048 - prefix.length) / 3),
    )}${"a".repeat((2048 - prefix.length) % 3)}`
    expect(url).toHaveLength(2048)

    const started = performance.now()
    for (let index = 0; index < 100; index += 1) {
      expect(normalizeExternalUrl(url)).toBe(url)
    }
    expect(performance.now() - started).toBeLessThan(500)
  })

  test("contains hostile percent decoding and rejects nested userinfo", () => {
    // Mutation captured: using an unguarded decoder throws a native URIError for hostile input.
    const malformed = normalizeExternalUrl(
      "https://x.io/?%74oken%=hidden&redirect=https%ZZ%3A%2F%2Fnested.example%2F%3Fkey%3Dsecret",
    )
    expect(malformed).toContain("REDACTED")
    expect(() =>
      normalizeExternalUrl(
        `https://outer.example/?redirect=${encodeURIComponent("https://user:pass@nested.example/")}`,
      ),
    ).toThrow(ExternalUrlError)
  })

  test("masks names the URL parser would decode or clean up", () => {
    const cases = [
      "https://x.io/a?to\tken=abc",
      "https://x.io/a?to\nken=abc",
      "https://x.io/a?to\r\nken=abc",
      "https://x.io/a?%74oken=abc",
      "https://x.io/a?access%5Ftoken=abc",
      "https://x.io/cb#%74oken=abc&state=s",
      "https://x.io/a?%74oken%=abc",
      "https://x.io/a?%74oken%2=abc",
      "https://x.io/a?%74oken%ZZ=abc",
      "https://x.io/a?to%6ben%E0%A4%A=abc",
      "https://x.io/cb#%74oken%2=abc",
    ]
    for (const input of cases) {
      const output = normalizeExternalUrl(input)
      expect(output, input).not.toContain("abc")
      expect(output, input).toContain("=REDACTED")
      expect(output, input).not.toMatch(/[\t\n\r]/)
    }
    expect(normalizeExternalUrl("https://x.io/a?%74oken=abc&id=1")).toBe(
      "https://x.io/a?%74oken=REDACTED&id=1",
    )
    // The secret hidden in an encoded name goes with the whole parameter;
    // a bare sensitive flag without a value stays.
    expect(normalizeExternalUrl("https://x.io/a?token%3Dabc&id=1")).toBe(
      "https://x.io/a?REDACTED&id=1",
    )
    expect(normalizeExternalUrl("https://x.io/a?token&id=1")).toBe(
      "https://x.io/a?token&id=1",
    )
  })

  test("rejects invalid schemes, credentials, malformed input, and excess length", () => {
    // Mutation captured: removing a validation guard accepts a forbidden URL.
    const invalidInputs = [
      "ftp://x.io/f",
      "javascript:alert(1)",
      "https://user:pw@x.io/",
      "https://[::1",
      "not a URL",
      "",
      `https://x.io/${"a".repeat(2049)}`,
    ]

    for (const input of invalidInputs) {
      let thrown: unknown
      try {
        normalizeExternalUrl(input)
      } catch (error) {
        thrown = error
      }
      expect(thrown, input).toBeInstanceOf(ExternalUrlError)
      expect(thrown, input).toMatchObject({
        key: "errors.artifact.urlInvalid",
      })
    }
    expect(
      normalizeExternalUrl(`https://x.io/${"a".repeat(2035)}`),
    ).toHaveLength(2048)
  })

  // T203143 / epic05 traceability T181826 finding 4: the `egk_` alternative
  // of HIGH_CONFIDENCE_CREDENTIAL_PATTERN had no assertion. Synthetic
  // tokens only (never a real secret, copied payload or private URL).
  test("masks decoded egk_ signatures in query and fragment values and preserves benign controls", () => {
    const token = "egk_synthetic012345"
    expect(
      normalizeExternalUrl(`https://x.io/?note=${token}&other=plainvalue`),
    ).toBe("https://x.io/?note=REDACTED&other=plainvalue")
    expect(normalizeExternalUrl(`https://x.io/cb#note=${token}`)).toBe(
      "https://x.io/cb#note=REDACTED",
    )
    // One percent-encoding level still resolves to the signature (the tab
    // makes the encoding non-trivial, as in the five-decode test).
    expect(
      normalizeExternalUrl(
        `https://x.io/?note=${encodeAtDepth(`${token}\t`, 1)}`,
      ),
    ).toBe("https://x.io/?note=REDACTED")
    // Benign controls: ordinary values and an `egk` prefix without a
    // qualifying signature stay untouched.
    expect(
      normalizeExternalUrl("https://x.io/?author=alice&keyword=egk&tab=files"),
    ).toBe("https://x.io/?author=alice&keyword=egk&tab=files")
    expect(normalizeExternalUrl("https://x.io/?note=plainvalue")).toBe(
      "https://x.io/?note=plainvalue",
    )
  })

  test("rejects egk_ signatures in paths and as parameter names or flags", () => {
    const token = "egk_synthetic012345"
    for (const input of [
      `https://x.io/path/${token}`,
      `https://x.io/?${token}=private-marker`,
      `https://x.io/?${token}`,
      `https://x.io/cb#${token}=private-marker`,
      `https://x.io/cb#${token}`,
    ]) {
      expect(() => normalizeExternalUrl(input), input).toThrow(ExternalUrlError)
    }
  })
})
