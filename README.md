# dsh-continuous-mode

**中文优先** · [English summary](#english-summary)

DeepSeek Harness 的持续打磨插件。打开模型菜单中的 `∞`，让 AI 自拟原生 Goal，分阶段执行，检查真实产物，再让独立只读 Agent 复核。审查发现实质问题时自动整改和复验。默认手动开启，可选「允许 AI 自主选择」。

**1.13.0** 支持插话后接续、定时等待、写后验证提醒和重复工作检测。行为参考 [Codex 长任务指南](https://learn.chatgpt.com/docs/long-running-work)。插件沿用 DSH 的模型、上下文、工具与权限，长任务可能横跨多个原生回合，无法开启 GPT‑6.3 Astra 的模型级持续推理。

点开 `∞` 后，可以直接交代结果、约束和验收办法。

> 把导出功能修到能处理空表、中文和十万行数据。用同一批样本对比修复前后结果，检查最后一行和内存消耗。期间我问进度时先简短回答，再接着做。

> 每两分钟检查一次本地构建日志。成功后核对产物并结束，失败就定位原因，最多等 30 分钟。等待期间不用反复汇报。

![持续模式开关的四种状态](preview.png)

## 安装

要求 DeepSeek Harness `0.3.0-rc.2` 或更新版本。插件没有第三方运行时依赖，也没有安装脚本。

在本仓库执行 `npm pack` 可构建本地版。用兼容目标桌面配置的 DSH CLI 执行 `dsh plugin --profile desktop add ./dsh-continuous-mode-1.13.0.tgz` 后重启。已在桌面版 `0.3.0-rc.4` 的原生 Goal、工具和会话服务上做过离线联调，使用模拟模型输出。

以下命令安装 GitHub 上的版本。

```sh
dsh plugin add github:KaFuuChino2006/dsh-continuous-mode
```

也可以从 [GitHub Releases](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases) 下载带版本号的 `dsh-continuous-mode-<版本>.tgz`，例如 [v1.12.0](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases/download/v1.12.0/dsh-continuous-mode-1.12.0.tgz)。安装后刷新或重新打开 DSH 桌面端，在输入框的模型菜单中使用；插件设置位于 **设置 → 插件 → dsh-continuous-mode**。

## 更新

插件不会自行覆盖本机文件。已经安装的用户更新到最新 `main`：

```sh
dsh plugin --profile desktop update dsh-continuous-mode
```

Web / CLI 用户把 `desktop` 换成实际使用的 profile 名称，例如 `web`。更新完成后完全退出并重新打开 DSH（Web / CLI 重启对应的 `dsh web` 进程）。持续打磨只需要主插件。配套可靠性补丁 `dsh-task-reliability-<版本>.tgz` 单独打包和更新。

如果 GitHub 源的旧版本没有随 `update` 前进，可以先卸载再重新安装：

```sh
dsh plugin --profile desktop remove dsh-continuous-mode
dsh plugin --profile desktop add github:KaFuuChino2006/dsh-continuous-mode
```

也可以在 [Releases](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases) 下载指定版本的 `dsh-continuous-mode-<版本>.tgz` 后，用 `dsh plugin --profile desktop add <本地 tgz 路径或下载地址>` 安装。

## 界面与操作

- **普通状态（未持续）**：菜单显示普通的推理强度滑杆，包含最低档 `Off`（中文界面为「关闭思考」）以及右侧独立的圆形 `∞` 按钮。滑杆有离散强度刻度，可以实时左右拖动，松手吸附并应用档位；方向键、Home、End 也可操作。未点 `∞` 之前，不会出现星云玻璃管。
- **点击 `∞` 开启持续**：按钮融进轨道，轨道展开成深紫水晶管，白色 `∞` 拇指滑到最右端。玻璃管使用与宣传片同源的实时 Canvas 场景：两群星尘反向漂移并闪烁，间有柔光云团、十字星芒和一束缓慢扫过的高光。
- **从玻璃管退出**：按住右端 `∞` 拇指向左拖。拖动时旋钮即时跟手；越过持续阈值后，星云与玻璃立即隐去，实时预览普通蓝色强度滑杆，松手才应用预览的普通档位并恢复独立 `∞` 按钮。拖回最右端则恢复水晶管并保持持续；键盘在持续态按左方向键也能退出到最高普通档。
- **实时与回滚**：指针移动只改变预览，松手才提交。指针取消或捕获意外丢失时只回滚，不提交。开启或关闭期间重复点击、旧握手响应、跨会话轮询都会被忽略。
- **原生模型菜单整合**：插件会折叠原生重复的「推理等级」行，关闭菜单后恢复原界面；输入框仍显示当前模型与状态标识。

## 持续模式的工作方式

### 1. 默认仅手动开启，AI 自主启用需要你授权

默认情况下，只有你能在模型菜单点击 `∞` 或在输入框拖动开启。到 **设置 → 插件 → dsh-continuous-mode** 打开 **「允许 AI 自主选择」**（配置项 `autoEnable`，默认关闭，修改即时生效）后，AI 才会在复杂任务中出现 `continuous_mode_enable` 工具，并能用自己撰写的成果目标一次性开启持续模式、创建原生 Goal。

- 简单问答、翻译、润色、小改、一次性查询不会自动开启。
- 你手动 OFF 后，当前会话会记下停用偏好，AI 不能在该会话再次自动开启；手动重新打开会清除这项偏好。
- 阻塞、用户中止、外部暂停、替换或删除 Goal 都按停止处理；一轮工作自然完成不算拒绝，下次遇到新的复杂任务仍可按需开启。

### 2. 目标由 AI 自己设定和维护

- 手动打开后先进入「等待 AI 理解任务并设定目标」，不会把你之后的每一句话直接转换成 Goal。
- AI 判断是实质任务时自行撰写目标并调用 `create_goal`；闲聊、澄清、轻度追问只正常回答，开关保持待机。
- 只有 AI 主动调用 `update_goal` 编辑目标才算真正调整；原生自动轮次不会重建或覆盖目标。
- 提醒：模型若在持续开启前已经调用过原生 `create_goal`，原生层可能提示该 Goal 已存在；插件会接管现有 Goal，不会替代你修改目标。

### 3. 工作、验证和等待

插件只提升当前会话的推理强度，并按原有设置管理原生 Agent Teams。AI 先明确验收条件，检查实际输出，选择值得修正的地方，再复验同一场景。遇到中途提问，先回答，再继续未完成的工作。用户明确取消、暂停或替换任务时，以新指令为准。

- **写后验证**　当执行者通过 `write`、`edit`、`apply_patch` 等直接写入后申请完成，插件会检查 DSH 的工具调用与结果。如果写入之后没有一次成功返回的读取或检查，首次完成请求会被拦下，提醒在本轮验证。每次写入最多提醒一次，用户禁止检查或工具不可用时应如实说明。命令执行工具返回成功并不能证明测试断言或用户体验达标。
- **定时等待**　需要监测外部变化且没有其他可做的工作时，根 Agent 可调用 `continuous_mode_rest`，传入 `seconds`（5–86400 秒）和 `condition`（检查对象、动作和停止条件）。原生 Goal 保持活动，暂停自动调度并结束本轮。计时本身不调用模型，唤醒后检查会消耗额度。等待不能超出剩余预算。
- **提前唤醒**　真人消息可提前唤醒等待中的同一目标。也可以在菜单点「暂停」再点「继续」。手动暂停后发消息不会自动恢复。DSH 进程退出期间无法调度，重新加载原会话后才会检查计时器和目标版本。

### 4. 全新上下文的独立复核

1. 原生 Goal 完成后，插件等主 Agent 空闲且无排队消息，再开启全新的 reviewer。审查材料包括任务起点的请求、此后的真人补充、验收目标、上一轮整改要点、近期工具名称、已识别的成功编辑路径和执行报告。长文本会截取首尾，自动轮次提示不混入用户要求。
2. reviewer 继承当前工作目录、模型与预设。插件通过 `tools.restrict` 过滤工具，并用 `tools.guard` 限定仅可执行 `read`、`read_image`、`grep`、`glob`。只暴露 `run_code` 的预设无法提供这样的独立文件检查，插件会拒绝开启，请使用 DSH 标准预设。缺少保护能力、超时或裁决无效时不会按通过处理。
3. `pass` 要求本轮正常结束、问题列表为空且证据非空。发现执行者调用了已识别的工作区工具时，审查员还必须在给出结论前成功调用过读取文件、图片或搜索内容的工具。只列目录或自称已检查均无法放行。纯文字成果可直接核对回答。工具记录证明检查发生过，证据是否充分仍取决于模型判断。
4. `revise` 必须给出问题和证据。插件把两者交给新的整改 Goal，保留原目标，完成后重新派独立 reviewer。审查期间补充要求会使旧通过结论失效。目标被替换、删除或在复核中变更版本时，旧审查不能给新目标放行。
5. `blocked`、复核持续不可用、预算耗尽和重复停滞各有独立停止原因。若重启时已记录整改意图却没有成功创建原生整改目标，插件会停止，避免把旧成果误判为通过。

### 5. 停止、恢复与隐私

- **预算**　默认 `maxWallMinutes=1440`，从接管目标起计时，含等待和暂停。默认 `maxTotalRounds=1024`，累计原生自动工作轮次，尊重原生 Goal 更小的上限。最后一轮完成仍可复核，耗尽后不再开整改轮。默认最多启动 `maxIterations=48` 次整改，每次复核超时 `reviewTimeoutMinutes=20` 分钟，失败最多尝试 `maxReviewFailures=3` 次。
- **停滞**　连续两次复核返回相同问题和证据时会提示换方法，第三次仍相同则停止。自动工作轮连续三次只重复相同回复且无实质工具操作，也会暂停目标。收到用户补充会重置重复计数。
- **控制**　菜单显示当前阶段、整改次数或预计唤醒时间，悬停可看累计轮次。暂停会取消在途 reviewer，继续时重新复核。暂停状态跨重启保留。关闭后恢复插件提升的推理档位与代开的团队协作，菜单显示上次停止原因。详情可通过 `/continuous-mode/api-v2/status?sessionId=…` 查询。
- **状态**　`$DSH_HOME/continuous-mode/state.json` 保存会话和 Goal 标识、事件位置、阶段、预算、暂停与等待时间、摘要哈希、恢复信息和停止原因，不写入完整对话、审查草稿或证据原文。DSH 宿主会按其自身策略保存原生会话、工具参数、整改目标和 reviewer 会话。

## 视觉与交互细节

- 普通滑杆使用蓝灰填充和离散小圆点表示推理强度；持续态的星云水晶管与普通滑杆是两套清晰状态，不会在没有点击 `∞` 时显示玻璃管。
- Canvas 星云场景按设备像素比高清重绘，至少以 2× 内部分辨率渲染：六段紫色玻璃体渐变、宽幅内打光、9 团双向漂移柔光云、58 颗反向流动并闪烁的星尘（含远近层次与 5 颗十字星芒）、缓慢横扫的液态高光和连续的顶部镜面细线/底部体积暗部。
- 整幅场景是无缝的单一胶囊，不依赖 CSS 模糊、混合模式或亮度滤镜，不会出现内部暗色竖缝；低动态偏好（`prefers-reduced-motion`）时停在稳定的一帧。
- 切换有按钮消融、轨道展开和拇指轻微弹性吸附；真正拖动时取消弹性过渡，旋钮即时跟手。浅色、深色模式以及 `prefers-reduced-motion` 都有对应样式。

## 文件

- `index.js` — 服务端的原生 Goal、等待调度、预算、暂停恢复、审查和整改。
- `evidence.js` — 任务上下文提取、工具结果核对、只读策略、裁决解析和整改目标生成。
- `client.js` — 浏览器端：原生模型菜单内的一体化强度滑杆、`∞` 开启按钮、Canvas 星云水晶管、实时拖动预览与菜单重复行折叠。
- `cordis.patch.yml` — DSH bundle 补丁。
- `preview.png` — 普通档、刚开启、持续工作、独立打磨四种状态预览。
- `test/` — 调度、审查、客户端交互、可靠性插件与状态恢复的回归测试。
- `contrib/dsh-task-reliability/` — 配套任务可靠性插件 `dsh-task-reliability@0.4.16` 的 MIT 源码与本地补丁：自动任务严格跟随一个存活的原生 Goal；在插话、完成度校验、重启恢复、停滞唤醒前都会复核 Goal，已完成则结案，已暂停、解除武装、被替换或失联则停止任务且不唤醒，热重载也会收束已唤醒过的陈旧活动任务。完成度校验区分 `pass` / `blocking` / `advisory`，只有阻塞项通过 `agent.steer(...)` 直接插话，可选打磨建议默认静默结案（可在设置关闭「静默可选建议」恢复严格提示）；自动跟踪按 `goalId` 幂等，并修复插件热重载时 `/task-reliability/api` 重复注册。可用 `npm pack ./contrib/dsh-task-reliability` 打包后在 DSH 中安装。

## 开发检查

使用 Node.js 22 或更新版本。开发依赖 `dsh-shared` 供配套可靠性插件的测试使用。

```sh
npm install --ignore-scripts --no-package-lock
npm test
npm pack
```

## English summary

**English** · Persistent quality mode for DeepSeek Harness. Use ∞ to start a native goal, steer it as work progresses, or let it rest between scheduled checks. The plugin can remind the agent to verify recent edits, monitor repetition and budgets, and require fresh, read-only review of workspace artifacts before accepting a result. Each revision carries findings and evidence into a new goal. Manual pause survives reload. Model capacity, tool access and session storage depend on DSH.

```sh
dsh plugin add github:KaFuuChino2006/dsh-continuous-mode
```

Prebuilt tarball: [latest release](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases/latest/download/dsh-continuous-mode.tgz). License: MIT.
