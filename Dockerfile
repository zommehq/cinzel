FROM oven/bun:1.4.2 AS build
WORKDIR /app
COPY package.json bun.lock ./
# better-sqlite3 is a devDependency (in-memory tests). Its install script
# compiles with node-gyp and is not used by `vite build` or the runtime.
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build

FROM oven/bun:1.4.2 AS runtime
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY --from=build /app/dist/node ./dist/node
COPY server ./server
COPY scripts/migrate-libsql.ts ./scripts/migrate-libsql.ts
COPY scripts/lib/redact.ts scripts/lib/private-sqlite.ts ./scripts/lib/
COPY drizzle ./drizzle
RUN mkdir -p /data && chown bun:bun /data
USER bun
VOLUME /data
ENV DATABASE_URL=file:/data/cinzel.db
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e 'const response = await fetch("http://127.0.0.1:" + (process.env.PORT ?? "3000") + "/health"); if (!response.ok) process.exit(1)'
CMD ["bun", "server/index.ts"]
