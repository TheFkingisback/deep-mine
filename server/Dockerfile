FROM node:22.24.0-alpine3.24@sha256:c61d3350ca158f233d0089b94230c2225bbad04cf25d7c7b9f7dd1a113ff8a75 AS build
RUN apk upgrade --no-cache && apk add --no-cache openssl
WORKDIR /app
COPY packages/shared packages/shared
RUN cd packages/shared && npm ci && npm run build
COPY server server
RUN cd server && npm ci && npx prisma generate && npm run build && npm prune --omit=dev
COPY client client
RUN cd client && npm ci && npm run build

# Keep npm, Corepack and their bundled dependencies out of the runtime.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
RUN apk upgrade --no-cache && apk add --no-cache libstdc++ \
    'busybox>=1.37.0-r35' 'musl>=1.2.6-r3' 'openssl>=3.5.10-r0' \
    'libssl3>=3.5.10-r0' 'libcrypto3>=3.5.10-r0' \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app/server
COPY --from=build /app/server/package.json ./
COPY --from=build /app/server/node_modules ./node_modules
COPY --from=build /app/server/dist ./dist
COPY --from=build /app/server/sql ./sql
COPY --from=build /app/server/scripts/migrate.mjs ./scripts/
COPY --from=build /app/packages/shared/dist /app/packages/shared/dist
COPY --from=build /app/packages/shared/package.json /app/packages/shared/
COPY --from=build /app/client/dist /app/public
USER node
ENV NODE_ENV=production PORT=9001
EXPOSE 9001
CMD ["node","dist/main.js"]
