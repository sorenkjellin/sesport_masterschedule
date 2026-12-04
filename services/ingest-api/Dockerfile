# The ingest API: the service (default) and the copy job (MODE=copy) share this image.
# Built by Cloud Build from this folder (scripts/deploy-ingest-api.sh). No dependencies.
FROM node:24-trixie-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
CMD ["node", "src/main.js"]
