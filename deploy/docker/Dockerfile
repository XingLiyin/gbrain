# gbrain-server:gbrain + gitolite + sshd 单镜像(appliance)
# 构建:仓根为上下文 —— docker build -t gbrain-server -f deploy/docker/Dockerfile .
#
# stage 1:Bun 编译独立 Linux 二进制
FROM oven/bun:1 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile \
 && bun build --compile --outfile /out/gbrain src/cli.ts

# stage 2:运行时(debian + openssh + git + gitolite3)
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssh-server git gitolite3 ca-certificates openssh-client procps \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd

# 两个系统账号:git(gitolite 宿主)、gbrain(服务)
RUN useradd -m -s /bin/bash git \
 && useradd -m -s /bin/bash gbrain \
 && mkdir -p /srv/gbrain-checkouts && chown gbrain /srv/gbrain-checkouts

COPY --from=build /out/gbrain /usr/local/bin/gbrain
COPY deploy/docker/assets/entrypoint.sh /entrypoint.sh
COPY deploy/docker/assets/gitolite-seed.conf /bootstrap/gitolite-seed.conf
COPY deploy/docker/assets/pull-sync.sh /usr/local/bin/pull-sync.sh
RUN chmod +x /entrypoint.sh /usr/local/bin/pull-sync.sh /usr/local/bin/gbrain

# sshd 收紧:只收公钥、只放行 git 账号(回环拉取同样走 git 账号)
RUN sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config \
 && printf '\nAllowUsers git\n' >> /etc/ssh/sshd_config

EXPOSE 22 3001
VOLUME ["/home/git/repositories", "/srv/gbrain-checkouts", "/home/gbrain/.gbrain"]
ENTRYPOINT ["/entrypoint.sh"]
