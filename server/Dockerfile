FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32 AS build
RUN apk add --no-cache openssl
WORKDIR /app
COPY packages/shared packages/shared
RUN cd packages/shared && npm ci && npm run build
COPY server server
RUN cd server && npm ci && npx prisma generate && npm run build && npm prune --omit=dev
COPY client client
RUN cd client && npm ci && npm run build

FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
RUN apk add --no-cache openssl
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
