# The video proxy job. Built by Cloud Build from this folder (scripts/deploy-video-proxy.sh).
# Debian trixie's ffmpeg (7.1) reads ProRes in MOV and MXF, H.264 and H.265, and encodes H.264
# (libx264); DejaVu Sans Mono is the burnt-in timecode's font.
FROM node:24-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV FONT_FILE=/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
CMD ["node", "src/main.js"]
