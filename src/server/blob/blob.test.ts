import { describe, expect, test, vi } from "vitest"
import { resolveBlobConfig, resolveBlobLocation } from "./config"
import { MemoryBlob } from "./memory"
import { S3Blob } from "./s3"

const config = {
  endpoint: "https://bucket.example.test",
  bucket: "test",
  region: "auto",
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
}

describe("blob portável", () => {
  test("a parte pública valida sem as credenciais do cofre", () => {
    const location = {
      ATTACHMENTS_S3_ENDPOINT: "https://example.test",
      ATTACHMENTS_S3_BUCKET: "fixture",
    }
    expect(resolveBlobLocation({})).toBeNull()
    expect(resolveBlobLocation(location)).toEqual({
      endpoint: "https://example.test",
      bucket: "fixture",
      region: "auto",
    })
    expect(() => resolveBlobConfig(location)).toThrow("BLOB_CONFIG")
    expect(() =>
      resolveBlobLocation({ ATTACHMENTS_S3_ENDPOINT: "https://example.test" }),
    ).toThrow("BLOB_CONFIG")
  })

  test("memória: criação condicional, cópias defensivas, head e paginação", async () => {
    const blob = new MemoryBlob({ pageSize: 1, now: () => new Date(1000) })
    const bytes = new Uint8Array([1, 2])
    expect(await blob.put("attachments/a/0", bytes, { ifNoneMatch: "*" })).toBe(
      "created",
    )
    bytes[0] = 9
    expect(await blob.put("attachments/a/0", bytes, { ifNoneMatch: "*" })).toBe(
      "exists",
    )
    expect((await blob.get("attachments/a/0"))?.bytes).toEqual(
      new Uint8Array([1, 2]),
    )
    const read = await blob.get("attachments/a/0")
    if (read) read.bytes[0] = 8
    expect(await blob.head("attachments/a/0")).toEqual({
      size: 2,
      uploaded: new Date(1000),
    })
    expect((await blob.get("attachments/a/0"))?.bytes).toEqual(
      new Uint8Array([1, 2]),
    )
    await blob.put("attachments/b/0", bytes, { ifNoneMatch: "*" })
    const first = await blob.list({ prefix: "attachments/" })
    expect(first.items.map((x) => x.key)).toEqual(["attachments/a/0"])
    expect(
      (
        await blob.list({
          prefix: "attachments/",
          cursor: first.cursor ?? undefined,
        })
      ).items.map((x) => x.key),
    ).toEqual(["attachments/b/0"])
    await blob.deleteMany(["attachments/a/0", "missing"])
    expect(await blob.get("attachments/a/0")).toBeNull()
    expect(await blob.head("attachments/a/0")).toBeNull()
  })

  test("configuração ausente desliga, parcial recusa, região tem padrão auto", () => {
    expect(resolveBlobConfig({})).toBeNull()
    // Região vazia ou só com espaços vale o padrão auto.
    expect(
      resolveBlobConfig({
        ATTACHMENTS_S3_ENDPOINT: "https://example.test",
        ATTACHMENTS_S3_BUCKET: "fixture",
        ATTACHMENTS_S3_REGION: "  ",
        ATTACHMENTS_S3_ACCESS_KEY_ID: "fixture",
        ATTACHMENTS_S3_SECRET_ACCESS_KEY: "fixture-secret",
      })?.region,
    ).toBe("auto")
    // Só as credenciais (o cofre) sem endpoint, bucket nem região: desligado.
    expect(
      resolveBlobConfig({
        ATTACHMENTS_S3_ACCESS_KEY_ID: "fixture",
        ATTACHMENTS_S3_SECRET_ACCESS_KEY: "fixture-secret",
      }),
    ).toBeNull()
    expect(() => resolveBlobConfig({ ATTACHMENTS_S3_REGION: "auto" })).toThrow(
      "BLOB_CONFIG",
    )
    expect(() => resolveBlobConfig({ ATTACHMENTS_S3_BUCKET: "test" })).toThrow(
      "BLOB_CONFIG",
    )
    const env = {
      ATTACHMENTS_S3_ENDPOINT: config.endpoint,
      ATTACHMENTS_S3_BUCKET: config.bucket,
      ATTACHMENTS_S3_ACCESS_KEY_ID: config.accessKeyId,
      ATTACHMENTS_S3_SECRET_ACCESS_KEY: config.secretAccessKey,
    }
    expect(resolveBlobConfig(env)).toEqual(config)
    for (const endpoint of [
      "http://example.test",
      "https://user:password@example.test",
      "https://example.test/a",
      "https://example.test/?secret=x",
      "https://example.test/#x",
    ]) {
      expect(() =>
        resolveBlobConfig({ ...env, ATTACHMENTS_S3_ENDPOINT: endpoint }),
      ).toThrow("BLOB_CONFIG")
    }
  })

  test("S3 assina PUT condicional e preserva o caminho literal", async () => {
    const requests: Request[] = []
    const fetchImpl = vi.fn(async (request: Request) => {
      requests.push(request)
      return new Response(null, { status: requests.length === 1 ? 200 : 412 })
    })
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    expect(
      await blob.put("attachments/a/0", new Uint8Array([1]), {
        ifNoneMatch: "*",
      }),
    ).toBe("created")
    expect(
      await blob.put("attachments/a/0", new Uint8Array([2]), {
        ifNoneMatch: "*",
      }),
    ).toBe("exists")
    expect(requests[0].headers.get("authorization")).toContain(
      "AWS4-HMAC-SHA256",
    )
    expect(requests[0].headers.get("authorization")).toContain("if-none-match")
    expect(requests[0].headers.get("if-none-match")).toBe("*")
    expect(requests[0].url).toBe(
      "https://bucket.example.test/test/attachments/a/0",
    )
    for (const key of [
      "../secret",
      "/absolute",
      "a/../secret",
      "a//b",
      "a\\b",
      "a\n",
    ]) {
      await expect(blob.get(key)).rejects.toThrow("BLOB_KEY")
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  test("memória: If-Match troca só a versão lida; ETag segue o conteúdo", async () => {
    let clock = new Date(1000)
    const blob = new MemoryBlob({ now: () => clock })
    const key = "attachments/a/0"
    await blob.put(key, new Uint8Array([1]), { ifNoneMatch: "*" })
    const first = await blob.get(key)
    if (!first) throw new Error("fixture")
    // The same ETag R2 gives a single-part object: the quoted MD5.
    expect(first.etag).toBe('"55a54008ad1ba589aa210d2629c1df41"')
    clock = new Date(2000)
    expect(
      await blob.put(key, new Uint8Array([1]), { ifMatch: first.etag }),
    ).toBe("replaced")
    expect(await blob.head(key)).toEqual({ size: 1, uploaded: clock })
    expect((await blob.get(key))?.etag).toBe(first.etag)
    await blob.put(key, new Uint8Array([2]), { ifMatch: first.etag })
    clock = new Date(3000)
    expect(
      await blob.put(key, new Uint8Array([3]), { ifMatch: first.etag }),
    ).toBe("changed")
    expect((await blob.get(key))?.bytes).toEqual(new Uint8Array([2]))
    expect((await blob.head(key))?.uploaded).toEqual(new Date(2000))
    await blob.deleteMany([key])
    expect(
      await blob.put(key, new Uint8Array([1]), { ifMatch: first.etag }),
    ).toBe("changed")
    expect(await blob.get(key)).toBeNull()
  })

  test("S3 PUT com If-Match assina o ETag lido e trata o 412", async () => {
    const requests: Request[] = []
    const fetchImpl = vi.fn(async (request: Request) => {
      requests.push(request)
      const status = [200, 412, 404, 409, 500][requests.length - 1]
      return new Response(null, { status })
    })
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    const put = () =>
      blob.put("attachments/a/0", new Uint8Array([1]), { ifMatch: '"abc-1"' })
    expect(await put()).toBe("replaced")
    expect(await put()).toBe("changed")
    for (let status = 0; status < 3; status++)
      await expect(put()).rejects.toThrow(/^BLOB_REQUEST$/)
    for (const request of requests) {
      expect(request.method).toBe("PUT")
      expect(request.url).toBe(
        "https://bucket.example.test/test/attachments/a/0",
      )
      expect(request.headers.get("if-match")).toBe('"abc-1"')
      expect(request.headers.has("if-none-match")).toBe(false)
      expect(request.headers.get("authorization")).toContain("if-match")
    }
    expect(new Uint8Array(await requests[0].arrayBuffer())).toEqual(
      new Uint8Array([1]),
    )
  })

  test("PUT sem condição válida é recusado antes de qualquer escrita", async () => {
    const fetchImpl = vi.fn(async () => new Response(null))
    const memory = new MemoryBlob()
    const key = "attachments/a/0"
    await memory.put(key, new Uint8Array([1]), { ifNoneMatch: "*" })
    const hostile = [
      undefined,
      {},
      { ifNoneMatch: "x" },
      { ifMatch: "*" },
      { ifMatch: "" },
      { ifMatch: "abc" },
      { ifMatch: 'W/"abc"' },
      { ifMatch: '"a", "b"' },
      { ifMatch: '"a b"' },
      { ifMatch: '"a"\r\nx-evil: 1' },
      { ifMatch: '"a"', ifNoneMatch: "*" },
    ]
    for (const blob of [
      memory,
      new S3Blob(config, fetchImpl as typeof fetch),
    ]) {
      for (const condition of hostile) {
        await expect(
          blob.put(key, new Uint8Array([9]), condition as never),
        ).rejects.toThrow(/^BLOB_REQUEST$/)
      }
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect((await memory.get(key))?.bytes).toEqual(new Uint8Array([1]))
  })

  // O Cloudflare na frente do R2 comprime em gzip as respostas de tipos de texto
  // (o R2 guarda `application/xml` num pedaço que começa com `<?xml`) e troca a
  // ETag por uma fraca, sem Content-Length: o GET e o HEAD seriam recusados.
  test("S3 pede bytes sem compressão em toda chamada e grava pedaços como binário", async () => {
    const requests: Request[] = []
    const fetchImpl = vi.fn(async (request: Request) => {
      requests.push(request)
      if (request.method === "PUT") return new Response(null)
      if (request.method === "HEAD")
        return new Response(null, {
          headers: {
            "content-length": "1",
            "last-modified": "Thu, 01 Jan 1970 00:00:01 GMT",
          },
        })
      if (request.method === "POST") return new Response("<DeleteResult/>")
      if (new URL(request.url).searchParams.has("list-type"))
        return new Response(
          "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
        )
      return new Response(new Uint8Array([1]), { headers: { etag: '"e1"' } })
    })
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    await blob.put("attachments/a/0", new TextEncoder().encode("<?xml?>"), {
      ifNoneMatch: "*",
    })
    await blob.put("attachments/a/0", new Uint8Array([1]), { ifMatch: '"e1"' })
    await blob.get("attachments/a/0")
    await blob.head("attachments/a/0")
    await blob.list({ prefix: "attachments/" })
    await blob.deleteMany(["attachments/a/0"])
    expect(requests.map((request) => request.method)).toEqual([
      "PUT",
      "PUT",
      "GET",
      "HEAD",
      "GET",
      "POST",
    ])
    for (const request of requests) {
      expect(request.headers.get("accept-encoding")).toBe("identity")
      expect(request.headers.get("authorization")).toContain("accept-encoding")
    }
    for (const request of requests.slice(0, 2))
      expect(request.headers.get("content-type")).toBe(
        "application/octet-stream",
      )
    expect(requests[5].headers.get("content-type")).toBe("application/xml")
  })

  test("S3 GET recusa a resposta sem ETag forte", async () => {
    for (const etag of [
      undefined,
      "",
      "*",
      "abc",
      'W/"abc"',
      '"a", "b"',
      '""',
    ]) {
      const fetchImpl = vi.fn(
        async () =>
          new Response(new Uint8Array([1]), {
            headers: etag === undefined ? {} : { etag },
          }),
      )
      await expect(
        new S3Blob(config, fetchImpl as typeof fetch).get("a"),
      ).rejects.toThrow(/^BLOB_RESPONSE$/)
    }
  })

  test("S3 DeleteObjects divide em pedidos de até 100 chaves e para na falha", async () => {
    const sent: string[][] = []
    let failAt = 0
    const fetchImpl = vi.fn(async (request: Request) => {
      sent.push(
        Array.from(
          (await request.text()).matchAll(/<Key>([^<]*)<\/Key>/g),
          (match) => match[1],
        ),
      )
      return new Response(
        sent.length === failAt
          ? "<DeleteResult><Error><Key>k</Key></Error></DeleteResult>"
          : "<DeleteResult/>",
      )
    })
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    const keys = Array.from({ length: 250 }, (_, i) => `k${i}`)
    await blob.deleteMany(keys)
    expect(sent.map((batch) => batch.length)).toEqual([100, 100, 50])
    expect(sent.flat()).toEqual(keys)
    sent.length = 0
    failAt = 2
    await expect(blob.deleteMany(keys)).rejects.toThrow("BLOB_DELETE")
    expect(sent).toHaveLength(2)
  })

  test("S3 get/head e ausência explícita", async () => {
    const replies = [
      new Response(new Uint8Array([1, 2]), { headers: { etag: '"e1"' } }),
      new Response(null, {
        headers: {
          "content-length": "2",
          "last-modified": "Thu, 01 Jan 1970 00:00:01 GMT",
        },
      }),
      new Response(null, { status: 404 }),
      new Response(null, { status: 404 }),
    ]
    const fetchImpl = vi.fn(async () => replies.shift() as Response)
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    expect(await blob.get("a")).toEqual({
      bytes: new Uint8Array([1, 2]),
      etag: '"e1"',
    })
    expect(await blob.head("a")).toEqual({ size: 2, uploaded: new Date(1000) })
    expect(await blob.get("a")).toBeNull()
    expect(await blob.head("a")).toBeNull()
  })

  test("S3 DeleteObjects escapa XML, verifica falhas parciais e não envia lote vazio", async () => {
    let request: Request | undefined
    const fetchImpl = vi.fn(async (req: Request) => {
      request = req
      return new Response("<DeleteResult/>")
    })
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    await blob.deleteMany([])
    expect(fetchImpl).not.toHaveBeenCalled()
    await blob.deleteMany(["a<&\"'"])
    expect(request?.method).toBe("POST")
    expect(request?.url).toContain("?delete=")
    expect(request?.headers.get("content-md5")).toBeTruthy()
    expect(await request?.text()).toContain("<Key>a&lt;&amp;&quot;&apos;</Key>")
    const broken = new S3Blob(
      config,
      vi.fn(
        async () =>
          new Response(
            "<DeleteResult><Error><Key>a</Key><Code>AccessDenied</Code></Error></DeleteResult>",
          ),
      ) as typeof fetch,
    )
    await expect(broken.deleteMany(["a"])).rejects.toThrow("BLOB_DELETE")
  })

  test("S3 ListObjectsV2 parseia páginas e recusa a resposta inteira se hostil", async () => {
    const xml =
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b</NextContinuationToken><Contents><Key>attachments/a/0</Key><Size>2</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>'
    const fetchImpl = vi.fn(async () => new Response(xml))
    const blob = new S3Blob(config, fetchImpl as typeof fetch)
    const page = await blob.list({ prefix: "attachments/", cursor: "x+y" })
    expect(page).toEqual({
      items: [
        { key: "attachments/a/0", size: 2, uploaded: new Date("2026-01-01") },
      ],
      cursor: "a&b",
    })
    const request = fetchImpl.mock.calls[0] as unknown as [Request]
    expect(new URL(request[0].url).searchParams.get("continuation-token")).toBe(
      "x+y",
    )
    expect(new URL(request[0].url).searchParams.get("max-keys")).toBe("1000")
    for (const bad of [
      xml.replace("<Size>2", "<Size>-2"),
      xml.replace("2026-01-01T00:00:00.000Z", "invalid"),
      xml.replace("<IsTruncated>true", "<IsTruncated>maybe"),
      xml.replace("a&amp;b", "&xxe;"),
      `<!DOCTYPE x [<!ENTITY x SYSTEM "file:///secret">]>${xml}`,
      xml.replace("</Contents>", "</Nope>"),
      xml.replace("<Size>2</Size>", ""),
      xml.replace("<Size>2</Size>", "<Size>2</Size><Size>3</Size>"),
      xml.replace("attachments/a/0", "../secret"),
      " ".repeat(1048577),
      xml.replace("<NextContinuationToken>a&amp;b</NextContinuationToken>", ""),
    ]) {
      const hostile = new S3Blob(
        config,
        vi.fn(async () => new Response(bad)) as typeof fetch,
      )
      await expect(hostile.list({ prefix: "attachments/" })).rejects.toThrow(
        "BLOB_RESPONSE",
      )
    }
  })

  test.each([400, 401, 403, 429, 500, 503])(
    "S3 %i retorna código fixo sem corpo nem credenciais",
    async (status) => {
      const blob = new S3Blob(
        config,
        vi.fn(
          async () => new Response("sensitive", { status }),
        ) as typeof fetch,
      )
      await expect(blob.get("a")).rejects.toThrow(/^BLOB_REQUEST$/)
      await expect(
        blob.put("a", new Uint8Array([1]), { ifNoneMatch: "*" }),
      ).rejects.toThrow(/^BLOB_REQUEST$/)
      await expect(blob.head("a")).rejects.toThrow(/^BLOB_REQUEST$/)
      await expect(blob.deleteMany(["a"])).rejects.toThrow(/^BLOB_REQUEST$/)
      await expect(blob.list({ prefix: "a" })).rejects.toThrow(/^BLOB_REQUEST$/)
    },
  )
})
