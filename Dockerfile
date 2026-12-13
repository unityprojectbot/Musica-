FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PORT=10000
ENV YTDLP_REMOTE_COMPONENTS=ejs:github

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ca-certificates \
    curl \
    ffmpeg \
    && python3 -m pip install --no-cache-dir --break-system-packages -U yt-dlp \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

EXPOSE 10000

CMD ["node", "server.js"]
