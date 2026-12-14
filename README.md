# dsh-remote-ssh

[English notes at the end](#english-notes) | 中文

[DeepSeek Harness](https://github.com/deepseek-ai) (DSH) 插件：**单包双角色的远程 DSH 融合入口**。

- **本地角色（controller）**：侧边栏出现「远程」入口，其下按 *`工作区名 @ 主机名`* 混排所有远端的工作区与会话（`code-repo-all @ GPU01`）；点击进入整页接管视图；管理 `ssh -N -L` 隧道（用户启停 + 活跃期间断线自动重连）；远端没跑 `dsh web` 时经 ssh 用 `nohup` 拉起。
- **远端角色（peer）**：远端唯一的插件。向控制器上报健康、审批等待（琥珀点数据源）、工作区与会话列表，并处理 `?rs-open=` 会话深链。远端的 DSH 本身保持**官方原版**。

Fork 自 [hutao562/dsh-remote-dsh](https://github.com/hutao562/dsh-remote-dsh)（上游保留了完整的取舍文档 `docs/`，深链、融合行、隧道管理为本 fork 新增）。

```
┌─ 你的浏览器（一个页面）───────────────────────────────────┐
│  本地 dsh web                                              │
│  ┌─ 侧边栏 ─────────────────────────────────────┐         │
│  │ 🌐 远程 ●2                                    │         │
│  │   › code-repo-all @ GPU01      3   ← 工作区行（点击折叠/展开） │
│  │   › infra @ GPU02              1              │         │
│  │   本地工作区…                                 │         │
│  └───────────────────────────────────────────────┘         │
└────────────┬───────────────────────────────────────────────┘
             │ ssh -N -L 127.0.0.1:3100:127.0.0.1:3080 GPU01
             │ （读你的 ~/.ssh/config：ProxyJump/ProxyCommand 自动生效）
   GPU01: 官方 dsh web（本插件以 peer 角色运行其中，经 systemd 或 nohup 拉起）
```

## 装

**本地（控制器）：**

```bash
dsh plugin --profile web add <本仓库地址或本地路径>
# 重启 dsh web
```

**远端（每台主机一次）：**

```bash
# 1. 官方 dsh（推荐 pnpm 部署；请确保远端交互 shell 的 PATH 能找到 dsh 和 node）
pnpm add -g @deepseek-ai/dsh
pnpm runtime set node 24 --global   # node 落在 pnpm 的 bin 里；旧版 pnpm 用 pnpm env use --global 24
```

> **远端 shell 决定环境，不猜安装位置**：启动时根据远端 `$SHELL`，zsh 使用 `zsh -lic`
> （加载 `.zshrc` 等启动文件），bash 使用 `bash -ic`（加载 `.bashrc`），sh/dash 使用登录环境。
> 不静态解析 rc，也不同时 source bashrc/zshrc；由 shell 执行其中的变量、条件和 nvm/pnpm 初始化，
> 然后在所得 PATH 上解析 `dsh` / `node`。自定义安装位置只需正确加入对应 rc 的 PATH。
> rc 会真正执行，可能有副作用；仅支持可信任的远端账号，需避免无终端时阻塞的交互操作。
> 环境加载受限时保护，失败会明确报错，不静默换用另一套安装。
> **pnpm 的 dsh 是 shell shim**，应直接执行，不能喂给 node。真实 DSH 可执行入口保留其 shebang/shim 行为，
> 并将 shell 提供的 PATH 与环境传给进程及子工具。配置环境的 Node 低于 20 会拒绝启动；这只是最低检查，
> 不保证任意 DSH 发行版或原生依赖与该运行时兼容。shell 函数或 alias 不是稳定的后台入口，
> 应让真实可执行的 dsh/node 出现在 PATH 上。

**推荐：用 systemd --user 让远端 DSH 独立常驻**（登录 token 直接进 journal，本地断开不影响远端）：

```bash
git clone <本仓库地址> ~/.dsh-remote-ssh
bash ~/.dsh-remote-ssh/scripts/install-remote.sh
```

脚本会在被控端上：
- 把 checkout 链接进当前 profile 的 `node_modules`，并把 peer 角色与 DSH 0.3.0-rc.2 的 systemd 桌面防护 patch 合并进 profile 的 `cordis.patch.yml`（不改动其他配置）；
- 写入并启用 `dsh-web.service`，用远端登录 shell 启动 DSH（保留 rc 设置的 PATH、`VIRTUAL_ENV`、`HF_*` 等环境），stdout/stderr 全部进入 user journal，不再生成 `~/.dsh/remote-web.log`；
- 停止同端口的旧 nohup 实例并清掉旧 bootstrap 日志，但保留 sessions、credentials、attachments 和 storages；
- 修复 DSH 0.3.0-rc.2 全局 pnpm 安装中 `dsh-web` / `dsh-file-reference` 找不到 `zod` 的解析问题（把 pnpm store 里已有的 zod 4.6.6 暴露给 store link）。

需要远端有 `python3` + PyYAML（脚本用它们合并 profile patch）。主机没有 `systemd --user` 时仍可按下面的手工源码方式使用。

**不用 systemd、仍由本地插件经 ssh + nohup 拉起时：**

```bash
# 本插件以 peer 角色装入 web profile（源码方式，无需 pnpm）
git clone <本仓库地址> ~/.dsh-remote-ssh
#（克隆目标就是 ~/.dsh-remote-ssh 本身；用 tarball 则解压到该目录。
#  注意：下面的符号链接必须指向含 package.json 的那一层，别多套一层目录）
mkdir -p ~/.dsh/profiles/web ~/.dsh/profiles/web/node_modules
ln -sfn ~/.dsh-remote-ssh ~/.dsh/profiles/web/node_modules/dsh-remote-ssh
cat > ~/.dsh/profiles/web/package.json <<'EOF'
{
  "name": "dsh-profile-web",
  "private": true,
  "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"], "patchReload": "live" } }
}
EOF
cat > ~/.dsh/profiles/web/cordis.patch.yml <<'EOF'
- insert:
    - id: remote-ssh
      name: 'dsh-remote-ssh'
      config:
        role: peer
EOF
```

远端不需要再装别的：`dsh web` 由本地插件经 ssh + `nohup` 拉起（官方命令
`dsh web --port 3080 --no-open`，日志在远端 `~/.dsh/remote-web.log`）。经 ssh 拉起的进程
继承 `SSH_CONNECTION`，DSH 自身的 SSH 检测会自动关闭远端面向桌面的功能。systemd 方式
没有 `SSH_CONNECTION`，因此要让 `scripts/install-remote.sh` 写入 DSH 0.3 的桌面防护 patch
（详见 `docs/remote-host-setup.md`）。

## 用

1. 本地侧边栏点「远程」→「＋ 添加」→ 填 **SSH 别名**（`~/.ssh/config` 里的 Host，支持
   ProxyJump / ProxyCommand / cloudflared 链）。本地端口留空自动分配（3100–3199）。
2. 首次连接：插件起隧道 → 识别远端 DSH → 没有服务就加载远端 shell 环境并 `nohup` 拉起 → 等就绪。
   选中主机时分别显示 **SSH / 启动进程 / DSH / 配对**，不把 SSH 子进程存活当成 DSH 已就绪，
   也不把 token 已提交当成配对已确认。启动失败显示固定分类的脱敏摘要，不回传原始 rc 输出、
   SSH stderr 或日志；详细信息仍在远端日志。隧道仍存活但启动失败时可显式「重试启动」。
3. **SSH 自动配对**：Desktop 沙箱视图的主文档确实返回同源 HTTP 401 后，插件用该主机
   已登记的 SSH 别名，只读查找该远端端口所属的登录链接（最多回传 64 KiB）：
   若监听进程属于 `systemd --user` 服务，读取该 unit 的 journal；否则读取
   `~/.dsh/remote-web.log`。自动识别监听端口的进程及其 user unit，不要求固定的 unit 名。
   不会因启动后普通日志很多而丢掉启动链接；取**匹配远端端口的最新配对 URL**
   中的 token，交给原来的本地转发地址换 Cookie。Web iframe 只在首次尚未配对且探测到认证页时
   自动尝试；已有配对标记的 Web 主机不会因 Host 的匿名探测返回 401 就重复配对。
   - 自动读取是**单飞**的：同一主机同一时刻只有一个 SSH 读取在途；失败后按 10/20/40/60 秒
     退避自动重试，SSH/隧道恢复或远端 DSH 重启后不需要人工再点。迟到的结果仍不会覆盖另一个
     主机或较新的手动 token。
   - ⚙ 设置行的「**SSH 配对**」可显式重取（服务端有 10 秒冷却）；仍可粘贴 token / 完整 URL
     后点「配对」。普通 URL 主机没有 SSH 自动读取；远端必须让启动链接可被 SSH 读到：
     systemd 用户服务走 journal，插件/`nohup` 拉起的进程走 `~/.dsh/remote-web.log`。
     插件拉起的远端 DSH 会按端口用 `~/.dsh/remote-web-<port>.lock` 做 `flock`
     单实例并追加到该日志。
   - token 只短暂存在内存，不存配置或 localStorage，不回显远端原始日志 / SSH 错误。
     敏感读取接口还需本地主控的 owner 身份认证，不能只凭回环访问。
   - Web 浏览器通常保留持久 Cookie；Desktop 当前 guest 分区只活到本地应用退出，因此重开后
     通过上述 SSH 流程重新配对。这是恢复登录，不是把 guest Cookie 改成了持久化存储。
4. 之后侧边栏出现 `工作区 @ 主机` 行，**默认折叠**，行尾带会话数：
   - 「远程」父行右侧的**折叠 / 展开**可收起或恢复整组远端条目，为下方本地工作区腾出空间；
     状态自动记住，不改变各工作区原来的展开状态，也不关闭或刷新已打开的远端页面。
   - 点**工作区行** → 折叠/展开其下的会话行（与本地「工作区」列表的折叠一致；展开状态
     记在 localStorage，下次打开还是你上次的样子）；
   - 展开后点**会话行** → 整页切到该远端并**直接打开那个会话**（`?rs-open=` 深链，由远端
     peer 角色的 client 半面调 `ctx.uiWorkspace.openSession` 实现；远端还没列出该会话时
     会按 500ms 重试，最多 60 秒）；
   - 状态点只在有事时出现：琥珀=远端在等你回答（审批/提问/计划评审），蓝=运行中，
     绿=上次查看后有新活动（打开即清零）；空闲的工作区行只有折叠箭头和会话数。
   - 面板列表自身带滚动上限（最多约半屏），远端再多也不会把下面的工作区列表挤出侧边栏；
     侧边栏收成 rail 时只保留「远程」入口行，融合行全部隐藏。
5. 隧道控制：⚙ 设置行里的「起隧道 / 停隧道」，或直接点某远端的行（这就是触发动作）。
   隧道断线自动重连（1s→30s 退避）；**远端重启会自愈**——隧道子进程随重启断掉，重连后
   重新探测，服务没起来就自动再拉一次。只有「人为停掉服务但机器和隧道还活着」的情况
   不复活，留到下一次显式「起隧道」。
6. 顶部主机标签采用**按主机保活、首次访问才加载**：来回切换、返回本地、打开/取消添加编辑表单，
   都只显示/隐藏原来的 Desktop webview 或 Web iframe，不重建页面，保留会话、草稿和滚动位置。
   ⚙「重载」只重载当前主机；只有实际探测到离线后恢复才自动重试该主机。删除主机、更改其地址、
   切换承载方式或卸载插件会释放相应视图。后台已打开的页面仍会占用内存并维持自己的连接。

### 一条硬规则：远端必须是本地回环端口

远程 DSH 的会话 cookie 是 `HttpOnly; SameSite=Strict`，跨站 iframe 连 index.html 都取不到
（401）。本插件管理的隧道天然满足回环要求；手动登记的地址也必须是 `127.0.0.1:<端口>`
（frp 用户请用 stcp/xtcp + visitor）。详见上游 [docs/why-loopback.md](docs/why-loopback.md)。

## 启动环境与故障定位

插件只管理隧道和一次性后台引导，不是进程监督服务：远端进程失败后不会无限重启；
请在修复环境或依赖后显式重试启动。HTTP 可访问、DSH 就绪、浏览器已认证是不同的判据。

- **SSH**：连接建立阶段；不再仅凭本地 ssh 子进程存在就宣称服务可用。
- **启动进程**：区分环境解析、启动、退出；已存在的服务标为外部/已有服务，不能假称由本次启动。
- **DSH**：识别 DSH 响应后才就绪，普通 HTTP 服务响应不能代替 DSH 健康检查。
- **配对**：以当前视图能观察到的认证结果为准；没有认证确认时显示未知/待确认，
  localStorage 标记和 token 已提交都不是认证成功证明。

若你的终端可执行 `dsh` 而引导失败，先确认该命令是 PATH 中的真实可执行文件，而不是仅在
交互 shell 内存在的 alias/function，并检查对应 rc 在没有终端、stdin 为 EOF 时是否可以结束。
启动摘要只返回固定错误分类（例如环境加载失败、原生依赖错误、端口冲突），不会复制整段日志；
它用于指出下一步排查方向，不替代远端完整日志或发行包依赖验证。

## 配置

```yaml
- id: remote-ssh
  name: 'dsh-remote-ssh'
  config:
    role: local        # local（默认，完整本地功能）| peer（被控端）
    reportDetail: true # peer：是否上报工作区/会话标题（false 则只报匿名计数）
```

主机注册表：`$DSH_HOME/remote-ssh.json`（v2，每主机 `{ id, name, url, ssh: { alias,
remotePort, localPort } }`；`ssh` 缺省 = 手动主机，只登记 URL）。

## API（本地角色，全部仅限回环）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/remote-ssh/hosts` | 主机列表 / 新增编辑（含 ssh 块） |
| DELETE | `/api/remote-ssh/hosts/<id>` | 删除 |
| GET | `/api/remote-ssh/tunnels` | 全部隧道状态 |
| POST | `/api/remote-ssh/tunnels/<id>/start` | 起隧道（含远端 nohup 引导） |
| POST | `/api/remote-ssh/tunnels/<id>/stop` | 停隧道（远端服务不动） |
| POST | `/api/remote-ssh/probe` | 探测一个 origin |
| GET | `/api/remote-ssh/peers/status` | 本机代读每个 peer 的 self-status（一次请求喂 badge + 融合行） |
| GET | `/api/remote-ssh/self-status` | （peer 角色）本机状态 v6 |

peer 状态由**本地 Host 代读**（`/peers/status`），页面不做跨源请求：桌面版 GUI 的页面 origin
是 `dsh-app://app`，页面直连 `http://127.0.0.1:<隧道端口>` 会被判为混合内容，且会带
`Sec-Fetch-Site: cross-site` 被 peer 的回环栅栏拒掉。Host 侧读取不带这两个头，天然满足栅栏。

peer 载荷 v6 在上游匿名计数行（badge 用）之上新增 `detail`：`{ workspaces: [{ id, title,
path, sessions: [{ id, title, cwd, running, pending?, ageMs, completedAgeMs? }] }],
ungrouped: [{ cwd, sessions }] }`。旧版控制器读 v6 载荷时忽略 `detail`，互不破坏。

## 安全边界

- 隧道与远端 dsh web 一律只绑 `127.0.0.1`；本插件自己的路由带独立回环栅栏（socket 对端
  + Host 头 + Sec-Fetch-Site/Origin 校验），peer 状态路由是唯一接受回环跨源 Origin 的
  只读端点。
- SSH 全走 `BatchMode=yes` 纯密钥；不保存、不传输任何密码/密钥/API key。
- peer 上报默认包含工作区与会话标题（融合侧边栏需要）；介意标题离开机器的部署可设
  `reportDetail: false`，退化为纯计数 badge。

## 与上游的差异

| | 上游 dsh-remote-dsh | 本 fork |
|---|---|---|
| 隧道 | 手动 `ssh -L` | 插件管理（启停/重连/端口分配） |
| 远端拉起 | 无 | ssh + nohup；可选 `systemd --user` 安装脚本（journal token，独立于本地连接） |
| 侧边栏 | 单行「远程」+ 整页接管 | 额外混排 `工作区 @ 主机` / 会话行 |
| 会话直达 | 无 | `?rs-open=` 深链（peer client 半面） |
| peer 载荷 | v5 匿名计数 | v6 + `detail`（可关） |
| 注册表 | `remote-dsh.json` v1 | `remote-ssh.json` v2（ssh 块） |

## 开发与测试

本插件无独立构建步骤：`lib/` 就是源码。改 host 半面需重启对应 DSH 实例；client 半面
还需由该实例重新生成/加载客户端插件产物并刷新现有 GUI，不能将编辑源码等同于已经更新当前页面。
开发态自动更新需同时运行该 checkout 的客户端构建 watcher；`cordis.patch.yml` 的热加载依赖 profile 配置。
本地开发安装见上游
[docs/implementation.md](docs/implementation.md) 的源码安装一节。

```bash
npm install   # react/react-dom/jsdom，仅为测试
npm test      # host-pending + registry + launch-shells + startup + ssh-token + client-smoke + keepalive + group-fold + auto-pair
```

已验证的端到端链路（macOS 控制器 → Linux 远端）：隧道启动 → 远端 nohup 引导 → v6 peer
状态穿透隧道 → 断线自动重连 → 显式停止后不复活。

## English notes

Single-package, two-role DSH plugin forked from hutao562/dsh-remote-dsh. Local role: fused
`workspace @ host` sidebar rows over peer-reported detail — **folded by default** (click a
workspace row to fold/unfold its session rows, like the local workspace list; the row shows
a session count and a state dot only when something is happening), whole-page takeover with
`?rs-open=` session deep links, managed `ssh -N -L` tunnels (user-triggered start/stop,
auto-reconnect while active), and remote `dsh web` bootstrap via ssh + `nohup` or the optional
`systemd --user` installer (the nohup path inherits `SSH_CONNECTION`, so DSH's own SSH detection
disables the remote's desktop-facing features; the systemd path applies the DSH 0.3 desktop
guards explicitly and exposes the login token through the user journal). The sidebar's panel list carries a scroll cap
and the fused rows hide in the collapsed rail, so the workspace region below can never be
pushed out of the column. Peer role: v6 self-status (health, pending
approvals, workspaces/sessions; `reportDetail: false` for counts-only) plus the deep-link
listener. Remotes run vanilla official dsh plus this one plugin. Loopback-only everywhere;
BatchMode keys; no credentials handled. No build step — `lib/` is the source; `npm test`
covers the pending tracker, registry v2, tunnel surface, detail grouping, and the browser
half (module contract, fused-row registration diffing, fold/unfold, deep link, peer gating)
with real React/jsdom.

## 许可证

MIT（继承上游）。
