#!/usr/bin/env node
// Ler o registro do OpenBao do hub e escrever o env file no tmpfs.
// Node puro, sem dependências.
//
// Roda como initContainer com a MESMA imagem do hub:
//   command: ["node", "/app/deploy/collab/bao-init.mjs"]
// O JWT projetado do ServiceAccount do hub é usado só por este processo;
// BAO_TOKEN em ambiente é recusado (fail closed). Nenhum log imprime valor,
// token ou JWT: a saída é só `result=ok` ou `result=FAIL reason=<código>`.
//
// Contrato:
//   - login: POST {BAO_ADDR}/v1/auth/kubernetes/login com
//     {"role": "<role>", "jwt": <JWT do arquivo>};
//   - leitura: GET {BAO_ADDR}/v1/<KV_PATH> com o token devolvido;
//   - revogação: POST {BAO_ADDR}/v1/auth/token/revoke-self com o token,
//     depois da leitura e antes do env file (mesmo timeout, redirect manual
//     e User-Agent; melhor caso — falha ou status != 2xx não muda o resultado
//     nem o exit code e nada é logado; acontece também se a validação do
//     registro falhar depois da leitura);
//   - validação, igualdade estrita de chaves: o registro tem exatamente
//     BETTER_AUTH_SECRET, DATABASE_AUTH_TOKEN e DATABASE_URL; nenhum valor
//     vazio; nenhum com \0, quebra de linha ou apóstrofo;
//   - recusas: BAO_TOKEN no ambiente (mesmo vazio), BAO_ADDR/BAO_ROLE/
//     BAO_KV_PATH ausentes ou inválidos (erro que nomeia a variável),
//     BAO_ADDR que não seja https: nem http: com host .svc.cluster.local
//     (e outras malformações),
//     redirect (nunca seguidos), resposta acima de 64 KiB, timeout de 10 s;
//   - saída: env file 0600 no emptyDir (medium: Memory) em
//     /bao-env/collab.env, que o container do app lê por fileKeyRef; o
//     container do app não monta o volume.
//
// Endereços aceitos: `https:` (qualquer origem válida) ou, para `http:`,
// host terminando em `.svc.cluster.local` (rota in-cluster, tls_disable).
// Qualquer outro `http:` é recusado.
//
// Configuração vem do env, sem default privado: BAO_ADDR (obrigatória),
// BAO_ROLE (obrigatória) e BAO_KV_PATH (obrigatória, formato
// `secret/data/<caminho>`). JWT_PATH e ENV_PATH mantêm defaults neutros.
// Sem uma delas, o script sai com erro controlado que nomeia a variável
// (`result=FAIL reason=<VAR>-missing`) e não imprime valor nenhum.
//
// Formato do env file: `KEY='value'` (uma linha por chave, ordenado) — o
// MESMO do script de referência (openssl/OpenBao), que roda em produção
// com o fileKeyRef do kubelet; a recusa de apóstrofo nos valores torna as
// aspas desambíguas.

import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

// Defaults neutros para o caminho do JWT projetado (o padrão do cluster) e
// para o env file (o caminho do fileKeyRef do kubelet). A role, o caminho
// KV e o endereço NÃO têm default privado: vêm do env (ver run).
export const DEFAULT_JWT_PATH = "/var/run/secrets/bao/token"
export const DEFAULT_ENV_PATH = "/bao-env/collab.env"
export const REQUEST_TIMEOUT_MS = 10_000
export const MAX_RESPONSE_BYTES = 64 * 1024
// Exatamente as chaves do registro KV do hub. O hub as lê em src/server/env.node.ts (APP_URL/BETTER_AUTH_SECRET/DATABASE_URL
// obrigatórias) e src/server/db/client.libsql.ts (DATABASE_AUTH_TOKEN).
export const EXPECTED_KEYS = Object.freeze([
  "BETTER_AUTH_SECRET",
  "DATABASE_AUTH_TOKEN",
  "DATABASE_URL",
])
// User-Agent explícito (convenção do cluster). O proxy público (Cloudflare)
// que responde 403 para o UA padrão fica no caminho público; in-cluster ele
// não existe.
const USER_AGENT = "cinzel-collab-bao-init"

/** Motivo fixo de falha (fail closed). O nome é o token do log. */
export class InitError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export function validateBaoAddress(address) {
  if (
    typeof address !== "string" ||
    address.length === 0 ||
    address.includes("?") ||
    address.includes("#") ||
    address.includes("\\") ||
    address.includes("%") ||
    address.endsWith("/")
  ) {
    throw new InitError("bao-address-invalid")
  }
  for (const ch of address) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f)
      throw new InitError("bao-address-invalid")
  }
  let url
  try {
    url = new URL(address)
  } catch {
    throw new InitError("bao-address-invalid")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new InitError("bao-address-invalid")
  }
  if (
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new InitError("bao-address-invalid")
  }
  // http: SOMENTE rota in-cluster: host terminando em `.svc.cluster.local`
  // (OpenBao com tls_disable). Qualquer outro http: é recusado.
  if (url.protocol === "http:") {
    if (!url.hostname.toLowerCase().endsWith(".svc.cluster.local")) {
      throw new InitError("bao-address-invalid")
    }
  }
  if (url.hostname.length === 0) {
    throw new InitError("bao-address-invalid")
  }
  // autoridade exata host[:porta] (netloc reconstruído deve bater com o
  // bruto, em minúsculas)
  const authority =
    url.port === "" ? url.hostname : `${url.hostname}:${url.port}`
  if (authority.toLowerCase() !== url.host.toLowerCase()) {
    throw new InitError("bao-address-invalid")
  }
}

// Variável obrigatória do env: ausência ou vazia → erro que nomeia a
// variável (nunca o valor), antes de qualquer chamada.
function requiredEnv(env, name) {
  const value = env[name]
  if (typeof value !== "string" || value.length === 0) {
    throw new InitError(`${name}-missing`)
  }
  return value
}

// Caminho KV obrigatório, no formato secret/data/<caminho> (o caminho é uma
// sequência de segmentos não vazios de [A-Za-z0-9._-], separados por "/").
const KV_PATH_PATTERN =
  /^secret\/data\/[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/

export function validateKvPath(path) {
  if (typeof path !== "string" || !KV_PATH_PATTERN.test(path)) {
    throw new InitError("BAO_KV_PATH-invalid")
  }
}

function rejectValue(value) {
  if (
    value.length === 0 ||
    value.includes("\0") ||
    value.includes("\n") ||
    value.includes("\r") ||
    value.includes("'")
  ) {
    throw new InitError("value-incompatible")
  }
}

/** Lê o corpo limitando o total a maxBytes (a resposta maior é recusada). */
async function readCapped(body, maxBytes) {
  if (body === null) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new InitError("bao-response-too-large")
      chunks.push(value)
    }
  } catch (err) {
    try {
      await reader.cancel()
    } catch {
      // stream já abortado (timeout/rede): nada a liberar
    }
    throw err
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

/**
 * Um HTTP com fail closed: status != 200 (redirects inclusive — redirect:
 * "manual" nunca segue), timeout, falha de rede, resposta não-JSON e corpo
 * acima do teto viram o motivo fixo correspondente; nunca o conteúdo.
 */
async function requestJson(
  address,
  method,
  path,
  body,
  token,
  fetchImpl,
  timeoutMs,
) {
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new InitError("bao-timeout-invalid")
  }
  const url = `${address.replace(/\/+$/, "")}/v1/${path.replace(/^\/+/, "")}`
  const headers = { "User-Agent": USER_AGENT }
  if (token !== undefined) headers["X-Vault-Token"] = token
  let payload
  if (body !== undefined) {
    headers["Content-Type"] = "application/json"
    payload = JSON.stringify(body)
  }
  let raw
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body: payload,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    raw = await readCapped(response.body, MAX_RESPONSE_BYTES)
    if (response.status !== 200) {
      throw new InitError("bao-http")
    }
  } catch (err) {
    if (err instanceof InitError) throw err
    // timeout, DNS, TLS, conexão: um motivo fixo, sem detalhe
    throw new InitError("bao-http")
  }
  let parsed
  try {
    parsed = JSON.parse(raw.toString("utf8"))
  } catch {
    throw new InitError("bao-response-invalid")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InitError("bao-response-invalid")
  }
  return parsed
}

async function login(address, jwt, role, fetchImpl, timeoutMs) {
  const payload = await requestJson(
    address,
    "POST",
    "auth/kubernetes/login",
    { role, jwt },
    undefined,
    fetchImpl,
    timeoutMs,
  )
  const auth = payload.auth
  if (typeof auth !== "object" || auth === null || Array.isArray(auth)) {
    throw new InitError("bao-login")
  }
  const token = auth.client_token
  if (typeof token !== "string" || token.length === 0) {
    throw new InitError("bao-login")
  }
  return token
}

async function readRecord(address, token, kvPath, fetchImpl, timeoutMs) {
  const payload = await requestJson(
    address,
    "GET",
    kvPath,
    undefined,
    token,
    fetchImpl,
    timeoutMs,
  )
  const outer = payload.data
  if (typeof outer !== "object" || outer === null || Array.isArray(outer)) {
    throw new InitError("record-invalid")
  }
  const data = outer.data
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new InitError("record-invalid")
  }
  // Igualdade estrita de chaves: nem uma a mais, nem uma a menos.
  const expected = [...EXPECTED_KEYS].sort()
  const keys = Object.keys(data).sort()
  if (keys.length !== expected.length) throw new InitError("record-keys")
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] !== expected[i]) throw new InitError("record-keys")
  }
  const clean = {}
  for (const key of expected) {
    const value = data[key]
    if (typeof value !== "string") throw new InitError("record-invalid")
    rejectValue(value)
    clean[key] = value
  }
  return clean
}

/**
 * Revogação do token emitido (POST /v1/auth/token/revoke-self): mesmo
 * transporte de requestJson (token no header, timeout, redirect manual,
 * User-Agent), mas o endpoint responde 204 SEM CORPO, então nenhum
 * corpo é lido nem validado — todo 2xx vale; o resto é o motivo fixo
 * bao-http.
 */
async function revokeSelf(address, token, fetchImpl, timeoutMs) {
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new InitError("bao-timeout-invalid")
  }
  const url = `${address.replace(/\/+$/, "")}/v1/auth/token/revoke-self`
  let response
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "User-Agent": USER_AGENT,
        "X-Vault-Token": token,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    // timeout, DNS, TLS, conexão: um motivo fixo, sem detalhe
    throw new InitError("bao-http")
  }
  if (response.status < 200 || response.status >= 300) {
    throw new InitError("bao-http")
  }
}

/**
 * Revogação de melhor caso: falha (timeout, rede, status != 2xx) não
 * muda o resultado nem o exit code e nada é logado — o token já foi
 * usado e expira sozinho, e a leitura validou tudo o que o processo
 * consome.
 */
async function bestEffortRevoke(address, token, fetchImpl, timeoutMs) {
  try {
    await revokeSelf(address, token, fetchImpl, timeoutMs)
  } catch {
    // melhor caso: nada é logado sobre a revogação
  }
}

function writeOpenFlags() {
  const c = constants
  return c.O_WRONLY | c.O_CREAT | c.O_EXCL | (c.O_NOFOLLOW ?? 0)
}

function ensureDirectory(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // lstat (não stat): um link simbólico não vale como diretório
    if (!lstatSync(dir).isDirectory()) throw new InitError("write-incomplete")
  } catch (err) {
    if (err instanceof InitError) throw err
    throw new InitError("write-incomplete")
  }
}

function writeEnvFile(envPath, data) {
  // `KEY='value'`: o formato do script de referência (openssl/OpenBao), que
  // roda em produção com o fileKeyRef do kubelet (as aspas não aparecem nos
  // valores — recusados acima —, então o formato é desambíguo).
  const lines = [...EXPECTED_KEYS].sort().map((key) => `${key}='${data[key]}'`)
  const payload = Buffer.from(`${lines.join("\n")}\n`, "utf8")
  ensureDirectory(dirname(envPath))
  const temporary = `${envPath}.partial`
  for (const stale of [envPath, temporary]) {
    try {
      rmSync(stale)
    } catch (err) {
      if (typeof err === "object" && err !== null && err.code !== "ENOENT") {
        throw new InitError("write-incomplete")
      }
    }
  }
  let fd
  try {
    fd = openSync(temporary, writeOpenFlags(), 0o600)
    let view = payload
    while (view.length > 0) {
      const written = writeSync(fd, view)
      if (written <= 0) throw new InitError("write-incomplete")
      view = view.subarray(written)
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    // 0600 ainda que o umask do pod seja frouxo
    chmodSync(temporary, 0o600)
    renameSync(temporary, envPath)
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // fd já fechado
      }
    }
    // Fail closed: nem com erro o .partial pode ficar para trás (a falha de
    // limpeza tem prioridade sobre o erro original).
    try {
      rmSync(temporary, { force: true })
    } catch {
      throw new InitError("write-cleanup-failed")
    }
    if (err instanceof InitError) throw err
    throw new InitError("write-incomplete")
  }
}

export async function run(opts = {}) {
  const env = opts.env ?? process.env
  const fetchImpl = opts.fetch ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS
  // "in" (não o valor): a chave PRESENTE, mesmo vazia, é recusa
  if ("BAO_TOKEN" in env) throw new InitError("bao-token-forbidden")
  // Config obrigatória, sem default privado: ausência ou vazia aborta com
  // erro que nomeia a variável, antes de qualquer chamada.
  const address = requiredEnv(env, "BAO_ADDR")
  const role = requiredEnv(env, "BAO_ROLE")
  const kvPath = requiredEnv(env, "BAO_KV_PATH")
  validateBaoAddress(address)
  validateKvPath(kvPath)
  const jwtPath = env.JWT_PATH ?? DEFAULT_JWT_PATH
  const envPath = env.ENV_PATH ?? DEFAULT_ENV_PATH
  let jwt
  try {
    jwt = (await readFile(jwtPath, "utf8")).trim()
  } catch {
    throw new InitError("jwt-unreadable")
  }
  if (jwt.length === 0) throw new InitError("jwt-unreadable")
  const token = await login(address, jwt, role, fetchImpl, timeoutMs)
  let data
  try {
    data = await readRecord(address, token, kvPath, fetchImpl, timeoutMs)
  } catch (err) {
    // A validação (ou a própria leitura) falhou depois da emissão do
    // token: revoga do mesmo modo e propaga o motivo original.
    await bestEffortRevoke(address, token, fetchImpl, timeoutMs)
    throw err
  }
  // Depois da leitura, antes de escrever o env file.
  await bestEffortRevoke(address, token, fetchImpl, timeoutMs)
  writeEnvFile(envPath, data)
}

export async function main() {
  try {
    await run({})
  } catch (err) {
    const code = err instanceof InitError ? err.code : "unexpected"
    process.stderr.write(`result=FAIL reason=${code}\n`)
    process.exitCode = 1
    return
  }
  process.stdout.write("result=ok\n")
}

// Só roda quando executado diretamente (`node /app/deploy/collab/bao-init.mjs`);
// importado pelos testes, o módulo não tem efeito colateral.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main()
}
