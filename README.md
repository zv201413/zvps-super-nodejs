# ZVPS-Super Node.js

用环境变量启动带鉴权的 Web 终端，并按需运行 SSH、Cloudflare Tunnel、P2P 代理和 EasyTier。普通 Linux 上用 Node.js 启动。有系统权限的 Docker 部署额外提供 OpenSSH 和可选的 vnStat 历史统计。

## 在 Node.js 环境启动

需要 Node.js 22 或更新版本。交互终端使用 Bash 和 `node-pty`。如果 npm 没有可用的预编译模块，安装 `node-pty` 需要 Python 3、make 和 C/C++ 编译工具。

```bash
npm ci
export SSH_PWD='改成你的密码'
npm start
```

默认浏览器访问 `http://localhost:7681/`，用户名为 `zv`。PaaS 注入的 `PORT` 优先于终端配置里的端口。设置了 `TTYD_P2` 后，也可以从主端口的 `/terminal2/` 访问第二终端。两个端口不同时，第二终端同时监听自己的端口。

无密码时，`/` 和 `/healthz` 显示配置提示，WebSocket 关闭。配置密码后，页面、资源和 WebSocket 都要求 HTTP Basic 鉴权。经公网访问时使用平台提供的 HTTPS 域名。匿名健康检查用 TCP 端口检查。

## Docker

```bash
docker run -d --name zvps-node \
  -e SSH_PWD='改成你的密码' \
  -p 2222:22 -p 7681:7681 \
  -v zvps-data:/home/zv \
  ghcr.io/zv201413/zvps-super-nodejs:latest
```

SSH 登录命令为 `ssh zv@localhost -p 2222`。镜像默认启用 `ZVPS_SYSTEM=1`，由容器 root 初始化 Linux 用户和 OpenSSH。未设置 `SSH_PWD` 时锁定账户的密码登录，OpenSSH 仍支持系统用户已有的授权公钥。自定义 `SSH_USER` 时，默认数据目录是 `/home/<用户>`，为 `root` 时用 `/root`。本地构建可用 `docker build -t zvps-node .`。

## 配置

| 变量 | 行为 |
| --- | --- |
| `PORT`, `TTYD_P1`, `TTYD_P2` | 主终端默认 `7681`。平台的 `PORT` 覆盖主监听端口。两组终端均支持 `端口:用户:密码`，只填端口时用 `SSH_USER` 和 `SSH_PWD`。`TTYD_P2` 不设置时关闭。 |
| `TTYD`, `TTYD_PORT` | 旧版兼容变量。主终端未设置 `TTYD_P1` 时接受 `TTYD=用户:密码`。省略端口时可用 `TTYD_PORT`。 |
| `SSH_USER`, `SSH_PWD`, `SSH_PORT` | 普通 Node.js 部署设置 `SSH_PORT` 才会监听 SSH，登录以运行应用的账户权限执行。Docker 的 OpenSSH 端口默认 `22`。 |
| `SSH_AUTHORIZED_KEYS` | Node SSH 接受此变量或 `$DATA_DIR/.ssh/authorized_keys` 中的公钥，每行一把。支持 Ed25519、RSA 和 ECDSA。 |
| `KPAL` | `[范围]:[偏移]:URL` 或直接填 HTTP(S) URL。默认范围 300 秒、偏移 60 秒。每次等待偏移加随机秒数后发送请求。 |
| `CF_TOKEN` | 启动 `cloudflared`。需要能从运行环境连接 Cloudflare。 |
| `HYP2P`, `HYP2P_RV` | 启动 Hysteria2 Realm 代理。使用 `认证密码:混淆密码:服务名`。省略 `HYP2P_RV` 时使用公共 Realm。 |
| `SBP2P`, `SBP2P_RV` | 启动 sing-box 的 Hysteria2 Realm 代理。变量格式同上。自建 Realm 可再设置 `SBP2P_TOKEN`、`SBP2P_REALM_ID` 和 `SBP2P_PORT`。 |
| `ET`, `ET_PEERS`, `ET_MODE` | `ET=端口:网络名:密钥:虚拟IP`。对端地址用逗号或空格分隔。`auto` 根据 TUN 和 `CAP_NET_ADMIN` 自动选择模式，也可指定 `tun` 或 `notun`。 |
| `GB`, `GB_IFACE` | `gb` 读取 Linux 网卡的 RX/TX，默认优先 eth0。设置 `GB` 且已安装 vnStat 时，同时保存历史数据库到 `$DATA_DIR/vnstat_data`。 |
| `KOMARI`, `SSH_CMD` | `KOMARI` 在每次应用启动时执行一次。设置 `SSH_CMD` 会由该命令接管应用入口。在 PaaS 上，接管命令需响应平台端口检查。 |
| `DATA_DIR` | 普通 Node.js 默认 `~/.zvps`。挂载持久盘时设为挂载路径。数据目录保存 SSH 主机密钥、P2P 配置和 vnStat 数据。 |

终端的用户名和密码都必须非空，密码可以包含冒号和空格。凭据含分隔冒号的 UTF-8 长度上限为 186 字节，禁止控制字符。改动环境变量后需重启应用。

Node SSH 提供交互 shell 和远程命令。需要 SFTP、SSH 端口转发或 Linux 多账户登录时，使用 Docker 中的 OpenSSH。公网连接 SSH 需要平台提供 TCP 入口或另设隧道。

## 原生服务与持久化

Docker 镜像包含原生工具。直接运行 Node.js 时，把需要的可执行文件放在 `PATH` 或 `$DATA_DIR/bin`。可以用项目脚本从官方发布页下载 Linux x86-64 或 ARM64 版本。

```bash
npm run native -- cloudflared hysteria sing-box easytier
```

原生文件路径也可分别指定为 `CLOUDFLARED_BIN`、`HYSTERIA_BIN`、`SING_BOX_BIN` 和 `EASYTIER_BIN`。Hysteria2 或 sing-box 首次生成证书时需要 OpenSSL。将旧卷作为 `DATA_DIR` 挂载，可以继续使用原 `p2p/cert.pem`、`p2p/key.pem` 和 Realm 名。客户端配置位于 `$DATA_DIR/p2p/client.example.yaml` 和 `$DATA_DIR/p2p/sb-client.json`。

EasyTier 默认监听 `11010` 的 UDP/TCP、`11011` 的 WS 和 `11012` 的 WSS。支持 `ET_SUBNET` 补齐仅填写末段的 IP、`ET_ARGS` 追加参数，以及运行环境有 Python 3 时的出口地址自测。未知网络条件下可以用 TCP、WS 或 WSS 连接已配置的对端。Node 入口使用 EasyTier 自带的打洞与中继，旧 `PUNCH` 模式未接入。P2P 直连仍受平台 UDP 和两端 NAT 限制。

## 运维

- `npm run sctl -- status` 查看 Web 入口、SSH 和原生服务状态。用 `npm run sctl -- restart 服务名` 重启原生子进程。应用内置的终端、Node SSH 和 HTTP 保活随应用重启。
- 安装了 Supervisor 时，可把旧的自定义 `*.conf` 放进 `$DATA_DIR/supervisor/` 后重启。Docker 中已内置 Supervisor，可直接用 `sctl update` 重读自定义服务。
- `npm run gb` 显示可访问的网卡计数。启用 vnStat 后，用 `vnstat --config "$DATA_DIR/vnstat.conf"` 查询历史。
- `vps` 体检工具仍需要交互 TTY、Bash 和 curl。Docker 镜像内置 OpenCode。
- `manifest.yml` 使用 Cloud Foundry 的 Node.js buildpack 和端口健康检查。凭据通过平台环境变量设置。没有持久卷时，换实例或重部署可能重置 P2P 和 SSH 主机身份。

`npm test` 覆盖配置兼容、终端 HTTP/WebSocket 鉴权、真实 PTY、SSH 登录和本地子进程管理。GitHub Actions 通过测试后构建、验证并发布 Docker 镜像。

## Enzonic 上的 Komari 探针

在 Enzonic 的 **Install command** 填 `npm run enzonic-install`。它安装 npm 依赖，并在构建时将 Linux AMD64 的探针放到 `bin/komari-agent`。

在 **Environment** 中用现有的 `KOMARI` 启动探针，替换面板地址和令牌后重新部署。

```bash
exec /var/task/bin/komari-agent -e 'Komari 面板地址' -t '探针令牌'
```

更多用法见 [HYP2P 客户端与 Realm](docs/hyp2p-client.md) 和 [平台运行要点](docs/pitfalls.md)。
