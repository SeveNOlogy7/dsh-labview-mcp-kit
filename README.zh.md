# dsh-labview-mcp-kit

一个 DeepSeek Harness bundle，通过内置的 `@deepseek-ai/dsh-mcp-client` 桥接，挂载上游
[Zuehlke/labview-mcp](https://github.com/Zuehlke/labview-mcp) 服务器 —— 130 个用于驱动运行中
LabVIEW 实例的工具。

有两点使它不只是一段 JSON 配置：

- **它负责安装服务器。** 桥接需要一个可执行文件，而发布包是 62 MB 的 Windows 二进制，不适合
  放在插件包内。bundle 会把固定的发布版本下载到 DSH home，在解包前校验其 SHA-256，并告知你
  这棵目录树来自哪个 pin。
- **它不会把 130 个 schema 塞进每个请求。** 上游的 `tools/list` 有 295 kB，约 75k token。
  每个 `mcp__labview__*` 工具在会话显式揭示前都是隐藏的；核心集合（status、describe、
  inspect、open/close）保持可见，其余由 `labview_tools` 按名称或关键字揭示。

## 环境要求

| | |
|---|---|
| Harness | 带 `@deepseek-ai/dsh-mcp-client` 的 DeepSeek Harness（任意当前 profile） |
| 平台 | Windows x64 —— 上游服务器是单个 Windows 可执行文件 |
| LabVIEW | 需要安装 LabVIEW，`lvai_*` 工具还要求 LabVIEW **正在运行** |
| 网络 | 首次使用时从 `github.com` 下载一次；之后可离线运行 |

bundle 不要求 `PATH` 中有 Node 或 .NET：它在 DSH home 下写入一个启动器，并用 harness 自身的
可执行文件启动它。

## 安装

从 npm 安装：在 DSH 的**插件 → 添加插件**中填写

```text
dsh-labview-mcp-kit
```

或者从本仓库的检出目录（`E:\dsh-LabVIEW-mcp`）用插件管理器的本地目录安装。包名是
`dsh-labview-mcp-kit`，其 `cordis.patch.yml` 会插入两行：

1. `labview-mcp-runtime` —— 本包的主机插件。它写入
   `<DSH home>/labview-mcp/launch.mjs`，并在运行时缺失时启动下载。
2. `labview-mcp-bridge` —— `@deepseek-ai/dsh-mcp-client`，`serverName: labview`，
   `transport: stdio`，命令为 `process.execPath` 并带 `ELECTRON_RUN_AS_NODE=1`，
   参数为 `<DSH home>/labview-mcp/launch.mjs`。

首次启动会下载并解包发布包（正常网络下约 20 s）。在此期间桥接会重试并自行连接；若它已经
放弃，重启一次 DSH 即可。

## 工具

| 工具 | 作用 |
|---|---|
| `labview_mcp_status` | 如实报告：pin、启动器、可执行文件、已安装的 `VERSION.txt`、下载进度、会话已桥接多少工具、揭示策略、下一步。 |
| `labview_mcp_install` | 下载、校验并解包固定版本的发布包。幂等；`waitMs` 限定等待时间（默认 60 s），下载在后台继续。`force` 强制重装。 |
| `labview_tools` | 为本会话揭示桥接能力：`names` 指定具体工具，`query` 按关键字，`all: true` 为整个目录，不带参数则为推荐集合。 |
| `labview_agent` | 把一个 LabVIEW 任务交给八个上游角色 agent 之一（`labview-vi-generator`、`labview-vi-editor`、`labview-class-generator`、`labview-caraya-unit-test`、`labview-lunit-unit-test`、`labview-vitester-unit-test`、`labview-doc-generator`、`labview-dqmh-module`），以真实子 agent 形式运行。 |
| `labview_mcp_doctor` | 按依赖顺序的十二项检查 —— 状态目录、启动器、运行库、pin、`VERSION.txt`、安装锁、残留、下载缓存、角色文档、子 agent 提供方、桥接、真实握手 —— 并针对第一处失败给出一个 `next:` 动作。除创建状态目录外只读；`probe: false` 跳过启动服务器。 |

其余一切以 `mcp__labview__<tool>` 形式提供 —— `lvai_status`、`lvai_describe_vi`、
`lvai_generate_vi`、`pylv_*` 等。不带参数调用 `labview_tools` 可查看当前可用的工具。

## 子 agent

上游在 `agents/` 下提供八个角色 agent（并在 `bin/claude/agents/` 下提供可直接用于客户端的
副本）。DSH 没有按文件区分的 agent 目录，因此本 bundle 通过 `labview_agent` 暴露它们：每次
调用启动一个普通 DSH 子 agent，它由**你的** preset 组合而成，并原样接收上游角色文档作为任务
文本。

```text
labview_agent(agent: "labview-vi-generator", prompt: "…paths, target folder, .lvproj, the user's words…")
```

实际含义如下：

- **preset 选择器中不会出现任何条目。** 没有声明 `preset-labview-*` 行；八个角色只作为同一个
  工具的 `agent` 取值存在。因此子 agent 继承你所在会话的 preset、模型路由和工具面 —— 包括
  八个核心 LabVIEW 工具，其余工具只需一次 `labview_tools` 调用。
- **角色文档必须已安装。** 它从
  `<DSH home>/labview-mcp/runtime/bin/claude/agents/<id>.md` 读取；文档缺失时会在任何子 agent
  启动前失败，并在消息中点名 `labview_mcp_install`。`labview_mcp_status` 会打印
  `agents: N/8 documents present`。
- **按角色要求传参。** 上游说明中的规则依然成立：路径、目标文件夹、`.lvproj`，以及用户自己
  的话。`labview_agent` 的描述携带各角色“传什么”的表格；它构造的 prompt 以上游的 `tools:`
  允许列表和三条 DSH 规则开头（在别的 agent 可能占用 LabVIEW 时绝不打开/关闭项目或替换
  子 VI；以 `NEEDS CLARIFICATION` 块结束而不是给同级 agent 发消息；先揭示隐藏的 LabVIEW
  工具）。
- **续接使用 `send_message`。** 上游写作 `SendMessage(<child>, …)`；这里的子 agent 名称会在
  工具结果中返回，用 `send_message(agent: <name>, …)` 续接同一个子 agent。
- **允许列表是指导，不是策略。** 上游的 `tools:` 列表以散文形式给出；子 agent 实际能调用什么
  仍由揭示门控和它的 preset 决定。

## 设置页

**设置 → LabVIEW MCP。** 它显示与 doctor 相同的十二项检查（按依赖顺序，带
`HEALTHY` / `USABLE` / `BROKEN` 结论），并允许为每个角色固定模型。

| 部分 | 作用 |
|---|---|
| 状态卡 | doctor 的检查结果原样呈现，另有 `probe` 复选框（真正启动一次服务器握手）和重新检查按钮。 |
| 角色表 | 每个角色一行：用途、当前继承的模型、两个下拉框（先选 provider，再选该 provider 的模型）。`Save` 写入固定项，`Reset` 删除它、恢复继承。 |
| 页脚 | 固定项文件位置，以及已固定多少角色。 |

固定项保存在 `<DSH home>/labview-mcp/agents.json`，并在**每次** `labview_agent`
调用时读取，因此改动对下一次委派即刻生效，无需重启。固定项是 `{provider, model}`，
两者都必须存在于页面加载到的实时目录中，否则会被拒绝，错误信息会列出实际可用的
provider 与 model。保持在 `(inherit)` 的角色不会发送任何 `agentOptions`，子 agent 继续
沿用父级的模型。

设置页是浏览器端的伴侣，不是新的状态源：同样的状态由 `labview_mcp_status`
（`agent models : N of 8 pinned`）报告，也可以直接查看 `agents.json`。页面请求发往
DSH 已鉴权通道上的 `POST /api/labview/settings`；页面自己从不拼 URL，因此通过隧道
访问 DSH 时同样可用。`labview_mcp_status` 还会报告页面路由是否真的注册成功
（`settings page  : registered (POST /api/labview/settings)`，否则给出原因）——页面
静默消失时，这是外部唯一能看到的线索。

## 揭示策略

patch 行配置中的 `reveal`：

- `core`（默认）—— 回答“LabVIEW 正在做什么”的八个工具
  （`lvai_status`、`lvai_labview_state`、`lvai_describe_vi`、
  `lvai_describe_project`、`lvai_error_list`、`lvai_vi_terminals`、
  `lvai_open_file`、`lvai_close_vi`）立即可见。
- `none` —— 所有桥接工具在 `labview_tools` 调用前均隐藏。
- `all` —— 不隐藏；完整的 70k token 目录出现在每个请求中。只有在你确定需要时才使用。

隐藏工具在两处强制执行：这些 schema 会从该会话面向模型的工具列表中移除；同时调度守卫会拒绝
仍然指名隐藏工具的调用，并指向 `labview_tools`。

不带参数的 `labview_tools` 会在核心八个之外再揭示一个固定的起始集合
（`lvai_ensure_labview`、`lvai_palette_index`、`lvai_example_index`、
`lvai_exec_state`、`lvai_convert_vi_to_aixml`、`lvai_convert_aixml_to_vi`、
`lvai_validate_aixml`、`lvai_generate_vi`）—— 之所以固定而非推导，是为了让上游发布新版本后
同一次调用仍揭示同样的工具。桥接没有的名称会被忽略，回答中会说明还有多少工具保持隐藏。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `reveal` | `core` | `core`、`none` 或 `all` —— 见上文。 |
| `autoProvision` | `true` | 启动时若运行时缺失则安装。 |
| `runtimeZip` | — | 使用本地发布包而非下载。 |
| `runtimeUrl` | 固定的 GitHub 发布地址 | 覆盖下载 URL。 |
| `runtimeSha256` | 固定的摘要 | `runtimeUrl`/`runtimeZip` 的期望摘要。 |

覆盖后的摘要与固定摘要按完全相同的方式校验；不匹配则不会解包任何内容。

## 信任与失败行为

- 归档只有在 sha256 与 pin（或你传入的摘要）匹配后才解包。不匹配时会删除已下载的归档，而你
  提供的 `runtimeZip` 保持不动。
- 只有当 `bin/LabVIEWMCP.exe` 至少 1 MiB 时，目录树才算可运行，因此写了一半或被截断的安装
  永远不会被读作就绪。
- 替换是一次重命名：旧目录树先移开，若新树无法移入则恢复旧树，因此运行中的服务器会让安装
  失败，而不是留下一个空的运行时。残留的 `runtime.old-*` 目录会在下次安装时清理。
- 同一时间只有一个 DSH 窗口执行安装（`provision.lock`，20 分钟后过期）；第二个窗口会报告
  另一个窗口已在安装。
- `tar.exe` 运行上限为 10 分钟，因此卡住解包会释放 `labview_mcp_install`，而不是把它卡到
  重启。
- 生成的 shim 在其 stdin 关闭时停止服务器：桥接的清理过程在 Windows 上无法传递信号，而失联的
  服务器会占用运行时目录，妨碍下一次安装。

## DSH home 中生成的内容

```
~/.dsh/labview-mcp/
├── launch.mjs        generated stdio shim (rewritten on every start)
├── runtime.json      { exe, args, cwd, pin, installedAt } read by the shim
├── provision.lock    held while one window installs the runtime
├── downloads/        the release archive, reused while its digest matches
├── staging/          extraction scratch space, removed afterwards
└── runtime/          the unpacked release: bin/, docs/, VERSION.txt
```

不会向 profile 的 `node_modules` 写入任何内容，两个 profile 共享同一份运行时。

## 验证安装

1. `labview_mcp_status` —— `runtime` 显示已安装，`bridged tools` 非零。
2. 不带参数调用 `labview_tools` —— 列出核心集合。
3. 请求 `lvai_status` —— 它报告 LabVIEW MCP 版本、AI 加载项指纹和 `labviewInUse`。
4. 关闭 LabVIEW 后，`lvai_status` 仍会应答并报告应用缺失；此时 `lvai_*` 创作类工具会说明
   需要打开什么。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| `bridged tools: none registered yet` | 桥接尚未连接。`labview_mcp_status` 会显示可执行文件是否存在；若存在，重启一次 DSH。 |
| 启动器退出并提示 `[...] the LabVIEW MCP runtime is not installed` | 预置（provisioning）尚未完成。调用 `labview_mcp_install`，或检查下载是否被代理阻断。 |
| `labview_mcp_install` 中出现 `sha256 mismatch` | 下载到的字节不是固定发布版本（代理、文件被截断、pin 变更）。删除 `downloads/` 中的归档后重试，或传入已验证的本地 `runtimeZip`。 |
| `lvai_status` 提示加载项缺失 | 安装发布包随附的 LabVIEW AI 加载项（`bin/scripts`），然后重启 LabVIEW。 |
| 一段时间后工具消失 | 会话的揭示状态是按 agent 隔离的：新会话从配置的策略开始。 |

## 本包的结构

```
package.json          dsh.bundle.patch, exports, files
cordis.patch.yml      the rows the harness loads
lib/index.js          host plugin: tools, reveal gate, provisioning kick-off
lib/agents.js         the eight role agents, their documents and prompt envelope
lib/doctor.js         the twelve checks, the probe and the report
lib/settings.js       the settings route, the pin store and the model catalog
lib/home.js           DSH home resolution, shared with the patch expression
lib/runtime.js        pin, download, digest check, extraction
lib/launcher.js       launcher + runtime.json writer
lib/download.js       redirect-following download with a digest
lib/launch-template.mjs  the stdio shim that gets copied into the DSH home
ui/client.js          the settings page (browser half, own package.json)
skills/labview-mcp-doctor/SKILL.md  the model-facing doctor skill
locale/{en,zh}.json   plugin-page title and description
CHANGELOG.md          release notes
docs/DETAIL.md        the one-image detail page (DETAIL.zh.md for Chinese)
docs/releasing.md     the release path: gates, tag, trusted publishing
scripts/verify-runtime.mjs  provision + handshake check for one DSH home
.github/workflows/publish.yml  CI: verify on Windows, publish on a v* tag
test/                 node --test suites for the patch, the runtime, the shim, the plugin, its lifecycle, the agents, the doctor and the settings page
```

运行 `npm test`（或 `node --test "test/**/*.test.mjs"`）—— 不需要网络、DSH 或 LabVIEW。

对一个安装做端到端检查（预置、启动启动器、进行 MCP 对话、调用 `lvai_status`）：

```
node scripts/verify-runtime.mjs                                  # the real DSH home
node scripts/verify-runtime.mjs --home .tmp/home --zip release.zip
node scripts/verify-runtime.mjs --url https://…/labview-mcp.zip --sha256 <hex>
```

## 发布

`1.0.0` 是手动发布的；之后的每个版本由 `.github/workflows/publish.yml` 在推送
`v*` 标签时发布：

```
npm version patch --no-git-tag-version   # 同时把 ui/package.json 改成同一版本
$EDITOR CHANGELOG.md
npm test && npm pack --dry-run
git commit -am "release: 1.1.2" && git push origin main
git tag v1.1.2 && git push origin v1.1.2
```

工作流在 Windows 上跑门禁（这个 bundle 真正运行的地方），拒绝与 `package.json`
版本不一致的标签，通过 npm Trusted Publishing（仓库里不存 token）以
`--provenance` 发布，并为该标签创建 GitHub release。一次性绑定：

```
npm trust github dsh-labview-mcp-kit --file publish.yml --repo SeveNOlogy7/dsh-labview-mcp-kit --allow-publish
```

新绑定必须在两天内完成第一次成功发布，否则会过期。完整流程（含 token 备选方案）
见 [docs/releasing.md](docs/releasing.md)。

## 致谢

上游服务器：[Zuehlke/labview-mcp](https://github.com/Zuehlke/labview-mcp)，MIT。
安装器/桥接的编排方式沿用 `dsh-windows-mcp`，即 DeepSeek Harness 自带的 MCP bundle。

## 与 ZCode 市场包的对比

[SeveNOlogy7/labview-mcp-zcode](https://github.com/SeveNOlogy7/labview-mcp-zcode)
把同一个上游发布版本提供给 ZCode：一个运行 `bin/launch.cmd` 的 `.mcp.json`（该命令用
`copy /b` 重组一个因 ZCode 50 MB 归档上限而被切分的二进制），外加一个只允许只读工具的
`PreToolUse` 钩子。本 bundle 保留了仍然适用的部分，替换了其余部分：

| ZCode 包 | 此处 |
|---|---|
| 使用 `powershell -Command & cmd /c launch.cmd` 的 `.mcp.json` | DSH 加载器能理解的 `cordis.patch.yml` 行 |
| 50 MB 切分二进制，首次运行时重组 | 固定发布版本一次性下载到 DSH home，sha256 已校验 |
| `PreToolUse` 只读工具允许列表 | 主机插件中的揭示门控（隐藏 schema、否决调度） |
| 无预置、无运行时状态 | `labview_mcp_install` + `labview_mcp_status` |
