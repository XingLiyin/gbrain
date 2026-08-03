# 构建 gbrain-server 镜像(仓根为上下文)
# 用法: 在 gbrain 仓任意位置执行 .\deploy\docker\build.ps1
param([string]$Tag = "gbrain-server:latest")
$repo = (git -C $PSScriptRoot rev-parse --show-toplevel)
docker build -t $Tag -f (Join-Path $repo "deploy/docker/Dockerfile") $repo
if ($LASTEXITCODE -ne 0) { throw "docker build 失败" }
Write-Host "OK: $Tag。下一步:准备 bootstrap/admin.pub 后在 deploy/docker 下 docker compose up -d"
