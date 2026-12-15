# A backup tool holds a credential that can read an entire CRM, so the image
# is kept to what it needs: no build toolchain, no source, no dev
# dependencies, and not running as root.

FROM node:24-alpine AS build
WORKDIR /build

# Dependencies first, so a source change does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Drop everything that was only needed to compile.
RUN npm ci --omit=dev


FROM node:24-alpine AS runtime

# dumb-init so a SIGTERM reaches the process: a container killed mid-run must
# release its lock rather than leave the store locked for an hour.
RUN apk add --no-cache dumb-init

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY package.json README.md FORMAT.md LICENSE ./
# Every store is created carrying its own specification and reader, so the
# image must hold both or `init` fails.
COPY examples ./examples

# The store and the config are mounted in, and the container writes only to
# the store. Running as the existing unprivileged node user means a bug here
# cannot write anywhere else on the host.
RUN mkdir -p /store && chown -R node:node /store
USER node

VOLUME ["/store"]

ENTRYPOINT ["dumb-init", "--", "node", "/app/dist/main.js"]
CMD ["--help"]
