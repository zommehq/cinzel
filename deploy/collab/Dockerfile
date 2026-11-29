# Hub colaborativo cinzel-collab — imagem privada
# ghcr.io/zommehq/cinzel-collab, publicada pelo CI (.github/workflows/
# collab-image.yml) e pinada por digest no Deployment (images: da
# kustomization). Contexto de build: a raiz do repositório.
#
# Runtime: Node >= 22 — o Hocuspocus 4.7.1 não roda em Bun (importa
# crossws/adapters/node, que recusa o Bun). O bundle `dist/collab/main.mjs`
# sai de `bun run build:collab` (vite.config.collab.ts) e roda com `node`.
#
# Externas: o vite.config.collab.ts mantém TODAS as dependências npm
# externas no bundle (rollupOptions.external); em runtime o processo
# resolve @hocuspocus/server, @libsql/client, drizzle-orm, better-auth,
# ws, yjs e afins do node_modules — por isso a imagem leva o node_modules
# de produção.
#
# Nativas: o binding `libsql` do @libsql/client escolhe a variante pela
# libc em runtime (libsql/index.js + @neon-rs/load: linux-x64-musl em
# musl). O install de produção é forçado a linux/x64/musl
# (--os/--cpu/--libc); a arquitetura do runner local já instala as outras
# variantes no dev install, então a variante que o node:22-alpine (musl)
# resolve em runtime está sempre presente.
#
# bootstrap de segredos: o estágio de runtime inclui também
# deploy/collab/bao-init.mjs, que roda como initContainer COM A MESMA
# IMAGEM (`command: ["node", "/app/deploy/collab/bao-init.mjs"]`) e escreve
# o env file 0600 lido pelo container do app via fileKeyRef.

FROM oven/bun:1.4.2-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f AS build
WORKDIR /app
COPY package.json bun.lock ./
# --ignore-scripts segue o Dockerfile da raiz: nenhum pacote do lockfile
# precisa de script de install no build (better-sqlite3, que compila com
# node-gyp, é devDependency e não entra no bundle do hub). O estágio roda
# na arquitetura do runner (o index multi-arq escolhe); o bundle sai
# puro JS, independente de plataforma.
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build:collab
# node_modules de produção para o runtime: as externas do bundle se
# resolvem daqui em runtime. --os/--cpu/--libc forçam a meta
# linux-x64-musl (a variante @libsql/linux-x64-musl do @libsql/client)
# além das variantes do runner instaladas no dev install (mesmo stage),
# garantindo a variante da plataforma do build do runtime (CI = amd64,
# o alvo de produção).
RUN bun install --frozen-lockfile --production --ignore-scripts \
    --os=linux --cpu=x64 --libc=musl

# Runtime Node 22: o digest é o do index multi-arq; a CI builda com
# platform=linux/amd64, então o build resolve a variante amd64 (alvo de
# produção).
FROM node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914
# Liga o pacote do GHCR ao repositório, para ele herdar as permissões dele.
LABEL org.opencontainers.image.source=https://github.com/zommehq/cinzel
WORKDIR /app
COPY --from=build /app/dist/collab ./dist/collab
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/deploy/collab/bao-init.mjs ./deploy/collab/bao-init.mjs
ENV NODE_ENV=production \
    COLLAB_PORT=8080
EXPOSE 8080
USER node
# Sonda: GET /collab/health responde 200 (src/server/collab/hub.ts,
# onRequest). O Deployment usa as mesmas probes.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e 'fetch("http://127.0.0.1:" + (process.env.COLLAB_PORT ?? "8080") + "/collab/health").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
CMD ["node", "dist/collab/main.mjs"]
