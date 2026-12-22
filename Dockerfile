FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# Reuse the locked install without a second registry request or shipping dev tools.
FROM deps AS runtime-deps
RUN npm prune --omit=dev --offline --ignore-scripts --no-audit --no-fund

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Standalone runtime image for body-lab-api-nest; Postgres/Redis/auth hosts are injected via env.
COPY package*.json ./
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY src/database/migrations ./dist/database/migrations
EXPOSE 3020
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3020)+'/health').then(async r=>{if(!r.ok||(await r.json()).service!=='body-lab')process.exit(1)}).catch(()=>process.exit(1))"
CMD ["sh", "-c", "node dist/database/migrate.js && node dist/main.js"]
