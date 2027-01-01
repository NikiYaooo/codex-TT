# codex-TT

[English](README.en.md) | **简体中文**

[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6)](https://github.com/NikiYaooo/codex-TT/releases)
[![Version](https://img.shields.io/badge/version-v1.0.4-blue)](https://github.com/NikiYaooo/codex-TT/releases/tag/v1.0.4)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**codex-TT** 是一个常驻在 Codex 桌面版窗口边缘的 Windows 小工具。它读取当前账号的额度和主对话，在额度恢复后把续跑指令发回原来的对话；当 Codex 桌面版正持有某个对话的写入锁时，默认改用 Codex 原生队列，让 Codex 客户端自己接手。

> 这是第三方工具，与 OpenAI / Codex 没有隶属关系。它不会绕过额度限制，也不会修改 Codex 的安装文件、客户端代码或数据库。

## 界面预览

> 以下截图使用脱敏的演示数据，对话标题、项目名称和额度数值均为示例，不代表真实账号内容。

### 主面板

![codex-TT 主面板](docs/screenshots/main-panel.png)

面板显示当前额度、主对话列表和“立即续跑”按钮。示例中展示了“Codex 占用中 / Codex 队列中 / Codex 续跑中”三种状态。

### 设置页

![codex-TT 设置页（上半部分）](docs/screenshots/settings.png)

![codex-TT 设置页（下半部分）](docs/screenshots/settings-codex.png)

### 折叠按钮

![codex-TT 折叠按钮](docs/screenshots/collapsed.png)

折叠后是一个带任务数量角标的 48×48 小按钮，点击即可展开。

## 下载与运行（无需安装环境）

1. 打开 [GitHub Releases](https://github.com/NikiYaooo/codex-TT/releases/latest)。
2. 下载 **`codex-TT-v1.0.4-win32-x64.zip`**。
3. 把整个压缩包解压到任意目录，不要在压缩包预览窗口里直接运行。
4. 打开并登录 Codex 桌面版，然后双击解压目录中的 **`codex-TT.exe`**。

压缩包内已经包含 Windows 版 Electron 运行时，**不需要安装 Node.js、pnpm 或其他依赖**。要求 Windows 10/11 x64，以及一台已经登录 Codex 桌面版的电脑。

- 程序目前没有代码签名，首次运行时 Windows SmartScreen 可能提示“Windows 已保护你的电脑”。确认文件来源后，可以选择“更多信息 → 仍要运行”。
- 默认配置位置：`%APPDATA%\codex-TT\state.json`
- 日志位置：`%APPDATA%\codex-TT\logs\app.log`
- 删除程序：删除解压目录即可；如要同时清除设置，再删除 `%APPDATA%\codex-TT`。

## 快速使用

1. 启动 Codex 桌面版并登录。启动 `codex-TT.exe` 后，面板会吸附在 Codex 窗口右侧或左侧。
2. 在“额度中断”或“全部对话”中选择要续跑的**主对话**。点击对话行即可勾选或取消。
3. 保持“自动续跑”开启。额度恢复后，工具会自动发送续跑指令。
4. 如果当前额度已经可用，勾选对话可能会立即开始续跑；不想立刻运行，请先关闭“自动续跑”。
5. 需要手动处理时，可以点击底部的“立即续跑”。

### 状态说明

| 状态 | 含义 | 可以做什么 |
|---|---|---|
| 等待额度 | 额度尚未恢复，或在等下一次检查 | 等待；也可以取消勾选 |
| 排队中 | 已选中，等待本轮调度开始 | 等待，或点击对话行移出队列 |
| 启动续跑 | 正在启动工具托管的续跑会话 | 点击可取消 |
| 续跑中 | 回合由本工具的私有 `codex app-server` 执行 | 点击会停止并中断该回合 |
| Codex 占用中 | Codex 桌面版持有该对话写入锁，暂时无法由工具接管；工具每 30 秒重试 | 等待，或在设置中调整“Codex 占用时改用原生队列” |
| Codex 队列中 | 续跑消息已经写入 Codex 原生队列，等待 Codex 取走 | 点击对话行可以撤回该队列项 |
| Codex 续跑中 | 回合由 Codex 客户端自己执行 | 请到 Codex 中停止；本工具无法中断它 |
| 已停止 | 遇到错误，或 Codex 接手的回合状态为 `interrupted` | 到 Codex 确认情况；可点击“立即续跑”重新尝试 |

“Codex 接手续跑后被中断”表示 Codex 中的那个回合以 `interrupted` 结束，通常是因为在 Codex 里点了停止、关闭或切换会话，或者 Codex 取消了该队列回合。它不代表额度用尽或对话损坏。工具遇到这种情况会停止自动重试，避免反复发送续跑消息；如果确实没做完，请在 Codex 里继续，或重新点“立即续跑”。

> “立即续跑”和“重新勾选”都会向对话发送新的续跑消息，请先确认当前任务状态。

## 设置

- **自动续跑**：总开关。关闭后会暂停自动发送，并尝试撤回仍在 Codex 队列中的消息。
- **允许使用 credits**：默认关闭。普通额度不可用时，是否允许消耗 credits。
- **续跑时跳过审批**：以 `never` 审批策略启动由本工具托管的重跑回合。只在你信任该任务时开启。
- **Codex 占用时改用原生队列**：默认开启。对话被 Codex 桌面版占用时，通过 Codex 的队列让客户端接手；关闭后只等待占用解除并重试。
- **最多尝试次数 / 同时续跑数**：限制自动重试次数和并发数量。
- **续跑指令**：发回原对话的文字。默认要求先检查已有进度再继续。
- **窗口**：仅 Codex 前台时显示、贴边位置、窗口外优先/窗口内、阻止休眠、开机自启。
- **网络访问**：自动 / 跟随系统代理 / 直连。自动模式先跟随系统代理，失败后尝试直连。
- **codex.exe 路径**：默认自动发现；也可以手动指定。
- **诊断**：显示当前 `codex.exe` 版本、协议能力、Codex 窗口和扫描状态。

## 实现方式

codex-TT 不接管 Codex 桌面版自己的 app-server，而是启动一个独立的 `codex app-server` 子进程，通过 JSON-RPC 读取同一份 `CODEX_HOME` 中的数据：

- 读取额度和对话：`account/rateLimits/read`、`thread/list`、`thread/turns/list`、`thread/read`、`thread/goal/get`
- 工具托管的续跑：`thread/resume`、`turn/start`、`turn/interrupt`、`thread/goal/set`

常规流程：

```text
读取额度和主对话
  → 只有后端返回 ordinaryUsageAllowed = true（或显式允许 credits）才继续
  → thread/resume
  → turn/start 发送续跑指令
  → 监听 turn/completed
      → 完成：移出队列
      → 再次遇到额度上限：重新等待额度
      → 其他失败或被中断：停止并提示
```

### Codex 桌面版占用对话时

Codex 桌面版会持有已打开对话的写入锁，即使对话空闲也一样。此时外部 app-server 的 `thread/resume` 会报：

```text
thread <id> already has an active writer
```

这不是永久失败。当“Codex 占用时改用原生队列”开启时，工具会：

```text
thread/resume 失败（active writer）
  → 官方 CLI：codex queue --thread <id> --message "<续跑指令>"（不加 --resume）
  → 记录队列项 ID 和投递前的最新回合 ID
  → 轮询 thread/queue/list 和对话最新回合
      → 队列项还在但出现了新回合：删除重复的队列项并停止跟踪
      → 队列项消失且新回合已开始：交给 Codex 执行
      → 完成：移出队列；再次遇到额度上限：重新等待；失败/中断：停止并提示
      → 队列项消失后 120 秒内仍没有新回合：报错
      → 关闭原生队列回退：显示“Codex 占用中”，30 秒后重试
```

队列的读取和删除使用 `thread/queue/list`、`thread/queue/delete`，投递使用官方 CLI 的 `codex queue`。工具不会直接写 Codex 的队列数据库。

### Codex 更新兼容性

- `codex.exe` 每次启动时从 Codex 安装目录动态发现，不写死版本号或哈希目录。
- 通过当前安装包的 `codex app-server generate-json-schema` 探测协议能力，接口缺失会显示在诊断信息中。
- `thread/turns/list` 不可用时会回退到 `thread/read`。
- `thread/list` 偶尔会为同一个线程 ID 返回多条快照；工具按 ID 去重，只保留最新记录。
- 协议适配集中在 `src/main/codex/`；不读取或模拟 Codex 窗口 DOM。

协议仍属于 Codex 的实验性接口。未来版本若改变方法名或队列行为，工具会进入明确的错误状态，而不是静默重发。

## 数据与隐私

- **不运营服务器，不上传遥测**。续跑指令只会通过本机 Codex 发送到你当前账号的对话。
- 配置和队列保存在本机 `%APPDATA%\codex-TT\state.json`，日志保存在 `%APPDATA%\codex-TT\logs\`。
- 不直接读写 Codex 的 `state_*.sqlite`、`thread_history_*.sqlite`、`queue_*.sqlite` 等数据文件。
- 不修改 Codex 安装目录和可执行文件。
- 只处理当前账号的主对话；subagent 子线程和同名子 agent 会被过滤。
- 本项目不会在仓库或发行包中附带任何用户设置、对话内容、账号令牌或日志。

## 已知限制

- 仅支持 Windows 10/11 x64；当前没有 macOS/Linux 版本。
- Codex 的 app-server 与队列属于实验性接口，工具按当前安装的 CLI 动态探测能力。
- 由 Codex 客户端执行的回合，本工具无法停止；需要到 Codex 中操作。
- 不是所有审批请求都会自动处理。工具托管的回合收到人工审批/输入请求时可能停止；原生队列路径以 Codex 当前审批设置为准。
- 原生队列路径按“一次续跑消息、一个新回合”处理，没有完整的 `/goal` 多轮无人值守跟踪。
- Codex 可能中断由它执行的回合。工具看到 `interrupted` 后会停止自动重试。
- 退出 codex-TT 会中断由本工具托管的回合；**已交给 Codex 原生队列或正在由 Codex 执行的回合不会随工具退出而撤销或停止**。退出前如需结束，请先撤回队列项或到 Codex 中停止。
- 发行包未做代码签名，Windows SmartScreen 可能提示未知发布者。
- 暂未提供自动更新机制。

## 从源码构建

需要 Windows 10/11、Node.js 22+、pnpm，以及已登录的 Codex 桌面版。

```powershell
pnpm install
pnpm test
pnpm run pack
```

输出：

```text
dist\codex-TT-win32-x64\codex-TT.exe
```

这是免安装目录；整个 `codex-TT-win32-x64` 文件夹需要一起分发。开发时：

```powershell
pnpm start                 # 启动
pnpm show                  # 强制显示面板
pnpm dev                   # 允许 DevTools
pnpm dev:show              # 允许 DevTools 并强制显示
pnpm test                  # 28 个单元测试
```

如果从自带 Electron 环境变量的终端启动时出现 `app.setAppUserModelId` 相关错误，先执行：

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE
```

## 项目结构

```text
src/main/          Electron 主进程、调度器、Codex 适配器、窗口吸附
src/main/codex/    app-server JSON-RPC 客户端、二进制发现、协议能力探测
src/renderer/      面板 HTML/CSS/JS
src/preload/       安全的 preload API
src/helper/        窗口监视 PowerShell/C# 脚本
src/shared/        额度、线程状态和错误分类
test/              Node 内置测试
scripts/           图标、打包、开发期 CDP 调试脚本
```

## 版本记录

### v1.0.4

- 修复 Codex `thread/list` 偶尔为同一个对话返回多条快照，导致“额度中断”列表出现重复对话的问题。
- 对话列表按线程 ID 去重，只保留更新时间最新的一条；时间相同时优先活动状态。
- 发行压缩包现在包含界面截图，离线说明书也能直接查看。

### v1.0.3

- 项目统一更名为 **codex-TT**，包括程序、窗口、托盘、数据目录和发行文件名。
- 版本号定为 v1.0.3，并切换到新的配置目录 `%APPDATA%\codex-TT`；旧版本设置不会自动迁移。
- 当 Codex 桌面版占用对话时，通过官方 `codex queue` 原生队列完成续跑，并监控、撤回和防重复处理队列项。
- 新增“Codex 占用中 / Codex 队列中 / Codex 续跑中”状态和“Codex 占用时改用原生队列”开关。
- 提供中英文说明和免安装的 Windows x64 压缩包。

## License

[MIT](LICENSE) © 2026 NikiYaooo

Codex 是 OpenAI 的产品；本项目与 OpenAI 没有隶属关系。
