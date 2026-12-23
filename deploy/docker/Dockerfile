# gbrain-server:gbrain + gitolite + sshd 单镜像(appliance)
# 构建:仓根为上下文 —— docker build -t gbrain-server -f deploy/docker/Dockerfile .
#
# stage 1:Bun 编译独立 Linux 二进制
FROM oven/bun:1 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun build --compile --bytecode --format=esm --no-compile-autoload-bunfig \
      --outfile /out/gbrain src/cli.ts src/core/skills/resolver/hook-worker.ts

# stage 2:运行时(debian + openssh + git + gitolite3 + haproxy)
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssh-server git gitolite3 ca-certificates openssh-client procps haproxy \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd

# 两个系统账号:git(gitolite 宿主)、gbrain(服务)
# 三个卷路径必须在镜像里先建好并归对属主:命名卷从镜像继承属主/权限,
# 镜像里不存在则卷为空且属 root,gitolite setup / gbrain 写入都会 Permission denied。
# /etc/skel/.bash_logout 里的 clear_console 在无 TTY 下失败,会把每个
# `su - <user> -c "..."` 的退出码污染成 1(脚本成功也被判失败)——容器里删掉。
RUN rm -f /etc/skel/.bash_logout /etc/bash.bash_logout \
 && useradd -m -s /bin/bash git \
 && useradd -m -s /bin/bash gbrain \
 && mkdir -p /srv/gbrain-checkouts && chown gbrain /srv/gbrain-checkouts \
 && mkdir -p /home/git/repositories && chown git:git /home/git/repositories \
 && mkdir -p /home/gbrain/.gbrain && chown gbrain:gbrain /home/gbrain/.gbrain

COPY --from=build /out/gbrain /usr/local/bin/gbrain
COPY deploy/docker/assets/entrypoint.sh /entrypoint.sh
# 种子 ACL 不能放 /bootstrap:那是 compose 挂 admin.pub 的挂载点,会遮蔽镜像内文件
COPY deploy/docker/assets/gitolite-seed.conf /usr/local/share/gbrain/gitolite-seed.conf
# keeper 技能随镜像下发(终端零技能文件,agent 经 get_skill 取):
# 烤进镜像而非部署时手工拷贝——手工拷贝落在容器层,镜像升级即丢。
COPY deploy/keeper-skills/ /usr/local/share/gbrain/keeper-skills/
COPY deploy/docker/assets/pull-sync.sh /usr/local/bin/pull-sync.sh
COPY deploy/docker/assets/purge-loop.sh /usr/local/bin/purge-loop.sh
COPY deploy/docker/assets/start-embedding-proxy.sh /usr/local/bin/start-embedding-proxy.sh
COPY deploy/docker/assets/embedding-proxy.cfg /usr/local/share/gbrain/embedding-proxy.cfg
RUN chmod +x /entrypoint.sh /usr/local/bin/pull-sync.sh /usr/local/bin/purge-loop.sh /usr/local/bin/gbrain /usr/local/bin/start-embedding-proxy.sh

# sshd 收紧:只收公钥、只放行 git 账号(回环拉取同样走 git 账号)
RUN sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config \
 && printf '\nAllowUsers git\n' >> /etc/ssh/sshd_config

EXPOSE 22 3001
# /home/git 整体落卷(不只 repositories):.gitolite/{conf,keydir} 与
# .ssh/authorized_keys 是 gitolite 的活状态,留在容器层则镜像升级后
# 已开通用户的公钥全部丢失。/home/gbrain/.gbrain 内含服务端密钥与 admin 工作 clone。
VOLUME ["/home/git", "/srv/gbrain-checkouts", "/home/gbrain/.gbrain"]
ENTRYPOINT ["/entrypoint.sh"]
