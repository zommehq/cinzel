// Testes do bootstrap de segredos do hub (deploy/collab/bao-init.mjs).
// Sem kubectl e sem rede: o transporte é um fetch falso que grava as
// chamadas (URL, método, headers, corpo) para o teste conferir o contrato
// com o OpenBao (login kubernetes, role, caminho KV, uso do token).

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import {
  EXPECTED_KEYS,
  InitError,
  MAX_RESPONSE_BYTES,
  REQUEST_TIMEOUT_MS,
  run,
  validateBaoAddress,
  validateKvPath,
} from "../deploy/collab/bao-init.mjs"

type Call = { url: string; init: RequestInit | undefined }
type FetchImpl = (input: unknown, init?: RequestInit) => Promise<Response>

// Valores de exemplo do env (neutros, sem segredo de cluster real).
const BAO_ADDR = "https://bao.example.com"
const BAO_ROLE = "my-collab-role"
const KV_PATH = "secret/data/example/collab"

function fakeFetch(responses: Array<Response | ((call: number) => Response)>): {
  fetch: FetchImpl
  calls: Call[]
} {
  const calls: Call[] = []
  const fetch: FetchImpl = async (input, init) => {
    const call = calls.length
    calls.push({ url: String(input), init: init ?? undefined })
    const next = responses[call]
    if (next === undefined)
      throw new Error(`fake fetch: sem resposta para a chamada ${call}`)
    return typeof next === "function" ? next(call) : next
  }
  return { fetch, calls }
}

const RECORD = {
  BETTER_AUTH_SECRET: "ba-secret=with-equals",
  DATABASE_AUTH_TOKEN: "token.value=here",
  DATABASE_URL: "http://db.example.com:8080",
}
// Formato do script de referência (openssl/OpenBao):
// KEY='value', uma linha por chave, ordenado.
const EXPECTED_FILE = `BETTER_AUTH_SECRET='${RECORD.BETTER_AUTH_SECRET}'\nDATABASE_AUTH_TOKEN='${RECORD.DATABASE_AUTH_TOKEN}'\nDATABASE_URL='${RECORD.DATABASE_URL}'\n`

function loginResponse(token = "bao-token-1"): Response {
  return new Response(JSON.stringify({ auth: { client_token: token } }))
}
function kvResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ data: { data } }))
}
// O /v1/auth/token/revoke-self responde 204 sem corpo.
function revokeResponse(status = 204): Response {
  return new Response(null, { status })
}

// Raízes de fixture: removidas no afterEach, que roda também com falha de
// asserção; cada diretório é criado por freshDir e removido inteiro.
const dirs: string[] = []
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "collab-bao-init-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function envFor(
  dir: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const jwtPath = join(dir, "token")
  writeFileSync(jwtPath, "jwt-token-123\n")
  return {
    JWT_PATH: jwtPath,
    ENV_PATH: join(dir, "collab.env"),
    BAO_ADDR,
    BAO_ROLE,
    BAO_KV_PATH: KV_PATH,
    ...extra,
  }
}

describe("variáveis obrigatórias do env", () => {
  test("BAO_ADDR ausente: erro que nomeia a variável, sem chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    const env = envFor(dir)
    delete env.BAO_ADDR
    await expect(run({ env, fetch })).rejects.toMatchObject({
      code: "BAO_ADDR-missing",
    })
    expect(calls).toHaveLength(0)
  })

  test("BAO_ADDR vazio: erro que nomeia a variável, sem chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({ env: envFor(dir, { BAO_ADDR: "" }), fetch }),
    ).rejects.toMatchObject({ code: "BAO_ADDR-missing" })
    expect(calls).toHaveLength(0)
  })

  test("BAO_ROLE ausente: erro que nomeia a variável, sem ecoar valor, sem chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    const env = envFor(dir)
    delete env.BAO_ROLE
    await expect(run({ env, fetch })).rejects.toMatchObject({
      code: "BAO_ROLE-missing",
    })
    expect(calls).toHaveLength(0)
  })

  test("BAO_ROLE vazio: erro que nomeia a variável, sem chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({ env: envFor(dir, { BAO_ROLE: "" }), fetch }),
    ).rejects.toMatchObject({ code: "BAO_ROLE-missing" })
    expect(calls).toHaveLength(0)
  })

  test("BAO_KV_PATH ausente: erro que nomeia a variável, sem ecoar valor, sem chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    const env = envFor(dir)
    delete env.BAO_KV_PATH
    await expect(run({ env, fetch })).rejects.toMatchObject({
      code: "BAO_KV_PATH-missing",
    })
    expect(calls).toHaveLength(0)
  })

  test("BAO_KV_PATH malformado: erro que nomeia a variável sem ecoar o valor, sem chamada", async () => {
    const dir = freshDir()
    const marker = "secret/data/com espaço e .."
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    const err = await run({
      env: envFor(dir, { BAO_KV_PATH: marker }),
      fetch,
    }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(InitError)
    expect((err as InstanceType<typeof InitError>).code).toBe(
      "BAO_KV_PATH-invalid",
    )
    expect(String(err)).not.toContain("espaço")
    expect(calls).toHaveLength(0)
  })

  test("BAO_KV_PATH válido no env é usado no GET", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    const kvPath = "secret/data/example/collab"
    await run({ env: envFor(dir, { BAO_KV_PATH: kvPath }), fetch })
    expect(calls[1].url).toBe(`${BAO_ADDR}/v1/${kvPath}`)
  })

  test("BAO_ROLE do env é usado no login", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    await run({ env: envFor(dir), fetch })
    const loginBody = JSON.parse(String(calls[0].init?.body)) as Record<
      string,
      unknown
    >
    expect(loginBody).toEqual({ role: BAO_ROLE, jwt: "jwt-token-123" })
  })
})

describe("contracto com o OpenBao", () => {
  test("login kubernetes com a role do env e o JWT do arquivo; leitura do caminho do env; revogação com o token", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    await run({ env: envFor(dir), fetch })
    // exatamente três chamadas: login, leitura e revoke-self
    expect(calls).toHaveLength(3)
    expect(calls[0].url).toBe(`${BAO_ADDR}/v1/auth/kubernetes/login`)
    expect(calls[0].init?.method).toBe("POST")
    const loginBody = JSON.parse(String(calls[0].init?.body)) as Record<
      string,
      unknown
    >
    expect(loginBody).toEqual({ role: BAO_ROLE, jwt: "jwt-token-123" })
    const loginHeaders = calls[0].init?.headers as Record<string, string>
    expect(loginHeaders["X-Vault-Token"]).toBeUndefined()
    expect(loginHeaders["User-Agent"]).toBe("cinzel-collab-bao-init")
    expect(calls[1].url).toBe(`${BAO_ADDR}/v1/${KV_PATH}`)
    expect(calls[1].init?.method).toBe("GET")
    const readHeaders = calls[1].init?.headers as Record<string, string>
    expect(readHeaders["X-Vault-Token"]).toBe("bao-token-1")
    expect(readHeaders["User-Agent"]).toBe("cinzel-collab-bao-init")
    expect(calls[2].url).toBe(`${BAO_ADDR}/v1/auth/token/revoke-self`)
    expect(calls[2].init?.method).toBe("POST")
    const revokeHeaders = calls[2].init?.headers as Record<string, string>
    expect(revokeHeaders["X-Vault-Token"]).toBe("bao-token-1")
    expect(revokeHeaders["User-Agent"]).toBe("cinzel-collab-bao-init")
    expect(calls[2].init?.body).toBeUndefined()
  })

  test("http: com host .svc.cluster.local é aceito de ponta a ponta (tls_disable)", async () => {
    const address = "http://openbao.vault.svc.cluster.local:8200"
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    await run({ env: envFor(dir, { BAO_ADDR: address }), fetch })
    // as chamadas usam o endereço in-cluster como prefixo exato
    expect(calls[0].url).toBe(`${address}/v1/auth/kubernetes/login`)
    expect(calls[1].url).toBe(`${address}/v1/${KV_PATH}`)
    // e o env file sai no formato KEY='value' com 0600
    const envFile = join(dir, "collab.env")
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(envFile, "utf8")).toBe(EXPECTED_FILE)
  })

  test("caso feliz: env file 0600 com exatamente as 3 chaves, sem .partial", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    await run({ env: envFor(dir), fetch })
    const envFile = join(dir, "collab.env")
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
    const text = readFileSync(envFile, "utf8")
    expect(text).toBe(EXPECTED_FILE)
    const keys = text
      .trim()
      .split("\n")
      .map((line) => line.slice(0, line.indexOf("=")))
    expect(keys).toEqual([...EXPECTED_KEYS].sort())
    expect(existsSync(`${envFile}.partial`)).toBe(false)
  })

  test("substitui env file e .partial antigos, com o mesmo modo 0600", async () => {
    const dir = freshDir()
    const envFile = join(dir, "collab.env")
    writeFileSync(envFile, "BETTER_AUTH_SECRET=stale\n", { mode: 0o644 })
    writeFileSync(`${envFile}.partial`, "old")
    const { fetch } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      revokeResponse(),
    ])
    await run({ env: envFor(dir), fetch })
    expect(readFileSync(envFile, "utf8")).toBe(EXPECTED_FILE)
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
    expect(existsSync(`${envFile}.partial`)).toBe(false)
  })
})

describe("validação estrita do registro", () => {
  async function expectCode(data: Record<string, unknown>): Promise<void> {
    const dir = freshDir()
    // a validação falha depois da leitura: a revogação ainda é tentada
    const { fetch } = fakeFetch([
      loginResponse(),
      kvResponse(data),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "record-keys",
    })
    expect(existsSync(join(dir, "collab.env"))).toBe(false)
  }

  test("chave a mais: recusa e não escreve o env file", async () => {
    await expectCode({ ...RECORD, EXTRA_KEY: "x" })
  })

  test("chave a menos: recusa e não escreve o env file", async () => {
    const rest: Record<string, string> = { ...RECORD }
    delete rest.DATABASE_AUTH_TOKEN
    await expectCode(rest)
  })

  test("contagem certa, nome errado: recusa", async () => {
    await expectCode({
      BETTER_AUTH_SECRET: "a",
      DATABASE_AUTH_TOKEN: "b",
      DATABASE_URL_WRONG: "c",
    })
  })
})

describe("validação dos valores", () => {
  async function expectValueCase(
    bad: string,
    goodKey: keyof typeof RECORD,
  ): Promise<void> {
    const dir = freshDir()
    const data = { ...RECORD, [goodKey]: bad }
    const { fetch } = fakeFetch([
      loginResponse(),
      kvResponse(data),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "value-incompatible",
    })
    expect(existsSync(join(dir, "collab.env"))).toBe(false)
  }

  test.each(["\n", "\r"])("valor com quebra de linha (%s): recusa", (bad) =>
    expectValueCase(bad, "DATABASE_URL"),
  )
  test("valor com NUL: recusa", () => expectValueCase("\0", "DATABASE_URL"))
  test("valor com apóstrofo: recusa", () =>
    expectValueCase("a'b", "DATABASE_URL"))
  test("valor vazio: recusa", () => expectValueCase("", "BETTER_AUTH_SECRET"))

  test("valor não-string: record-invalid", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([
      loginResponse(),
      kvResponse({ ...RECORD, DATABASE_URL: 42 }),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "record-invalid",
    })
  })

  test("forma do registro KV v2 diferente: record-invalid", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([
      loginResponse(),
      new Response(JSON.stringify({ data: null })),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "record-invalid",
    })
  })

  test("login sem client_token: bao-login", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([
      new Response(JSON.stringify({ auth: {} })),
      kvResponse(RECORD),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "bao-login",
    })
  })

  test("resposta não-JSON: bao-response-invalid", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([
      loginResponse(),
      new Response("<html>oops</html>"),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "bao-response-invalid",
    })
  })
})

describe("recusas de ambiente e transporte", () => {
  test("BAO_TOKEN no ambiente: recusa antes de qualquer chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({ env: envFor(dir, { BAO_TOKEN: "x" }), fetch }),
    ).rejects.toMatchObject({ code: "bao-token-forbidden" })
    expect(calls).toHaveLength(0)
  })

  test("BAO_TOKEN vazio no ambiente: recusa antes de qualquer chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({ env: envFor(dir, { BAO_TOKEN: "" }), fetch }),
    ).rejects.toMatchObject({ code: "bao-token-forbidden" })
    expect(calls).toHaveLength(0)
  })

  test("BAO_ADDR http: que não é .svc.cluster.local: recusa antes de qualquer chamada", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({ env: envFor(dir, { BAO_ADDR: "http://bao.example.com" }), fetch }),
    ).rejects.toMatchObject({ code: "bao-address-invalid" })
    expect(calls).toHaveLength(0)
  })

  test("BAO_ADDR http: com host não .svc.cluster.local: recusa", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({
        env: envFor(dir, {
          BAO_ADDR: "http://evil.svc.cluster.local.evil.com:8200",
        }),
        fetch,
      }),
    ).rejects.toMatchObject({ code: "bao-address-invalid" })
    expect(calls).toHaveLength(0)
  })

  test("timeout: a leitura desiste e recusa com motivo fixo", async () => {
    const dir = freshDir()
    const never: FetchImpl = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) reject(new Error("sem signal"))
        else if (signal.aborted)
          reject(new DOMException("aborted", "AbortError"))
        else
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          )
      })
    await expect(
      run({ env: envFor(dir), fetch: never, timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "bao-http" })
  })

  test("timeout de 10 s é o default (REQUEST_TIMEOUT_MS)", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(10_000)
    expect(MAX_RESPONSE_BYTES).toBe(64 * 1024)
  })

  test.each([301, 302, 303, 307, 308])(
    "redirect %i: nunca seguido, recusa",
    async (status) => {
      const dir = freshDir()
      const { fetch, calls } = fakeFetch([
        new Response("", {
          status,
          headers: { Location: "https://evil.example/" },
        }),
        kvResponse(RECORD),
      ])
      await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
        code: "bao-http",
      })
      // a segunda chamada (leitura do KV) jamais acontece
      expect(calls).toHaveLength(1)
    },
  )

  test("status != 200 na leitura: bao-http", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      new Response("{}", { status: 500 }),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "bao-http",
    })
    // A leitura falhou depois do login: o token ainda é revogado.
    expect(calls).toHaveLength(3)
    expect(calls[2].url).toBe(`${BAO_ADDR}/v1/auth/token/revoke-self`)
    const revokeHeaders = calls[2].init?.headers as Record<string, string>
    expect(revokeHeaders["X-Vault-Token"]).toBe("bao-token-1")
  })

  test("resposta acima de 64 KiB: recusa", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([
      loginResponse(),
      new Response(Buffer.alloc(MAX_RESPONSE_BYTES + 1, 65)),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "bao-response-too-large",
    })
  })

  test("resposta de exatamente 64 KiB: aceita", async () => {
    const dir = freshDir()
    // JSON válido de exatamente MAX_RESPONSE_BYTES: o padding vai numa
    // chave fora do registro (o data.data continua com as 3 chaves).
    const base = JSON.stringify({ data: { data: RECORD, pad: "" } })
    const needed = MAX_RESPONSE_BYTES - Buffer.byteLength(base)
    const body = base.replace('"pad":""', `"pad":"${"x".repeat(needed)}"`)
    expect(Buffer.byteLength(body)).toBe(MAX_RESPONSE_BYTES)
    const { fetch } = fakeFetch([
      loginResponse(),
      new Response(body),
      revokeResponse(),
    ])
    await run({ env: envFor(dir), fetch })
    expect(readFileSync(join(dir, "collab.env"), "utf8")).toBe(EXPECTED_FILE)
  })
})

describe("revogação do token (melhor caso)", () => {
  test("revoke-self com 500: result=ok e env file escrito", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse(RECORD),
      new Response("{}", { status: 500 }),
    ])
    await run({ env: envFor(dir), fetch })
    expect(calls).toHaveLength(3)
    expect(readFileSync(join(dir, "collab.env"), "utf8")).toBe(EXPECTED_FILE)
  })

  test("revoke-self que estoura o timeout: result=ok e env file escrito", async () => {
    const dir = freshDir()
    const calls: Call[] = []
    const neverRevoke: FetchImpl = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) reject(new Error("sem signal"))
        else if (signal.aborted)
          reject(new DOMException("aborted", "AbortError"))
        else
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          )
      })
    const fetch: FetchImpl = async (input, init) => {
      const call = calls.length
      calls.push({ url: String(input), init: init ?? undefined })
      if (call === 0) return loginResponse()
      if (call === 1) return kvResponse(RECORD)
      return neverRevoke(input, init)
    }
    await run({ env: envFor(dir), fetch, timeoutMs: 30 })
    expect(calls).toHaveLength(3)
    expect(readFileSync(join(dir, "collab.env"), "utf8")).toBe(EXPECTED_FILE)
  })

  test("registro inválido: a revogação ainda é tentada, com o token", async () => {
    const dir = freshDir()
    const { fetch, calls } = fakeFetch([
      loginResponse(),
      kvResponse({ ...RECORD, EXTRA_KEY: "x" }),
      revokeResponse(),
    ])
    await expect(run({ env: envFor(dir), fetch })).rejects.toMatchObject({
      code: "record-keys",
    })
    expect(calls).toHaveLength(3)
    expect(calls[2].url).toBe(`${BAO_ADDR}/v1/auth/token/revoke-self`)
    const revokeHeaders = calls[2].init?.headers as Record<string, string>
    expect(revokeHeaders["X-Vault-Token"]).toBe("bao-token-1")
    expect(existsSync(join(dir, "collab.env"))).toBe(false)
  })
})

describe("JWT projetado", () => {
  test("arquivo ausente: jwt-unreadable", async () => {
    const dir = freshDir()
    const { fetch } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(
      run({ env: envFor(dir, { JWT_PATH: join(dir, "nao-existe") }), fetch }),
    ).rejects.toMatchObject({ code: "jwt-unreadable" })
  })

  test("arquivo vazio: jwt-unreadable", async () => {
    const dir = freshDir()
    const env = envFor(dir)
    // envFor cria o token; esvaziá-lo DEPOIS deixa o arquivo vazio
    writeFileSync(env.JWT_PATH, "")
    const { fetch } = fakeFetch([loginResponse(), kvResponse(RECORD)])
    await expect(run({ env, fetch })).rejects.toMatchObject({
      code: "jwt-unreadable",
    })
  })
})

describe("validateBaoAddress", () => {
  test.each([
    "https://bao.example.com",
    "https://bao.example.com:8443",
    "https://openbao.vault.svc.cluster.local:8200",
    "http://openbao.vault.svc.cluster.local:8200",
    "http://openbao.vault.svc.cluster.local:8201",
    "http://openbao.vault.svc.cluster.local",
    "http://other.openbao.vault.svc.cluster.local:8200",
  ])("endereço válido: %s", (address) => {
    expect(() => validateBaoAddress(address)).not.toThrow()
  })

  test.each([
    "http://bao.example.com",
    "http://openbao.vault.svc.cluster.local.evil.com:8200",
    "http://user@openbao.vault.svc.cluster.local:8200",
    "http://openbao.vault.svc.cluster.local:8200/x",
    "http://openbao.vault.svc.cluster.local:8200?x=1",
    "http://openbao.vault.svc.cluster.local:8200#frag",
    "http://svc.cluster.local:8200",
    "http://not-cluster.example.com",
    "https://bao.example.com/",
    "https://bao.example.com/secret",
    "https://bao.example.com?x=1",
    "https://bao.example.com#frag",
    "https://user:pass@bao.example.com",
    "https://bao.example.com:8443:1",
    "https://bao.example.com\x00",
    "https://bao.example.com ",
    "",
    "ftp://bao.example.com",
  ])("endereço inválido: %j", (address) => {
    expect(() => validateBaoAddress(address)).toThrow(InitError)
  })
})

describe("validateKvPath", () => {
  test.each([
    "secret/data/cinzel/collab",
    "secret/data/example",
    "secret/data/a-b.c_d",
  ])("caminho válido: %s", (path) => {
    expect(() => validateKvPath(path)).not.toThrow()
  })

  test.each([
    "",
    "secret/data",
    "secret/prod/example",
    "secret/data/cinzel/example/..",
    "secret/data/com espaço",
    "secret/data/exemplo/\x00",
    "secret/data/exemplo?x=1",
    "get secret/data/exemplo",
  ])("caminho inválido: %j", (path) => {
    expect(() => validateKvPath(path)).toThrow(InitError)
  })
})
