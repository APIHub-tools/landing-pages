# The whole course product in one image: the pay service and the sale page it serves.
# Node with its built-in SQLite: there is no package to install. How it runs: deploy/README.md.
# Build from the repo root: docker build -f pay/Dockerfile --build-arg REVISION=$(git rev-parse HEAD) .
FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 SITE_DIR=/app/site DATA_DIR=/data BACKUP_DIR=/backups
WORKDIR /app
COPY pay/package.json pay/products.json ./
COPY pay/src ./src
COPY pay/server ./server
# The pages sit at the root of their own domain: the course page is "/", and its "../assets/" links are "/assets/".
COPY site/course ./site
COPY site/assets ./site/assets
COPY site/favicon.ico ./site/
# The buyers list (/data) and its daily snapshots (/backups) are folders of the server, mounted here.
RUN mkdir /data /backups && chown node:node /data /backups
USER node
EXPOSE 8080 8081
# A process that hangs or cannot read its database turns "unhealthy"; deploy/update.sh restarts it.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -T 4 -O /dev/null "http://127.0.0.1:${PORT}/healthz"
# Last, so that a new commit with the same files reuses every layer above.
ARG REVISION=dev
ENV REVISION=$REVISION
CMD ["node", "--disable-warning=ExperimentalWarning", "server/main.mjs"]
