FROM node:22-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/db/package.json packages/db/
COPY apps/server/package.json apps/server/
COPY apps/runner/package.json apps/runner/
COPY apps/web/package.json apps/web/

FROM base AS web
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

# One image for the backend and the runner. A deployment picks one by its command.
FROM base
# The runner downloads repositories with it.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production HOST=0.0.0.0
RUN npm ci --ignore-scripts --omit=dev && npm cache clean --force
COPY packages packages
# The backend checks the addresses of models as the sandbox's proxy does. For hosted sandboxes, that
# proxy runs beside the runner, and the files also say which image of a sandbox fits.
COPY sandbox sandbox
COPY apps/server apps/server
COPY apps/runner apps/runner
COPY --from=web /app/apps/web/dist apps/web/dist
USER node
EXPOSE 3100
ENTRYPOINT ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning"]
CMD ["apps/server/src/main.ts"]
