FROM node:22-bookworm AS dependencies
WORKDIR /opt/zvps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && node -e 'require("node-pty")'

FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai \
    SSH_USER=zv \
    ZVPS_SYSTEM=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-server supervisor python3 vnstat curl wget sudo ca-certificates openssl \
    tzdata vim net-tools unzip iputils-ping telnet git iproute2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/zvps
COPY scripts ./scripts
RUN ZVPS_BIN_DIR=/usr/local/bin sh scripts/install-native.sh cloudflared hysteria sing-box easytier sc \
    && npm install -g opencode-ai@1.19.6 --no-audit --no-fund

COPY --from=dependencies /opt/zvps/node_modules ./node_modules
COPY package.json package-lock.json vps etaddr.py ./
COPY src ./src
COPY public ./public
COPY bin ./bin
RUN ln -s /opt/zvps/vps /usr/local/bin/vps \
    && ln -s /usr/local/bin/vps /usr/bin/vps \
    && ln -s /opt/zvps/bin/gb /usr/local/bin/gb \
    && ln -s /opt/zvps/bin/sctl /usr/local/bin/sctl

EXPOSE 7681
CMD ["node", "src/main.js"]
