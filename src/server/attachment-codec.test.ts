import { describe, expect, test } from "vitest"
import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import {
  ATTACHMENT_BASE64_MAX,
  decodeAttachmentChunk,
  encodeAttachmentChunk,
} from "./attachment-codec"

describe("attachment block transport", () => {
  test.each([
    ["AA==", [0]],
    ["AQI=", [1, 2]],
    ["AP9/", [0, 255, 127]],
  ])("reads and writes canonical bytes %s", (encoded, bytes) => {
    const expected = new Uint8Array(bytes as number[])
    expect(decodeAttachmentChunk(encoded)).toEqual(expected)
    expect(encodeAttachmentChunk(expected)).toBe(encoded)
  })

  test("preserves every byte of a full block without spread limits", () => {
    const bytes = Uint8Array.from(
      { length: ATTACHMENT_CHUNK_BYTES },
      (_, index) => index % 256,
    )
    const encoded = encodeAttachmentChunk(bytes)
    expect(encoded).toHaveLength(ATTACHMENT_BASE64_MAX)
    expect(decodeAttachmentChunk(encoded)).toEqual(bytes)
  })

  test.each([
    undefined,
    null,
    1,
    "",
    "AA",
    "AA=",
    "AA===",
    "AA==\n",
    "AA-_",
    "AÁ==",
    "AB==", // Nonzero unused bits: same decoded byte as AA==.
    "AQJ=", // Nonzero unused bits: same decoded bytes as AQI=.
    "A".repeat(ATTACHMENT_BASE64_MAX + 4),
  ])("refuses an invalid block without echoing its data", (value) => {
    expect(() => decodeAttachmentChunk(value)).toThrowError(
      "errors.common.unknown",
    )
  })

  test("refuses empty and oversized raw blocks", () => {
    for (const bytes of [
      new Uint8Array(0),
      new Uint8Array(ATTACHMENT_CHUNK_BYTES + 1),
    ]) {
      expect(() => encodeAttachmentChunk(bytes)).toThrowError(
        "errors.common.unknown",
      )
    }
  })
})
