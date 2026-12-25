FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY client ./client
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ARG REVISION=local
LABEL service="incubator-factchecker" \
      org.opencontainers.image.source="https://github.com/tribumirkov/factchecker" \
      org.opencontainers.image.revision="${REVISION}"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4173 FACTCHECKER_REVISION=${REVISION}
WORKDIR /app
RUN mkdir /data && chown node:node /data
RUN rm -r /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY client/index.html client/privacy.html client/terms.html client/style.css client/pcm.js client/google-g.png ./client/
COPY server ./server
EXPOSE 4173
USER node
CMD ["node", "server/index.js"]
