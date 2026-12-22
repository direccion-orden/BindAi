# Build from repository root:
#   docker build -f mcp-server/Dockerfile -t eodc-intelligence-mcp .

FROM node:22-alpine AS builder
WORKDIR /app

# Copy package manifests and install dependencies
COPY mcp-server/package.json mcp-server/package-lock.json* ./mcp-server/
WORKDIR /app/mcp-server
RUN npm ci || npm install

# Copy shared intelligence modules and mcp-server sources
WORKDIR /app
COPY src/lib/intelligence ./src/lib/intelligence
COPY src/lib/data/otros_ventas_mapping.ts ./src/lib/data/otros_ventas_mapping.ts
COPY src/lib/utils/discountEngine.ts ./src/lib/utils/discountEngine.ts
COPY src/lib/utils/clientNumber.ts ./src/lib/utils/clientNumber.ts
COPY src/lib/utils/paymentGuards.ts ./src/lib/utils/paymentGuards.ts
COPY src/lib/cfdi/parseInvoiceItems.ts ./src/lib/cfdi/parseInvoiceItems.ts
COPY src/lib/services/bankTransactionMatcher.ts ./src/lib/services/bankTransactionMatcher.ts
COPY src/lib/services/reconciliationMatchingCore.ts ./src/lib/services/reconciliationMatchingCore.ts
COPY src/types/bank.ts ./src/types/bank.ts
COPY mcp-server/tsconfig.json ./mcp-server/tsconfig.json
COPY mcp-server/src ./mcp-server/src

# Build bundle
WORKDIR /app/mcp-server
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app/mcp-server
ENV NODE_ENV=production
ENV PORT=8080

COPY mcp-server/package.json mcp-server/package-lock.json* ./
RUN (npm ci --omit=dev || npm install --omit=dev) && npm cache clean --force

COPY --from=builder /app/mcp-server/dist ./dist

USER node
EXPOSE 8080

CMD ["node", "dist/index.js"]
