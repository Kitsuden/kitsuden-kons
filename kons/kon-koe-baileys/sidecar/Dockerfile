# koe-baileys-sidecar: WhatsApp Web sessions for koe's whatsapp-web channel, as an unprivileged user.
#
#   docker build -t kitsuden/koe-baileys kons/kon-koe-baileys/sidecar
#   docker run -d --name koe-baileys -v koe-baileys-data:/data \
#     -e KOE_BAILEYS_TOKEN=<long random secret> -e KOE_API_URL=http://api:3000 \
#     --network <the API's network> kitsuden/koe-baileys
#
# The API reaches it with KOE_BAILEYS_URL=http://koe-baileys:3790 and the same KOE_BAILEYS_TOKEN. Do not
# publish its port to the internet. /data holds the paired numbers' keys: whoever reads it can use them.
# Tests: docker build --target test kons/kon-koe-baileys/sidecar
FROM node:22-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npx tsc -p tsconfig.json

FROM build AS test
RUN node --test dist/test/sidecar.test.js

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force \
 && mkdir -p /data && chown node:node /data
COPY --from=build /src/dist/src ./dist
USER node
ENV DATA_DIR=/data PORT=3790 NODE_ENV=production
VOLUME ["/data"]
EXPOSE 3790
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3790/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
