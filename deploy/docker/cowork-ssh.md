# Cowork 领域仓开通

适用于全新部署。开通服务默认关闭。启用后，GBrain 通过既有 Substrate 接口核实领域管理员，Gitolite 保存静态授权。**个人仓和领域仓均未启用实时身份查询。** 运维须负责撤权。后续平台能力见 [Substrate #83](https://github.com/chenzuo1111/NetliveCoworkSubstrate/issues/83)。

## 启用

1. 使用包含当前服务端代码、入口脚本和种子 ACL 的镜像。按部署 README 配置 `NLC_SUBSTRATE_BASE_URL`、可选的 `NLC_SUBSTRATE_CA_FILE`、`GBRAIN_GITOLITE_PUBLIC_HOST=git@brain.example.org` 和对外 SSH 端口。使用 HTTPS 保护令牌，确认 GBrain 进程可以读取 SSH 主机公钥。
2. 在部署目录执行 `touch bootstrap/cowork-ssh.enabled`，确保服务用户可遍历 bootstrap 目录。Compose 和 deploy.sh 都将它只读挂载为 `/bootstrap`。启动或重启服务。反向代理须允许三个下述 POST 路径并传递 Authorization。删除标志文件并重启只会关闭新开通，已有授权仍有效。
3. 使用 Netlive 的 `deploy/cowork_admin.py grant --cowork-id network --url https://brain.example.org --apply`。申请人按提示输入 Substrate 登录令牌。记录申请人、领域和返回的授权标识，供撤权使用。

## 授权契约

`POST /api/provision/cowork/preview`、`challenge`、`grant` 都使用 Bearer 令牌和 JSON 请求体中的 `cowork_id`。逐次调用 `GET /api/admin/coworks/{coworkId}`，核对 ID、`state=active`、`domainRole=ADMIN`。仅在上游接受同一令牌后使用其 `surrogate_id`。预览返回仓库、主机、端口和主机公钥。挑战另需 Ed25519 公钥，绑定用户、领域和公钥，有效期两分钟、仅一次。申请人对挑战原文做 OpenSSH 签名，命名空间为 `gbrain-cowork`。授权请求附公钥、挑战和签名。挑战保存在进程内，多实例需保持同一实例，重启或并发推送冲突后重新申请。

授权以独立的 Gitolite 身份写入 `gitolite-admin` 的 `master`。每个领域独立仓库 `cowork/<cowork_id>` 只给获批身份 `RW`。该密钥不能创建个人仓，不能访问 testing 或管理仓。业务仓默认分支是 `main`。不创建数据库表，不注册 OAuth 客户端，不加入个人仓同步或自动索引。

## 撤销与验证

1. 由运维更新本机管理仓，核对 `conf/cowork.d/<cowork_id>--<ckey-标识>.conf` 与 `keydir/<ckey-标识>.pub`。
2. 删除该领域对应授权文件。若没有其他授权引用此标识，必须在同一提交删除对应公钥，避免留下脱离限制组的身份。处理该申请人在此领域的所有密钥，推送管理仓。
3. 验证原密钥对该仓的下一次 `git ls-remote` 被拒绝，其他管理员仍可正常使用。撤权不删除数据。若申请人仍为 ADMIN，可重新开通。

在 GBrain 仓库根目录设置 `GBRAIN_TEST_IMAGE` 为本地已构建的服务镜像，运行 `python tests/docker/cowork-enrollment.py ../NetliveCoworkPy/deploy/cowork_admin.py`。测试使用临时容器、真实 Gitolite 和 OpenSSH、宿主机 Bun 路由及模拟 Substrate 响应。
