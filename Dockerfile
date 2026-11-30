# The major of Node follows .nvmrc; the minor of Node and the release of Alpine are pinned, their patches are not.
ARG NODE_IMAGE=node:26.13-alpine3.24

FROM ${NODE_IMAGE} AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}

ENV NODE_ENV=production
ENV TZ=UTC

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY migrations ./migrations
COPY public ./public
COPY scripts ./scripts
COPY src ./src

# An empty named volume mounted here takes the owner of the folder: the process writes its files as node.
RUN mkdir upload && chown node:node upload

USER node

EXPOSE 4173

CMD ["node", "src/server.js", "--host=0.0.0.0"]
