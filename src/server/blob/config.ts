export interface BlobEnv {
  ATTACHMENTS_S3_ENDPOINT?: string
  ATTACHMENTS_S3_BUCKET?: string
  ATTACHMENTS_S3_REGION?: string
  ATTACHMENTS_S3_ACCESS_KEY_ID?: string
  ATTACHMENTS_S3_SECRET_ACCESS_KEY?: string
}

export interface S3BlobConfig {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

export interface BlobLocation {
  endpoint: string
  bucket: string
  region: string
}

/**
 * The public part of the config: endpoint, bucket and region. It is the
 * switch (none of the three means the store is off) and the only part the
 * EdgeR installer sees, because the two credentials live in the vault
 * (`secrets:`) and are injected at run time. Any of the three requires the
 * endpoint and the bucket. Region defaults to auto.
 */
export function resolveBlobLocation(env: BlobEnv): BlobLocation | null {
  const endpoint = env.ATTACHMENTS_S3_ENDPOINT?.trim()
  const bucket = env.ATTACHMENTS_S3_BUCKET?.trim()
  const region = env.ATTACHMENTS_S3_REGION?.trim()
  if (![endpoint, bucket, region].some(Boolean)) return null
  if (!endpoint || !bucket) throw new Error("BLOB_CONFIG")
  try {
    const url = new URL(endpoint)
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
    )
      throw new Error()
    return { endpoint: url.origin, bucket, region: region || "auto" }
  } catch {
    throw new Error("BLOB_CONFIG")
  }
}

/**
 * The runtime config: the public location plus the two credentials. With
 * none of the three public names the store is off even when the vault still
 * holds the credentials, so a version installed without them stops the GC
 * (restore procedure, CIN-119). Any of the three requires all four required
 * values.
 */
export function resolveBlobConfig(env: BlobEnv): S3BlobConfig | null {
  const location = resolveBlobLocation(env)
  if (!location) return null
  const accessKeyId = env.ATTACHMENTS_S3_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.ATTACHMENTS_S3_SECRET_ACCESS_KEY?.trim()
  if (!accessKeyId || !secretAccessKey) throw new Error("BLOB_CONFIG")
  return { ...location, accessKeyId, secretAccessKey }
}

/** Read only these five names; never enumerate or log the process environment. */
export function readBlobEnv(): BlobEnv {
  return {
    ATTACHMENTS_S3_ENDPOINT: process.env.ATTACHMENTS_S3_ENDPOINT,
    ATTACHMENTS_S3_BUCKET: process.env.ATTACHMENTS_S3_BUCKET,
    ATTACHMENTS_S3_REGION: process.env.ATTACHMENTS_S3_REGION,
    ATTACHMENTS_S3_ACCESS_KEY_ID: process.env.ATTACHMENTS_S3_ACCESS_KEY_ID,
    ATTACHMENTS_S3_SECRET_ACCESS_KEY:
      process.env.ATTACHMENTS_S3_SECRET_ACCESS_KEY,
  }
}
