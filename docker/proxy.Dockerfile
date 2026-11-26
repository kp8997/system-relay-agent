FROM --platform=$BUILDPLATFORM node:22-alpine AS builder

WORKDIR /app
RUN printf '{"name":"system-relay-proxy","private":true,"type":"module"}\n' > package.json \
  && npm install --no-save typescript@5.8.3 @types/node@22.15.17

COPY src/proxy ./src/proxy

RUN ./node_modules/.bin/tsc \
    --target ES2022 \
    --lib ES2022 \
    --module NodeNext \
    --moduleResolution NodeNext \
    --strict \
    --noUncheckedIndexedAccess \
    --esModuleInterop \
    --skipLibCheck \
    --forceConsistentCasingInFileNames \
    --isolatedModules \
    --rootDir src \
    --outDir dist \
    --types node \
    src/proxy/index.ts src/proxy/server.ts src/proxy/allowlist.ts

FROM node:22-alpine AS runtime

WORKDIR /app
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production
ENV PROXY_HOST=0.0.0.0
ENV PROXY_PORT=3128

EXPOSE 3128
USER node

CMD ["node", "dist/proxy/index.js"]
