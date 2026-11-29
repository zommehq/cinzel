import { describe, expect, test } from "vitest"
import {
  appUrlBase,
  attachmentChunkUrlTemplate,
  entityUrl,
  urlField,
} from "./urls"

const base = "https://cinzel.example"
const slug = "ada"

describe("appUrlBase", () => {
  test("keeps a clean base and removes trailing slashes", () => {
    expect(appUrlBase(base)).toBe(base)
    expect(appUrlBase(`${base}/`)).toBe(base)
    expect(appUrlBase(`${base}//`)).toBe(base)
  })

  test("absent or slash-only input has no base", () => {
    expect(appUrlBase(undefined)).toBeUndefined()
    expect(appUrlBase("")).toBeUndefined()
    expect(appUrlBase("///")).toBeUndefined()
  })
})

describe("entityUrl", () => {
  test("builds the canonical route of each kind with the workspace slug", () => {
    expect(entityUrl(base, "issue", "id-1", slug)).toBe(
      `${base}/${slug}/issues/id-1`,
    )
    expect(entityUrl(base, "project", "id-1", slug)).toBe(
      `${base}/${slug}/projects/id-1`,
    )
    expect(entityUrl(base, "document", "id-1", slug)).toBe(
      `${base}/${slug}/documents/id-1`,
    )
    expect(entityUrl(base, "initiative", "id-1", slug)).toBe(
      `${base}/${slug}/initiatives/id-1`,
    )
  })

  test("percent-encodes the id", () => {
    expect(entityUrl(base, "issue", "a b/c?d=e#f", slug)).toBe(
      `${base}/${slug}/issues/a%20b%2Fc%3Fd%3De%23f`,
    )
  })

  test("a base with a trailing slash does not emit //", () => {
    expect(entityUrl(`${base}/`, "issue", "id-1", slug)).toBe(
      `${base}/${slug}/issues/id-1`,
    )
  })

  test("without a base or a slug there is no url", () => {
    expect(entityUrl(undefined, "issue", "id-1", slug)).toBeUndefined()
    expect(entityUrl("", "project", "id-1", slug)).toBeUndefined()
    expect(entityUrl(base, "issue", "id-1", undefined)).toBeUndefined()
    expect(entityUrl(base, "issue", "id-1", "")).toBeUndefined()
  })

  test("a slug that is not slug-shaped (hostile) yields no url", () => {
    expect(entityUrl(base, "issue", "id-1", "Bad/Slug")).toBeUndefined()
    expect(entityUrl(base, "issue", "id-1", "UPPER")).toBeUndefined()
    expect(entityUrl(base, "issue", "id-1", "a")).toBeUndefined()
    expect(
      entityUrl(base, "issue", "id-1", `${"a".repeat(49)}`),
    ).toBeUndefined()
  })

  test("urlField carries the field only when the base and the slug exist", () => {
    expect(urlField(base, "issue", "id-1", slug)).toEqual({
      url: `${base}/${slug}/issues/id-1`,
    })
    expect(urlField(undefined, "issue", "id-1", slug)).toEqual({})
    expect(urlField("///", "document", "id-1", slug)).toEqual({})
    expect(urlField(base, "issue", "id-1", undefined)).toEqual({})
  })
})

describe("attachmentChunkUrlTemplate", () => {
  test("monta o caminho canônico, normaliza a base e codifica o id", () => {
    for (const appUrl of [base, `${base}/`, `${base}//`]) {
      expect(attachmentChunkUrlTemplate(appUrl, "a b/c?d=e#f%ç")).toBe(
        `${base}/attachments/a%20b%2Fc%3Fd%3De%23f%25%C3%A7/chunks/{index}`,
      )
    }
  })

  test("omite o template sem uma base utilizável", () => {
    for (const appUrl of [undefined, "", "///"]) {
      expect(attachmentChunkUrlTemplate(appUrl, "id-1")).toBeUndefined()
    }
  })
})
