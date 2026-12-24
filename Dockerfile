# Multi-stage build for efficient container size
FROM node:22-alpine AS builder

ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

WORKDIR /app

COPY package*.json ./
RUN npm ci --ignore-scripts

COPY . .
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-alpine AS production

RUN apk -U upgrade --no-cache

RUN addgroup -g 1001 -S abm && \
    adduser -S abm -u 1001 -G abm

WORKDIR /app

# Apache-2.0 asks that anyone who gets the image also gets the licence and notices.
COPY LICENSE NOTICE ./

COPY --from=builder /app/package.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

RUN chown -R abm:abm /app

# Remove bundled npm/npx from the runtime image - not needed at runtime; CMD
# runs node directly, and this trims a class of Trivy findings against npm's
# own bundled dependencies in the base image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

USER abm

# stdio only: the Cititec MCP host runs one container per connection
# (docker run --rm -i) with the service's env file
# (ABM_ORGS and each organisation's ABM_<NAME>_CLIENT_ID, _KEY_ID, _PRIVATE_KEY). There is no HTTP listener.
ENV NODE_ENV=production
ENV LOG_LEVEL=info
ENV MCP_TRANSPORT=stdio

CMD ["node", "dist/index.js"]

ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

LABEL version="${VERSION}"
LABEL description="ABM MCP Server - Model Context Protocol server for Apple Business Manager (multi-organisation)"
LABEL org.opencontainers.image.title="abm-mcp"
LABEL org.opencontainers.image.description="Model Context Protocol server for Apple Business Manager: devices, MDM server assignment and AppleCare coverage across several organisations; assignments are approval-gated writes"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.created="${BUILD_DATE}"
LABEL org.opencontainers.image.revision="${COMMIT_SHA}"
LABEL org.opencontainers.image.source="https://github.com/Cititec-Pty-Ltd/abm-mcp"
LABEL org.opencontainers.image.vendor="Cititec Pty Ltd"
LABEL org.opencontainers.image.licenses="Apache-2.0"
