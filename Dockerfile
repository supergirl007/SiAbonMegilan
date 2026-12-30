# Stage 1: Build
FROM node:20-slim AS builder

WORKDIR /app

# Copy package files
COPY package.json package-lock.json ./

# Install dependencies
RUN npm ci

# Copy source code
COPY . .

# Build frontend (Vite) and backend (esbuild)
RUN npm run build

# Stage 2: Production
FROM node:20-slim AS production

WORKDIR /app

# Copy package files for production dependencies
COPY package.json package-lock.json ./

# Install only production dependencies
RUN npm ci --omit=dev

# Copy built assets from builder stage
COPY --from=builder /app/dist ./dist

# Ensure SQLite data directory exists for Coolify persistent volume mount
RUN mkdir -p /app/data

# Expose port
EXPOSE 80

ENV NODE_ENV=production
ENV PORT=80
ENV SQLITE_DB_PATH=/app/data/database.sqlite

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://localhost:80/healthz').then(r=>{process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"

# Start the server
CMD ["node", "dist/server.cjs"]
