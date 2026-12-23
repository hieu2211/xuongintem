FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.js ./
COPY bot ./bot
COPY db ./db
COPY public ./public
COPY deploy ./deploy
RUN mkdir cache_barcodes && chown node:node cache_barcodes
USER node
CMD ["node", "server.js"]
