FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build:check

FROM docker:28-cli AS docker-cli
FROM node:24-bookworm-slim AS studio
WORKDIR /app
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /app/.validation-dist ./dist
COPY server.mjs ./
COPY server ./server
COPY src/domain.ts src/descriptive-metadata.ts src/workspace.ts src/blob-location.ts src/asset-policy.ts src/iso-metadata.ts src/formats.ts ./src/
COPY scripts/studio-identity.mjs scripts/studio-vault.mjs ./scripts/
COPY scripts/activate-release.mjs scripts/start-container.mjs ./scripts/
COPY config/sources.example.json config/sources.folders.example.json ./config/
COPY README.md INSTALLATION.md ./
COPY docs/AUTOMATION-API.md docs/PUBLISHING.md ./docs/
ENV STUDIO_DIST=/assets/live STUDIO_HOST=0.0.0.0 PORT=5182
WORKDIR /state
EXPOSE 5182
CMD ["node", "/app/scripts/start-container.mjs"]

# Encrypted storage: the default image carries JDK 21 and checksum-pinned H2 2.4.240 so every saved connection, key,
# receipt, job and draft is sealed in an embedded H2 database. `workspace-h2` stays as an alias for existing overrides.
FROM eclipse-temurin:21-jdk-jammy AS workspace-java
FROM studio AS workspace-h2
COPY --from=workspace-java /opt/java/openjdk /opt/java/openjdk
RUN install -d -m 0755 /opt/studio-h2
ADD --chmod=0444 --checksum=sha256:29b70e427cc1c40cdc376283adbb0cc62853073797bb5fe5761f81fe73d57ce0 https://repo.maven.apache.org/maven2/com/h2database/h2/2.4.240/h2-2.4.240.jar /opt/studio-h2/h2.jar
COPY scripts/WorkspaceDraft.java scripts/VaultServer.java /app/scripts/
ENV JAVA_HOME=/opt/java/openjdk STUDIO_H2_JAR=/opt/studio-h2/h2.jar STUDIO_H2_DIRECTORY=/state/h2

FROM workspace-h2 AS default-runtime
