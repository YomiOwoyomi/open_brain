# The image of the Open Brain server (task H2).
#
# Two stages (Gate 1 item G40). "prepare" in package.json runs tsc, which is a
# dev dependency, so the build stage installs all dependencies, builds dist/
# and then removes the dev dependencies. The runtime stage copies only what
# the server and npm run migrate need.

# --- Build stage ---
FROM node:22-bookworm-slim AS build
WORKDIR /app
# The source must be here before npm ci, because "prepare" builds it (M11).
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npm prune --omit=dev

# --- Runtime stage ---
FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# package.json gives the version (/healthz) and the npm scripts. The schema
# files and migrations/ are one folder above dist/, as scripts/migrate.mjs
# expects (G27).
COPY package.json schema.sql schema-ollama.sql ./
COPY scripts ./scripts
COPY migrations ./migrations
# The server does not need root.
USER node
# 8787: the private door. 8788: the public door (a later release).
EXPOSE 8787 8788
CMD ["node", "dist/index.js"]
