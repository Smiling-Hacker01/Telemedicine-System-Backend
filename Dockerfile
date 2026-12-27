# Multi-stage production Dockerfile for Divish Telemedicine Backend
# One image runs the API (default), the job worker (node dist/worker.js),
# database migrations (prisma migrate deploy) and admin creation
# (node dist/cli/create-admin.js).
# Stage 1: Build & Prune
FROM node:22-alpine AS builder

WORKDIR /app

# Install build dependencies
RUN apk add --no-cache python3 make g++

COPY package*.json ./
COPY tsconfig*.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma/

RUN npm ci

COPY src ./src/

# prisma.config.ts reads DATABASE_URL; generating the client never connects,
# so a placeholder serves when no build argument is given. It is not kept
# in the image: the real address comes from the environment at run time.
ARG DATABASE_URL
RUN DATABASE_URL="${DATABASE_URL:-postgresql://build:build@localhost:5432/build}" npx prisma generate
RUN npm run build

# Drop development dependencies (the Prisma CLI is a runtime dependency:
# the image applies migrations)
RUN npm prune --omit=dev

# Stage 2: Minimal Production Runtime
FROM node:22-alpine AS runner

WORKDIR /app

# Security: Run as non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 divish -G nodejs

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0

COPY package*.json ./
COPY prisma.config.ts ./
COPY prisma ./prisma/
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# Fonts for generated PDFs (Noto Sans + Noto Sans Devanagari, OFL).
COPY assets ./assets

USER divish

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/healthz || exit 1

CMD ["node", "dist/server.js"]
