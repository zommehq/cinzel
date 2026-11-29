import { spawnSync } from "node:child_process"
import { createWriteStream } from "node:fs"
import { appendFile, lstat, mkdtemp, rename, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"

// This repository does not install Bun's TypeScript declarations.
const bun = (
  globalThis as unknown as {
    Bun: {
      S3Client: new (options: {
        accessKeyId: string
        secretAccessKey: string
        bucket: string
        endpoint: string
        region: string
      }) => {
        presign(
          key: string,
          options: {
            method: "PUT" | "GET"
            expiresIn: number
          },
        ): string
      }
      file(path: string): Blob
    }
  }
).Bun

class ArtifactError extends Error {}

function artifactKey(runAttempt: string, name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new ArtifactError("Invalid artifact name.")
  }
  if (!/^[1-9][0-9]*-[1-9][0-9]*$/.test(runAttempt)) {
    throw new ArtifactError("Invalid run or attempt.")
  }
  return `cinzel/ci/7d/${runAttempt}/${name}.tar.gz`
}

async function collectPaths(paths: string[]): Promise<string[]> {
  const entries: string[] = []
  for (const path of paths) {
    const absolute = resolve(path)
    try {
      await lstat(absolute)
      entries.push(absolute)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new ArtifactError("Could not inspect an artifact path.")
      }
    }
  }
  return entries
}

function createArchive(
  archive: string,
  paths: string[],
  childEnv: NodeJS.ProcessEnv,
) {
  // Bun.Archive builds an in-memory archive from named entries. tar can
  // recurse through directories (including empty ones) straight to disk.
  const result = spawnSync(
    "tar",
    [
      "-czf",
      archive,
      // Match the former workflow's exclusion of hidden files.
      "--exclude=*/.[!.]*",
      "--exclude=*/..?*",
      ...paths.flatMap((path) => ["-C", dirname(path), `./${basename(path)}`]),
    ],
    { env: childEnv, stdio: "ignore" },
  )
  if (result.status !== 0) {
    throw new ArtifactError("Could not create the artifact archive.")
  }
}

async function storageRequest(
  url: string,
  options: RequestInit,
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(url, { ...options, redirect: "error" })
  } catch {
    // Transport errors can contain the signed URL.
    throw new ArtifactError("Could not reach artifact storage.")
  }
  if (response.ok) return response

  const status = response.status
  // Provider errors can include credentials, request headers or signed URLs.
  await response.body?.cancel()
  if (options.method === "PUT" && status === 412) {
    throw new ArtifactError("An artifact already exists at this key.")
  }
  throw new ArtifactError(`Artifact storage returned HTTP ${status}.`)
}

async function upload(
  url: string,
  key: string,
  paths: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const childEnv = { PATH: env.PATH }
  if (
    spawnSync("sh", ["-c", "command -v tar"], {
      env: childEnv,
      stdio: "ignore",
    }).status !== 0
  ) {
    throw new ArtifactError("tar is required to package CI artifacts.")
  }

  const directory = await mkdtemp(join(tmpdir(), "cinzel-ci-artifact-"))
  try {
    const archive = join(directory, "artifact.tar.gz")
    createArchive(archive, paths, childEnv)
    const { size } = await stat(archive)
    // R2 evaluates this condition during PutObject, including concurrent PUTs.
    // Bun signs the URL and fetch supplies the conditional header.
    const response = await storageRequest(url, {
      method: "PUT",
      headers: {
        "If-None-Match": "*",
        "Content-Length": String(size),
        "Content-Type": "application/gzip",
      },
      body: bun.file(archive).stream(),
    })
    await response.body?.cancel()

    const receipt = `${key} (${size} bytes)`
    console.log(receipt)
    if (env.GITHUB_STEP_SUMMARY) {
      try {
        await appendFile(
          env.GITHUB_STEP_SUMMARY,
          `- \`${key}\` (${size} bytes)\n`,
        )
      } catch {
        throw new ArtifactError(
          "Artifact uploaded, but the job summary could not be updated.",
        )
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function download(url: string, destination: string): Promise<void> {
  const directory = await mkdtemp(
    join(dirname(resolve(destination)), ".cinzel-ci-artifact-"),
  )
  try {
    const response = await storageRequest(url, { method: "GET" })
    if (!response.body)
      throw new ArtifactError("Artifact download returned no body.")
    const temporary = join(directory, "download.tar.gz")
    try {
      await pipeline(
        response.body as NodeReadableStream<Uint8Array>,
        createWriteStream(temporary),
      )
      await rename(temporary, destination)
    } catch {
      throw new ArtifactError("Could not save the artifact download.")
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function runArtifactCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
  endpoint?: string,
): Promise<number> {
  try {
    const [command, first, second, third] = args
    if (
      (command !== "put" || args.length < 3) &&
      (command !== "get" || args.length !== 4 || !third)
    ) {
      throw new ArtifactError(
        "Usage: put <name> <path>... | get <run>-<attempt> <name> <destination>",
      )
    }

    const uploading = command === "put"
    const key = uploading
      ? artifactKey(
          `${env.GITHUB_RUN_ID ?? ""}-${env.GITHUB_RUN_ATTEMPT ?? ""}`,
          first,
        )
      : artifactKey(first, second)
    const accessKeyId = env.CINZEL_CI_R2_ACCESS_KEY_ID
    const secretAccessKey = env.CINZEL_CI_R2_SECRET_ACCESS_KEY
    if (!accessKeyId || !secretAccessKey) {
      console.warn(
        "Skipping CI artifact transfer because credentials are unavailable.",
      )
      return 0
    }

    const paths = uploading ? await collectPaths(args.slice(2)) : []
    if (uploading && paths.length === 0) {
      console.warn("No artifact paths exist. Skipping upload.")
      return 0
    }

    const accountId = env.CINZEL_CI_R2_ACCOUNT_ID
    const bucket = env.CINZEL_CI_R2_BUCKET
    if (
      !accountId ||
      !/^[a-f0-9]{32}$/.test(accountId) ||
      !bucket ||
      !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket)
    ) {
      throw new ArtifactError(
        "CI artifact storage account or bucket is missing or invalid.",
      )
    }

    const client = new bun.S3Client({
      accessKeyId,
      secretAccessKey,
      bucket,
      endpoint: endpoint ?? `https://${accountId}.r2.cloudflarestorage.com`,
      region: "auto",
    })
    const url = client.presign(key, {
      method: uploading ? "PUT" : "GET",
      expiresIn: 900,
    })
    if (uploading) await upload(url, key, paths, env)
    else await download(url, third)
    return 0
  } catch (error) {
    console.error(
      error instanceof ArtifactError
        ? error.message
        : "CI artifact transfer failed.",
    )
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = await runArtifactCommand(
    process.argv.slice(2),
    process.env,
  )
}
