# gbrain-server(Docker appliance)

单镜像:gbrain(Bun 编译二进制)+ gitolite3 + sshd + pull-sync 过渡循环;
Postgres 用官方镜像同栈编排(`docker-compose.yml`)。

- 构建:`.\build.ps1`(或 `docker build -t gbrain-server -f deploy/docker/Dockerfile .`)
- 引导:`bootstrap/admin.pub`(gitolite 管理员公钥)必需
- 端口:2222→22(git ssh)、3001(gbrain serve --http)
- ACL:`assets/gitolite-seed.conf` —— wild repos `ws/CREATOR/[a-z0-9-]+`
  (首推自动建仓、仅创建者可写、`gbrain-svc` 全局只读)

完整部署/验收手册见 IpMasterCoworkPy 仓 `docs/gbrain集成-M0部署手册.md`;
集成设计见同仓 `docs/gbrain集成.md`。`assets/pull-sync.sh` 是未来
`gbrain gitolite-sync` 子命令的过渡实现。
