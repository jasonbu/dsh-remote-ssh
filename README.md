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
   GPU01: 官方 dsh web（本插件以 peer 角色运行其中，经 nohup 拉起）
```

## 装

**本地（控制器）：**

```bash
dsh plugin --profile web add <本仓库地址或本地路径>
# 重启 dsh web
```

**远端（每台主机一次）：**

```bash
# 1. 官方 dsh（推荐 pnpm 部署；非交互 ssh 的 PATH 看不到 pnpm 的 bin，
#    引导脚本会按 $PNPM_HOME/bin → ~/.local/share/pnpm/bin → ~/Library/pnpm/bin 显式查找）
pnpm add -g @deepseek-ai/dsh
pnpm runtime set node 24 --global   # node 落在 pnpm 的 bin 里；旧版 pnpm 用 pnpm env use --global 24

> **pnpm 的 dsh 是 `#!/bin/sh` shim**：node 与真实入口的绝对路径在安装时写死在 shim 里，
> 所以引导脚本对它**直接执行**（喂给 node 会语法错误），并优先用 shim 旁边那个 node 做
> 版本检查。npm / nvm 部署仍然兼容（JS 入口 + 显式 node 启动），查找顺序：ssh PATH →
> pnpm bin → `~/.nvm` 里最新 → `~/.npm-global`。
> **node 选择是 nvm 优先**：nohup 启动脚本总是取 `~/.nvm` 里最新的 node 运行 dsh
> （非交互 ssh 的 PATH 里常见过旧的系统 node），nvm 为空才看 pnpm 的 node，再退回系统
> `node`，且低于 node 20 会拒绝启动并在状态条报错。dsh 通过选中的 node 显式启动（pnpm
> shim 除外——它自己解析 node，不经过 shebang）。引导脚本是 POSIX sh 且不使用 shell 通配
> （nvm 查找走 `find`），登录 shell 是 bash / zsh / dash 均已实测等价，也不依赖远端任何
> shell 初始化文件——LDAP 账号 `.zshrc` 里才有的 PATH 导出同样不需要。

# 2. 本插件以 peer 角色装入 web profile（源码方式，无需 pnpm）
git clone <本仓库地址> ~/.dsh-remote-ssh
#（克隆目标就是 ~/.dsh-remote-ssh 本身；用 tarball 则解压到该目录。
#  注意：下面的符号链接必须指向含 package.json 的那一层，别多套一层目录）
mkdir -p ~/.dsh/profiles/web ~/.dsh/profiles/node_modules
ln -sfn ~/.dsh-remote-ssh ~/.dsh/profiles/node_modules/dsh-remote-ssh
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
继承 `SSH_CONNECTION`，DSH 自身的 SSH 检测会自动关闭远端面向桌面的功能——上游
`docs/remote-host-setup.md` 的五组 patch 在这个模式下基本不再需要。

## 用

1. 本地侧边栏点「远程」→「＋ 添加」→ 填 **SSH 别名**（`~/.ssh/config` 里的 Host，支持
   ProxyJump / ProxyCommand / cloudflared 链）。本地端口留空自动分配（3100–3199）。
2. 首次连接：插件起隧道 → 探测远端端口 → 没有服务就 `nohup` 拉起 → 等就绪（状态条
   从「连接中」变「已连通」，约 10–20 秒）。
3. **SSH 自动配对**：Desktop 沙箱视图的主文档确实返回同源 HTTP 401 后，插件用该主机
   已登记的 SSH 别名，只读筛选 `~/.dsh/remote-web.log` 中含配对 URL 的行（最多回传 64 KiB），
   不会因启动后普通日志很多而丢掉启动链接；取**匹配远端端口的最新配对 URL**
   中的 token，交给原来的本地转发地址换 Cookie。Web iframe 只在首次尚未配对且探测到认证页时
   自动尝试；已有配对标记的 Web 主机不会因 Host 的匿名探测返回 401 就重复配对。
   - 每台主机的地址 / SSH 身份在当前本地界面生命周期内**最多自动尝试一次**；SSH 限时 10 秒，
     不轮询日志。失败、切走或手动填写 token 后不连续重试，也不让迟到结果覆盖另一个主机。
   - ⚙ 设置行的「**SSH 配对**」可显式重取（服务端有 10 秒冷却）；仍可粘贴 token / 完整 URL
     后点「配对」。普通 URL 主机没有 SSH 自动读取；远端未把启动链接写到上述日志时仍需手动配对。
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
| 远端拉起 | 无 | ssh + nohup（官方命令，无服务管理器） |
| 侧边栏 | 单行「远程」+ 整页接管 | 额外混排 `工作区 @ 主机` / 会话行 |
| 会话直达 | 无 | `?rs-open=` 深链（peer client 半面） |
| peer 载荷 | v5 匿名计数 | v6 + `detail`（可关） |
| 注册表 | `remote-dsh.json` v1 | `remote-ssh.json` v2（ssh 块） |

## 开发与测试

无构建步骤：`lib/` 就是源码（改 `lib/index.js` 需重启 dsh web；改 `lib/client.js` 刷新页面
即生效；改 `cordis.patch.yml` 热加载）。本地开发安装见上游
[docs/implementation.md](docs/implementation.md) 的源码安装一节。

```bash
npm install   # react/react-dom/jsdom，仅为测试
npm test      # host-pending + registry + launch-shells + ssh-token + client-smoke + keepalive + group-fold + auto-pair
```

已验证的端到端链路（macOS 控制器 → Linux 远端）：隧道启动 → 远端 nohup 引导 → v6 peer
状态穿透隧道 → 断线自动重连 → 显式停止后不复活。

## English notes

Single-package, two-role DSH plugin forked from hutao562/dsh-remote-dsh. Local role: fused
`workspace @ host` sidebar rows over peer-reported detail — **folded by default** (click a
workspace row to fold/unfold its session rows, like the local workspace list; the row shows
a session count and a state dot only when something is happening), whole-page takeover with
`?rs-open=` session deep links, managed `ssh -N -L` tunnels (user-triggered start/stop,
auto-reconnect while active), and remote `dsh web` bootstrap via ssh + `nohup` (official
command, no service manager — the inherited `SSH_CONNECTION` makes DSH's own SSH detection
disable the remote's desktop-facing features). The sidebar's panel list carries a scroll cap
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