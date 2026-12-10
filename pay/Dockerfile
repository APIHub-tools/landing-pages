# lp-pay for our own servers (see SERVER.md). Node with its built-in SQLite: there is no package to install.
# Build from this folder: docker build -t lp-pay pay/
FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
WORKDIR /app
COPY package.json products.json ./
COPY src ./src
COPY server ./server
# The buyers list lives in /data: mount a volume there.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server/main.mjs"]
