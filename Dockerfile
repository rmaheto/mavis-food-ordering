# Runtime image: dependencies from the lockfile, TypeScript run directly by Node.
FROM docker.io/library/node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
RUN find src -name '*.test.ts' -delete

COPY db/migrations ./db/migrations

RUN mkdir -p -m 0755 /etc/ssl/rds
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b --chmod=0444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem
USER node
RUN test -x /etc/ssl && test -x /etc/ssl/rds && test -r /etc/ssl/rds/global-bundle.pem && ! test -w /etc/ssl/rds/global-bundle.pem && node -e 'require("node:fs").readFileSync("/etc/ssl/rds/global-bundle.pem")'
EXPOSE 8080

# The migration command is run deliberately by overriding this command:
#   node src/migration.ts
CMD ["node", "src/main.ts"]
