import { afterEach, expect, test, vi } from "vitest"
import { getEnv } from "@/server/env"
import { getAttachmentBlob } from "./runtime"
import { S3Blob } from "./s3"

afterEach(() => vi.unstubAllEnvs())

test("getEnv recusa configuração parcial antes de servir; runtime escolhe S3 somente completo", () => {
  for (const key of [
    "ATTACHMENTS_S3_ENDPOINT",
    "ATTACHMENTS_S3_BUCKET",
    "ATTACHMENTS_S3_REGION",
    "ATTACHMENTS_S3_ACCESS_KEY_ID",
    "ATTACHMENTS_S3_SECRET_ACCESS_KEY",
  ])
    vi.stubEnv(key, "")
  vi.stubEnv("APP_URL", "http://localhost")
  vi.stubEnv("BETTER_AUTH_SECRET", "fixture")
  vi.stubEnv("DATABASE_URL", "file::memory:")
  expect(getAttachmentBlob()).toBeNull()
  vi.stubEnv("ATTACHMENTS_S3_BUCKET", "fixture")
  expect(() => getEnv()).toThrow("BLOB_CONFIG")
  vi.stubEnv("ATTACHMENTS_S3_ENDPOINT", "https://example.test")
  vi.stubEnv("ATTACHMENTS_S3_ACCESS_KEY_ID", "fixture")
  vi.stubEnv("ATTACHMENTS_S3_SECRET_ACCESS_KEY", "fixture-secret")
  expect(getEnv().ATTACHMENTS_S3_BUCKET).toBe("fixture")
  expect(getAttachmentBlob()).toBeInstanceOf(S3Blob)
})
