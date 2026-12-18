# 通用仓和 Cowork 领域仓开通

开通服务默认关闭。启用后，GBrain 通过既有 Substrate 接口分别核实系统管理员和领域管理员，Gitolite 保存静态授权。**每次 Git 操作不会回查 Substrate。** 管理员角色变化后，运维须同步撤权。后续平台能力见 [Substrate #83](https://github.com/chenzuo1111/NetliveCoworkSubstrate/issues/83)。

## 启用

1. 使用包含当前服务端代码、入口脚本和种子 ACL 的镜像。按部署 README 配置 `NLC_SUBSTRATE_BASE_URL`、可选的 `NLC_SUBSTRATE_CA_FILE`、`GBRAIN_GITOLITE_PUBLIC_HOST=git@brain.example.org` 和对外 SSH 端口。管理员回查与其他 Substrate 请求共用 `NLC_SUBSTRATE_TLS_VERIFY`，默认 `false` 会跳过对 Substrate 的 TLS 身份验证，连接被劫持时可能泄露管理员令牌或接受伪造的管理员权限。设为 `true` 可恢复所有 Substrate HTTPS 请求的证书校验。确认 GBrain 进程可以读取 SSH 主机公钥。
2. 在部署目录执行 `touch bootstrap/cowork-ssh.enabled`，然后启动或重启 GBrain。Compose 和 deploy.sh 都将该目录只读挂载为 `/bootstrap`。该标志同时启用通用仓和领域仓开通。反向代理须允许下述 POST 路径并传递 Authorization。删除标志文件并重启只会关闭新开通，已有授权仍有效。
3. 在 Netlive 仓库根目录执行下表中对应的命令，按提示输入 Substrate 登录令牌。去掉 `--apply` 可预览。记录申请人、仓库和返回的授权标识，供撤权使用。

| 仓库 | 开通命令 |
| --- | --- |
| 通用仓 | `python deploy/cowork_admin.py grant --general --url https://brain.example.org --apply` |
| network 领域仓 | `python deploy/cowork_admin.py grant --cowork-id network --url https://brain.example.org --substrate-url https://platform.example.org/substrate --apply` |

### 已创建开关但预览返回 404

服务在启动时以 `gbrain` 用户检查开关。`umask 077` 新建的目录通常只有属主能进入。新版 `deploy.sh` 在安装、启动和重建时自动设置目录权限。Compose 或先前的部署可在宿主机部署目录执行以下命令，保留服务密钥的私有权限。

```bash
chmod 0600 bootstrap/substrate-client.secret
chmod 0711 bootstrap
docker restart gbrain-brain
docker exec -u gbrain gbrain-brain test -f /bootstrap/cowork-ssh.enabled
```

Compose 部署将最后两行换成 `docker compose restart brain` 和 `docker compose exec -T -u gbrain brain test -f /bootstrap/cowork-ssh.enabled`。检查命令退出码应为 0。若预览仍返回 404，核对反向代理是否转发了下方开通路径。

## 授权契约

通用仓使用 `POST /api/provision/general/preview`、`challenge`、`grant`。GBrain 在每一步和写授权前携带同一 Bearer 令牌回查 `GET /api/admin/session/me`。需要 Substrate 返回非空 `subject` 和布尔值 `isAdmin=true`。领域角色、控制台访问权限、请求体和令牌中的角色声明不能代替系统角色。仓库固定为 `general`，请求体不传 `cowork_id`。预览传空对象，签名命名空间为 `gbrain-general`，其余签名流程与领域仓一致。

每个通用仓写密钥对应一个独立的 `gkey-…` 身份，只有 `general` 的 `RW`。部署引导身份 `admin` 和服务身份 `gbrain-admin` 保留管理仓权限，不直接获得通用仓写权。通用仓密钥不得复用领域、设备或服务密钥。开通脚本只准备工作副本，内容由系统管理员在应用外手工维护。

领域仓使用 `POST /api/provision/cowork/preview`、`challenge`、`grant` 和 JSON 请求体中的 `cowork_id`。GBrain 在每一步和写授权前同样只回查 `GET /api/admin/session/me`。目标 ID 必须出现在 `coworkAdminOf` 中。`isAdmin`、只读角色、团队角色和控制台访问权均不能授予领域仓写权限。挑战绑定响应中的 `subject`。为兼容存量密钥，已获 Substrate 认证的令牌中的 `surrogate_id` 仅用于沿用 `ckey-` 标识。

领域仓开通脚本使用 `--substrate-url` 或 `NLC_SUBSTRATE_BASE_URL` 指定的 Substrate，在预览和提交授权前查询 `GET /api/admin/coworks/{coworkId}`。只有领域 ID 匹配且 `state=active` 时才继续。此检查在脚本中执行，直接调用 GBrain API 时仅校验身份、角色及授权请求，不检查领域状态。领域停用不会自动撤销静态 SSH 密钥。

预览返回仓库、主机、端口和主机公钥。挑战另需 Ed25519 公钥，绑定用户、仓库和公钥，有效期两分钟、仅一次。领域仓使用 `gbrain-cowork` 命名空间签名。授权请求附公钥、挑战和签名。挑战保存在进程内，多实例需保持同一实例，重启或并发推送冲突后重新申请。

两类授权都写入 `gitolite-admin` 的 `master`。领域仓 `cowork/<cowork_id>` 只给获批身份 `RW`。两类密钥均不能创建个人仓、访问 testing 或管理仓。业务仓默认分支是 `main`。开通不创建数据库表或 OAuth 客户端。索引由[目录来源映射](README.md)单独控制。

## 撤销与验证

1. 运维更新本机管理仓，按仓库核对 `conf/general.d/<gkey-标识>.conf` 或 `conf/cowork.d/<cowork_id>--<ckey-标识>.conf` 以及 `keydir/<标识>.pub`。
2. 删除对应授权文件。若没有其他授权引用此标识，必须在同一提交删除对应公钥，避免留下脱离限制组的身份。处理该申请人在此仓的所有密钥，推送管理仓。
3. 验证原密钥对该仓的下一次 `git ls-remote` 被拒绝，其他管理员仍可正常使用。撤权不删除数据。若申请人仍有对应的管理员角色，可重新开通。

在 GBrain 仓库根目录设置 `GBRAIN_TEST_IMAGE` 为本地已构建的服务镜像，运行 `python tests/docker/cowork-enrollment.py ../NetliveCoworkPy/deploy/cowork_admin.py`。测试使用临时容器、真实 Gitolite 和 OpenSSH、宿主机 Bun 路由及模拟 Substrate 响应。
