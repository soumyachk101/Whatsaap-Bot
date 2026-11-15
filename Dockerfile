FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    build-essential \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    ffmpeg \
    ffprobe \
    webp \
    git \
    wget \
    curl \
    unzip \
    && rm -rf /var/lib/apt/lists/*

# NOTE: yt-dlp is unpinned ("latest") on purpose — YouTube player-protocol /
# bot-check changes (EJS challenges, client rotations) break stale binaries,
# and this image's download ladder depends on current extractor behaviour.
# Rebuild periodically (or pin a known-good release and rebuild on demand).
RUN wget -q https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
    -O /usr/local/bin/yt-dlp && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

# Install root dependencies using npm
COPY package.json package-lock.json* ./
RUN npm install --no-audit --legacy-peer-deps

# Ensure the expected path for youtube-dl-exec exists and link to the system yt-dlp
RUN mkdir -p node_modules/youtube-dl-exec/bin && \
    ln -sf /usr/local/bin/yt-dlp node_modules/youtube-dl-exec/bin/yt-dlp

# Install dashboard dependencies
COPY dashboard/package.json dashboard/package-lock.json* ./dashboard/
RUN npm install --prefix dashboard --include=dev --no-audit

COPY . .

# Build dashboard
RUN cd dashboard && npm run build

RUN mkdir -p /data temp

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "index.js"]
