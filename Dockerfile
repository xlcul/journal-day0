FROM node:22-alpine

RUN apk add --no-cache openssl

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY server ./server
COPY public ./public
COPY bin ./bin
COPY scripts ./scripts

VOLUME ["/app/data", "/app/certs"]
EXPOSE 3456

ENV PORT=3456
ENV HOST=0.0.0.0
ENV HTTPS=true
ENV JOURNAL_DATA_DIR=/app/data

CMD ["node", "server/index.js"]
