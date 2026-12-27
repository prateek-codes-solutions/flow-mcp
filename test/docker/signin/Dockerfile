# Test image for remote sign-in (workstream B): Ubuntu 24.04, Node 24, Chrome stable, Xvfb, Noto fonts, agy CLI.
# Build from the repo root:  docker build -f test/docker/signin/Dockerfile -t ugc-signin-test .
# Run (from the repo root, after npm run build):
#   docker run --rm --shm-size=1g -v "$PWD/dist:/app/dist:ro" -v "$PWD/test/docker/signin:/harness:ro" -v "<out dir>:/out" ugc-signin-test sh /harness/run.sh
# Frames land in <out dir> (frame-1..3.jpg from example.com, frame-typed.jpg from the local test page).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg xvfb fonts-noto-core procps \
 && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends nodejs google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*
# agy Linux CLI, outside any HOME so every friend's HOME can run it.
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin
RUN useradd -m ugc
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
USER ugc
