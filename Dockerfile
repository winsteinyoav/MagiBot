FROM node:22.22.0
WORKDIR /app

# Install FFMPEG, Python, and yt-dlp (with EJS support using Node.js runtime)
RUN apt-get -y update \
  && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m venv /opt/yt-dlp-venv \
  && /opt/yt-dlp-venv/bin/pip install --no-cache-dir --upgrade "yt-dlp[default]" \
  && ln -s /opt/yt-dlp-venv/bin/yt-dlp /usr/local/bin/yt-dlp \
  && printf '%s\n' '--js-runtimes node' > /etc/yt-dlp.conf

# Install dependencies
COPY ["package.json", "package-lock.json*", "./"]
RUN npm ci

# Build
COPY . .
RUN npm run build

# Start service
CMD ["node", "dist/index.js"]
