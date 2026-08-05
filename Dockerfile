FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache bash curl

FROM base AS deps
COPY package.json package-lock.json* ./
RUN npm install

FROM deps AS build
COPY . .
RUN npx prisma generate && npm run build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY package.json ./
COPY prisma ./prisma
COPY scripts ./scripts
COPY tsconfig.json ./
# Served at /docs and /openapi.yaml — the runtime reads this file, it is not compiled in.
COPY openapi.yaml ./
EXPOSE 3000
CMD ["node", "dist/main.js"]
