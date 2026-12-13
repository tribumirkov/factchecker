FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY client ./client
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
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
