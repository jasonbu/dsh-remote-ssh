# Desktop 远程访问设计：低侵入优先，统一 iframe 为备选

> 状态：设计与实现边界记录。原生 guest / Web iframe、按主机保活、整组折叠及 SSH 自动恢复配对已实现，并有模拟回归覆盖；尚未完成 Electron 端到端验收。后文 relay 仅为未采用、未实现的备选。
> 首次接口核对环境：DSH Desktop 0.2.1-rc.2、dsh-server-hub 0.3.0-beta.1；SSH 自动配对另核对 Desktop 0.2.1-rc.3 的 Connection 鉴权与 launch token 可复用语义。
> 最新取舍：用户优先要求远端独立、保持现有体验、原生 Desktop 可访问，而不是强制两端使用 iframe。因此优先采用本节的原生 guest/webview 方案；后文 relay 仅保留为严格统一 iframe 的备选，不计划部署。

## 0. 当前推荐：只适配本地承载层

```text
本地 remote 插件
  ├─ 原有主机列表、设置、整页视图、返回本地
  ├─ 原有 SSH 隧道 / 远端 dsh web 自动拉起
  └─ 页面承载适配
       ├─ Web：iframe
       └─ Desktop：官方 browser bridge → 隔离 webview
                         │
                         └─ SSH 转发端口 → 远端官方 dsh web
```

- 远端基础访问不安装 hub、不部署 relay、不改认证、不改官方 DSH。remote 的 peer 是状态融合/会话深链增强项，不应成为打开远端页面的硬依赖。
- Desktop 使用官方 `dshDesktop.browser.acquire/release` 的 lease 与 partition，仍填满 remote 原来的整页容器，不自动跳到右侧窄浏览器面板。
- token 直接用于该 guest 内的首次顶层认证导航；cookie 留在 Desktop guest 的独立存储账户内，页面、API、WS 沿用官方浏览器流程。不把 token 或 cookie 塞进 SSH 命令，也不加认证反代。
- Web 保持 iframe，不为获得“统一标签名”额外引入代理；HTTP loopback 场景要对齐可达 hostname，并保留正常配对。
- 不修改 Electron 应用包、preload、webSecurity，不向远端页面注入本地主控桥；只使用现有桥约定。当前优先使用 guest；不可用且存在右侧浏览器服务时回退该面板。Desktop iframe 仍可能 401，不能把内嵌对照模式当作认证兼容已通过。

### 已核对的接口与本地落点

- [当前 Desktop preload](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/lib/preload-app.cjs#L754-L792>) 提供版本 1 的 `browser.acquire/release`；只有应用主框架获得该 browser 能力。
- [当前窗口配置](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/lib/main.js#L11960-L11968>) 已对主窗口开启 webview，同时保持 webSecurity、sandbox 与 contextIsolation。
- remote 的 [GuestFrame](<../lib/client.js>) 已实现官方 lease 引导、生命周期释放，以及重载和显式导航命令；[保活回归](<../.verify/keepalive.mjs>) 覆盖按主机缓存与后台事件隔离。jsdom 只证明模拟桥与文档身份保持，不代表当前 Desktop 已完成实机验收。
- 实现对照官方 provider 的 [guest 生命周期](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-browser/lib/client.js#L1158-L1223>)，已消费异步 loadURL 拒绝、忽略 about:blank 配对回调及取消/子框架加载错误。真实 Cookie、WS 与宿主挂载策略仍需 Electron 验收；页面 load 事件也不能证明认证成功。
- [重载与承载切换](<../lib/client.js>) 的 guest 路径已观察 `reloadKey` / `requestKey`，并按主机独立重载。另有一项待单独修复：设置中的「改用面板」当前设置 `forceInline`，实际退到 iframe，文案与行为不符；本次提交整理不混入这一运行逻辑修改。

### 远端独立性的功能边界

| 模式 | 保留 | 限制 |
| --- | --- | --- |
| 纯官方远端（推荐基础模式） | 主机切换、SSH 自动拉起、token 配对、完整远端页面、在远端自己的 UI 中管理会话 | 没有 peer 时，不承诺本地主控的融合工作区/会话列表、精细等待徽标或 `rs-open` 深链。 |
| 可选轻量 peer | 上述基础能力，以及现有融合列表、状态与深链 | 远端额外安装 peer，但可随时停用，不能影响基础打开链路；无需 hub 或 relay。 |

已落地的本地承载层还需在实际 Desktop 上完整验收：原位挂载 → 正确/错误 token → 会话可操作且 WS 正常 → 返回本地后恢复 → 重载 → 隧道重连 → 远端不装 peer 仍可打开。

### 当前桌面壳的已知限制

这些不是换一个前端标签就能消除的限制：

- [partition 创建](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/lib/main.js#L10490-L10535>) 没有 `persist:` 前缀，只在 Desktop 进程内复用 cookie。退出并重启 Desktop 后 cookie 消失；SSH 管理的主机现在可以按下节自动重取 token 配对，但这不等于持久化 guest Cookie。不能把 localStorage 的“以前提交过 token”当作仍已登录，也不持久保存 token 自动重放。
- [guest 会话策略](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/lib/main.js#L10623-L10646>) 明确阻止下载、拒绝权限请求；普通文本输入/操作与程序化剪贴板、通知、下载等能力不能混为一谈。无法承诺完整等同 Chrome App。
- bridge 的 acquire 参数只是稳定的存储账户字符串，不要求本地真实工作区。现有 `remote-ssh:<hostId>` 可用，无需伪造本地目录；目标更换时应同时考虑账户隔离。

如果“完整下载能力、持久登录、完整浏览器权限”也是不可退让的要求，Web + Chrome App 是现成路径；若必须全部在原生 Desktop 内，需要上游公开相应的受控浏览器能力，再由本地插件接入，而不是绕过沙箱或修改远端。

### SSH 自动恢复配对（已实现）

- [Node 侧敏感读取](<../lib/index.js>) 只接受已登记主机 ID 和一致的本地 URL，沿用其 SSH alias，执行固定的 `LC_ALL=C grep -aE 'https?://.*[?&]token=' "$HOME/.dsh/remote-web.log" | tail -c 65536`，先筛选链接再限制输出，避免运行久了普通日志淹没启动链接。只提取最后一个匹配远端端口、回环地址与根路径的配对 URL 中的 token，绝不把日志 URL 用作浏览器导航目标。
- [客户端触发](<../lib/client.js>) 以原生 guest 自己提交的同源主文档 HTTP 401 为准；Host 的匿名探测看不到 guest Cookie，不能触发已登录 guest 反复配对。Web iframe 仅首次尚无配对标记且探测到认证页时自动尝试，无法跨源读取其 HTTP 状态。
- 每个主机地址 / SSH 身份在当前界面生命周期内最多自动读取一次。SSH 限时 10 秒、限制输出；同主机并发合并，完成后有 10 秒冷却，token 不缓存到注册表或 localStorage。失败保留手工入口与「SSH 配对」显式重试，不循环读日志或重启服务。
- 新敏感接口复用官方 `connection.admit(request)` 且要求 owner 身份；仅回环访问不足以放行。未知鉴权接口 fail closed。响应 `no-store`，错误不带原始 stdout / stderr。
- 切换主机、返回本地、打开表单、删改主机或切换承载后，旧读取结果不会复活；手动输入和手工配对优先。原生 401 页面即使触发 `did-finish-load` 也不算认证成功。
- 官方 launch token 在同一远端进程内可复用，重启远端后须读取最新日志。远端服务若不把配对链接写入上述固定日志，或 SSH / 日志权限有问题，仍需手动输入。此方案不要求改远端，不等于自动化已完成真实 Electron / Cookie / WS 端到端验收。

以下章节是前一阶段“严格两端都用 iframe”的方案，仅供备选。

## 1. 统一 iframe 备选的目标

可以只保留 remote，并维持现有交互：选主机、自动起 SSH 隧道、必要时拉起远端 DSH、第一次输入 token、之后直接打开会话。

但不能仅把 Desktop 的 webview 标签换成 iframe。若未来强制两端均使用 iframe，可评估 **remote 插件内部的隔离回环中继（relay）**；当前未采用：

- 每个远端分配一个独立的 `http://127.0.0.1:<relayPort>` origin。
- 用户在原有设置行输入 token，由本地主控 Node 端换取、保管远端 cookie。
- iframe 访问 relay，不直接访问 SSH 转发端口；relay 的每个 HTTP / WebSocket 请求都检查连接级 capability，再带目标 cookie 访问远端。
- 保留远端原来的认证、Cookie 属性与 Host / Origin 防线，不关闭 Electron 的 webSecurity。

这不是要求用户额外部署服务：relay 与 remote 插件同进程，由插件管理端口、连接和释放；但每个已连接远端会额外占用一个本地监听端口。

## 2. 为什么不能直接照搬 hub

hub 的基础承载是直接 iframe，没有通用网页反向代理或 Desktop cookie 适配。

- 已核对的 `dsh-server-hub@0.3.0-beta.1` 在 Web 下对齐回环 hostname，避免 `localhost` 与 `127.0.0.1` 被当成不同站点。
- 该版本的 iframe 直接使用实例 URL，没有因此适配 Desktop 的跨站 Cookie。
- hub 的远程 Agent 凭据与事件流属于另一套派单功能，不是 iframe 页面认证的解决方案。

当前原生 Desktop 顶层是 `dsh-app://app`，远端页面是 HTTP 回环地址，二者跨站。远端根页面与 API 仍需要 signed cookie。输入 token 只能兑换 cookie，不能令 `SameSite=Strict` cookie 随跨站 iframe 请求发送。

因此，“HTTP Web 页面中正常”不等于“原生 Desktop iframe 中正常”；本轮没有把 hub 的桌面兼容视作已验证事实。

## 3. 新链路

```text
原生 Desktop / 本机 Web
  │
  ├─ 原有 remote 工具栏：选主机、设置、token 输入、返回本地
  │    │
  │    └─ 已认证的主控 API：显式提交 token / 查询配对状态 / 创建视图
  │              │
  │              ▼
  │        remote Node 插件
  │          ├─ 原有 Registry、TunnelManager、nohup bootstrap（不改）
  │          ├─ 远端 cookie：仅 Host 持有
  │          └─ 每远端独立 relay：127.0.0.1:<随机端口>
  │
  └─ iframe
       src = http://127.0.0.1:<relayPort>/<随机 capability>/
                 │ HTTP / API / WebSocket / SSE
                 ▼
             relay 验证 capability
                 │ 丢弃浏览器凭据、附加目标 cookie
                 ▼
          127.0.0.1:<SSH localPort>
                 │ 原有 ssh -N -L
                 ▼
             远端官方 dsh web
```

**SSH localPort 与 relayPort 是两个端口。** 前者维持现有转发；后者只承载已配对的浏览器视图。

## 4. token 输入与状态机

### 用户看到的流程

1. 继续点 remote 主机或会话行，沿用现有 SSH 自动启动和远端拉起。
2. 未配对时在画面里显示“连接已就绪，请输入远端 token”，允许展开现有设置行。
3. 输入原始 token，或粘贴含 `?token=...` 的完整启动 URL；点“配对”。不要求把 token 发给 Agent。
4. 主控在服务端完成认证，成功后创建 relay、加载 iframe，并保留原有会话深链。
5. cookie 过期时显示“认证已过期，请重新配对”；隧道故障与认证失效分别显示。

粘贴完整 URL 时只提取唯一的 token 参数，**不能用 URL 中的主机或端口覆盖当前已登记的目标**。切换主机、认证成功后清空输入，不把 token 放进 iframe URL、localStorage、日志或主机注册表。

### Host 配对流程

1. 按 hostId 解析注册表中的固定目标；此方案第一版只接受已登记的回环 HTTP / HTTPS origin。
2. 经主控已认证 API 显式收到 token，使用服务端请求访问目标 `/?token=...`，不自动跟随重定向。
3. 只接受预期的同目标根路径认证响应及 DSH 认证 cookie；跨目标重定向一律拒绝。
4. 再用得到的 cookie 请求目标根页面，验证确实能返回 DSH 页面，才记录配对成功。
5. 清除 token，返回不含秘密的配对状态。iframe 的 `onLoad` **不再作为认证成功依据**。
6. 配对请求、cookie 和 relay lease 均绑定 hostId 与目标 origin。目标修改、删除或请求期间配置变化时，旧结果不得挂到新目标。

正常使用时，持久化 cookie 应放进 DSH credentials provider，按目标 origin / hostId 隔离；不额外宣称该 provider 一定提供加密。若第一阶段只用内存，必须清楚告知“主控重启需重新配对”，不能冒充原有持久登录体验。

建议状态分开表达：

```text
隧道：stopped → connecting → ready / failed
认证：unpaired → pairing → paired / expired / failed
视图：closed → opening → open / failed
```

## 5. relay 的协议契约

### 入口与资源路径

使用连接寿命内的 256-bit 随机 capability 路径，末尾必须有 `/`：

```text
http://127.0.0.1:<relayPort>/<capability>/
http://127.0.0.1:<relayPort>/<capability>/assets/...
http://127.0.0.1:<relayPort>/<capability>/api/...
ws://127.0.0.1:<relayPort>/<capability>/api/remote.mux
```

capability 是 bearer secret，不是用户输入的远端 token，不使用 fragment（服务端收不到），不持久化到 localStorage，也不记录完整访问 URL。

每次请求验证 socket 对端、精确 Host 和 capability；去掉 capability 前缀后，只转发到这个 relay 绑定的固定目标。没有 capability 或逃出前缀的路径返回拒绝，不提供透明根路径兜底，不接收任意 `url=` 目标。

当前 DSH 的 HTML、assets、插件与核心 RPC 大多采用文档相对路径，因此目录前缀可行。不应把所有 JS 做字符串替换：保留远端自己的 boot 数据和插件清单，仅对必要的 HTML base、显式 transport base 与同目标重定向做受控适配。

远端 `?rs-open=` 深链继续附加在 iframe 根 URL；认证先单独完成，不把 token 与深链绑在同一次可能丢 query 的 303 跳转里。

### HTTP、WebSocket 与 SSE

- 去掉入站 Cookie、Authorization、Host、Origin、Fetch Metadata 和 hop-by-hop 头，再生成目标 Host / 必要的目标 Origin，只附带该远端的认证 cookie。**不能转发本地主控 cookie。**
- 上游 Set-Cookie 只由 Host 更新该目标的 cookie 状态，不返回给 iframe；Location 仅允许映射回当前固定目标。
- 请求、响应尽量流式转发，保持上传、取消、背压和断连传播；不全量缓冲附件或 SSE，不给长期事件流套普通短超时。
- 必须支持核心 WebSocket `/api/remote.mux` 的 Upgrade、握手头、head 字节、双向背压和关闭传播，不能只实现普通 HTTP。
- iframe 内文档以自身 relay HTTP base 解析 WS；远端若显式注入 transport base，则改为该 relay 的 capability 根路径，不能保留目标直连地址或指向父 Desktop 的 transport。
- API 变更请求和 WS 校验 Origin 等于 relay 自身 origin；入口导航可无 Origin，但必须持有 capability。不要开放通用跨源 CORS。
- 设置 `Cache-Control: no-store` 与页面响应级 `Referrer-Policy: no-referrer`，防止 capability 通过缓存、Referer 或日志传播。
- cookie 失效须撤销或阻断对应转发，向主控暴露可识别状态；注销/删除/释放时关闭该 lease 的 WS 与事件流。

## 6. 为什么是独立 origin，不是主控同源路径

不要直接把远端 HTML 塞进 `dsh-app://app/api/remote-ssh/view/...`。

它虽然能复用 Desktop 自身的协议转发，但会让远端脚本与父页面同源，进而访问父 DOM、主控 API 以及 `parent.dshDesktop` 等桥对象。不同 URL 路径不是浏览器安全隔离。

**每个远端一个独立端口**，才能同时与本地主控、其他远端分离；不能用“一个 relay 端口 + 不同 hostId 路径”冒充 origin 隔离。

iframe 可从窄 sandbox 开始：

```html
sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
allow="clipboard-read; clipboard-write; fullscreen"
referrerpolicy="no-referrer"
```

这里允许 same-origin，是为了远端页面保留自己的正常 origin、storage 与 API 行为；由于 relay 本来就与父页面跨源，不会因此获得父页面同源权限。弹窗等能力按实际需求逐项增权，不默认允许顶层导航。

## 7. relay 备选的改动范围（未采用）

下表只描述将来若选择 relay 的潜在工作，不是当前 guest / 保活实现清单。

| 位置 | 后续改动 |
| --- | --- |
| [Node 入口](<../lib/index.js>) | 在主控控制路由下增加配对、状态、视图 lease / 注销接口；接入 relay 生命周期。新控制接口必须通过 Connection 鉴权，不能仅凭回环放行。 |
| 新的 `lib/frame-relay.js` | 独立监听端口、capability admission、HTTP / WS 流式转发、凭据隔离、资源与重定向适配。 |
| [原有 token / iframe 逻辑](<../lib/client.js>) | 改为服务端配对；iframe 仅使用 Host 返回的 relay URL，状态由 Host 确认。 |
| [现有工具栏](<../lib/client.js>) | 保留交互布局；输入接受 token / 完整 URL，显示真实认证状态；不继续自动跳浏览器面板。 |
| [SSH 与远端拉起](<../lib/index.js>) | 保留，不把 token 流程耦合进 SSH 启动命令，也不自动修改远端认证配置。 |
| [现有前端回归](<../.verify/client-smoke.mjs>) | 增加配对失败、真实成功、过期、host 切换、会话深链、iframe 保活及不自动调用 Desktop guest 的检查。 |
| 新的 `.verify/frame-relay.mjs` | 使用模拟认证目标覆盖凭据、路径、流式 HTTP、WS、撤销与资源释放，不连接真实 SSH 主机。 |

Connection 接口要做明确版本适配：当前版本使用 `admit`，旧版可能是 `requestRejection`；未知形状应 fail closed，不能靠“没报错”判为已认证。现有 peer 只读状态协议和 SSH 生命周期不因此重写。

第一版不搬 hub 的端口扫描、远程 Agent 派单或全量 iframe 预加载；保留 remote 已有体验。已有 GuestFrame / 浏览器面板代码可暂时作为**显式手动回退**，等实机 iframe 验收通过再决定清理，不能静默回退后仍声称“iframe 已通过”。

## 8. 验收与限制

先做最小验证，再投入完整迁移：

1. 当前 Electron 内的 iframe 能加载独立 HTTP loopback relay；检查混合内容与 CSP / frame-ancestors。若被拦，不关闭 webSecurity 或削弱 Cookie 属性。
2. 输入正确 token 后远端首页、API 与 `/api/remote.mux` 均成功；错误 token 不显示成功；token 不出现在 iframe src。
3. 能实际打开会话、发送消息并收到流式输出，而不只是 iframe `load` 事件触发。
4. SSH 断线、远端重启与原有自动拉起不退化；明确停止后不由 relay 意外启动。
5. 审批、提问、会话深链、切回本地再回来、上传下载、剪贴板、长 SSE 均实测。
6. 未带 capability、错误 Host、跨源 POST / WS、跨目标重定向均被拒绝；本地主控凭据不抵达模拟远端；不同远端无同源父/兄弟访问能力。
7. 删除主机、修改目标、停止视图、插件 dispose 后释放端口与连接；错误配对与并发配对没有残留 listener / lease。
8. 本机 HTTP Web 与原生 Desktop 分别验收；远程浏览器访问另一台机器的主控、反代 Web 子路径、HTTPS / PNA 等不自动纳入首版承诺。

第三方插件如果写死根路径 `/api/...`、绝对目标地址、service-worker scope 或 frame 禁止策略，不保证仅靠目录代理兼容；应失败可见、逐项适配，不能把逃逸请求偷偷落到主控根 API。

relay 部分仅为架构核对与备选设计，未实现、未部署。当前八组回归覆盖 Host、Registry、启动 shell、客户端、按主机保活、整组折叠、SSH token 安全读取与自动配对竞态；它们是模拟验证，既不证明 relay 方案可用，也不替代 Electron 端到端验收。
