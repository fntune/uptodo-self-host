FROM node:22-bookworm-slim
ARG UPTODO_INSTALL_FFMPEG=0
RUN if [ "$UPTODO_INSTALL_FFMPEG" = 1 ]; then apt-get update && apt-get install -y --no-install-recommends ffmpeg && apt-get clean; fi
ARG UPTODO_INSTALL_DOCUMENT_TOOLS=0
RUN if [ "$UPTODO_INSTALL_DOCUMENT_TOOLS" = 1 ]; then apt-get update && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng && apt-get clean; fi
RUN corepack enable && corepack prepare pnpm@10.17.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json index.ts ./
COPY cloud/package.json cloud/package.json
COPY editor/package.json editor/package.json
COPY icons/package.json icons/package.json
COPY protocol/package.json protocol/package.json
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile
COPY cloud cloud
COPY editor editor
COPY icons icons
COPY protocol protocol
COPY web web
RUN pnpm build:server
USER node
EXPOSE 3000
CMD ["pnpm", "--filter", "@uptodo/cloud", "dev"]
