# Multi-stage image for Zeabur. The runtime is a slim Node process + SQLite
# (no wrangler/workerd) so it fits on a 4GB dedicated server.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.6 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Drop wrangler so workerd is never downloaded or built on a 4GB host.
RUN node --input-type=module -e "import fs from 'node:fs'; const p=JSON.parse(fs.readFileSync('package.json','utf8')); if (p.devDependencies) { delete p.devDependencies.wrangler; delete p.devDependencies.concurrently; } fs.writeFileSync('package.json', JSON.stringify(p,null,2));"
RUN pnpm install --ignore-scripts
RUN pnpm rebuild esbuild
COPY . .
RUN pnpm run build
RUN npm install -g esbuild@0.25.12 \
  && esbuild src/server/index.ts --bundle --platform=node --format=esm --outfile=dist-server/app.mjs

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV DATA_DIR=/data
ENV PORT=8080
ENV HOST=0.0.0.0
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server/app.mjs ./dist-server/app.mjs
COPY --from=build /app/src/server/schema.sql ./src/server/schema.sql
COPY scripts/node-server.mjs ./scripts/node-server.mjs
EXPOSE 8080
CMD ["node", "scripts/node-server.mjs"]
