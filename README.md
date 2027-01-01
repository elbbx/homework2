# Homework 2：Mini SE 多 Agent 工作流

需求、设计、编码三个 Agent 协作完成软件开发流程。提供 25 个模型接入选项，支持按节点选用不同模型、顺序执行、并行规划、条件审查和有限次数的修订循环。

## 快速运行

Windows、macOS 和 Linux 均需 **Node.js 22.9.0 或更新版本**，无需安装第三方 npm 依赖。先用 `node --version` 检查；22.0–22.8 不支持启动命令的[可选 .env 参数](https://nodejs.org/download/release/v22.9.0/docs/api/cli.html#--env-file-if-existsconfig)。不创建 `code/.env` 也能运行离线演示。

```bash
git clone https://github.com/elbbx/homework2.git
cd homework2/code
npm start
```

Windows也可以双击根目录的`启动.cmd`，服务就绪后自动打开浏览器。保持终端窗口开启，访问 **http://127.0.0.1:3000**。不要直接通过磁盘路径打开index.html执行工作流。macOS和Linux启动后手动打开网址。

## 第一次演示

勾选「离线演示」，点击「双审查模板」和「运行工作流」。功能审查与质量审查会并行拒绝首轮产物，编码节点合并两份反馈后只返工一次。两个审查都通过后，打开「版本对比」查看变更，打开「执行时间轴」查看重叠区间。这个示例使用固定文本，不消耗额度。

[查看双审查画布与时间轴截图](code/test-results/double-review.png)

要体验代码下载，可选择「恢复增强流程」后运行离线待办示例。「下载代码块」优先取当前产物中的代码，审查页会自动查找编码产物。单个根目录文件直接下载；多个文件或单个带目录的文件会打成 ZIP，保留项目相对路径。同名文件可放在不同目录，例如 `north/price.py` 和 `south/price.py`。

可将项目相对路径写在代码围栏的语言名后，或写在围栏上一行；除了常见代码块，明确命名的 Markdown、INI、TOML、YAML/YML、CSV/TSV、XML 等文本配置也会一并导出（例如 `ini config/settings.ini`、`text requirements.txt`）。Markdown 文档内嵌三反引号示例时，请用四个或更多反引号围住整个文档（也支持波浪线围栏）。未标注的普通代码、文件名不合规或完整路径重复的普通代码块使用编号；未命名的叙述性文本不会导出。对明确命名但不支持的格式、未闭合围栏或无法导出的文档/配置，下载按钮会提示遗漏，点击可在执行日志查看文件和原因，请手动补齐。请先核对源码，再将 ZIP **完整解压**，不要只拖出单个脚本。例如产物中的入口是 `run_demo.py`、测试目录是 `tests/`，应在能看到这两者的解压目录执行 `python run_demo.py`，安装了 pytest 时可执行 `python -m pytest -q tests`。

## 生产流程预设与教学兼容

新打开且没有有效保存编排的网页默认使用「标准开发」，已有有效草稿、已保存编排、旧历史和直接调用旧 API 均保留。选择预设会载入一份可编辑的独立编排，不改变当前任务文字，也不会自动发起模型请求。任务示例只是需求输入。五种生产预设保持三类职责角色，并使用独立节点提示词：

| 生产预设 | 正常首轮 / 一次合法返工的逻辑节点次数 | 交付 |
| --- | ---: | --- |
| 标准开发（推荐） | 5 / 7 | 需求→架构与黑盒验收规划并行→完整工程→静态验收审查 |
| 快速生成 | 3 / 3 | 需求→设计→完整工程，无自动审查 |
| 高保障开发／双审查 | 6 / 9 | 需求→架构与黑盒验收规划→完整工程→功能和交付质量两项审查 |
| 仅方案与需求评审 | 3 / 5 | 需求→Markdown方案→方案审查；不声称已开发软件 |
| 已有代码定向修复 | 5 / 7 | 范围→根因与回归规划并行→相关完整工程修复→复核；需提供相关源码 |

上表为无网络错误、无续写的一次新运行的逻辑节点次数，默认最多两轮（快速无审查）。审核持续否决时明确失败。普通项目文件集中交付在最终编码节点；仅方案交付设计节点。不声称模型已执行生成代码。任务输入大小和真实可见材料仍受现有接口约束。旧内置增强、顺序、双审查离线教学演示入口均保留，尤其需观察固定首拒和直接下载可运行 todo.py 时使用原教学内置增强。真实生产模式的离线强制拒绝明确关闭。

历史节点显示原始设置与本次实际执行模型；编辑为新流程才使用当前默认。另一个标签页已有任务时页面显示忙碌、禁止新启动，活跃历史自动同步终态；关闭/刷新发起页会中断，需按检查点恢复。空闲页面不持续轮询。
## 模型配置

在「模型服务商」选择平台，填写对应 API Key，按账号权限修改模型 ID。看到「获取模型列表」时可点击查询，选择支持文本对话的模型。查询不会运行工作流。Claude 的原生模型目录支持分页；后续页失败时会提示错误，而不是把部分结果当作完整目录。

| 分类 | 可选平台 |
| --- | --- |
| 国内 | 通义千问、DeepSeek、Kimi、智谱 GLM、豆包、MiniMax、百度千帆、腾讯混元、讯飞星火 |
| 国际 | [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[Claude](https://platform.claude.com/docs/en/api/messages/create)、[Gemini](https://ai.google.dev/gemini-api/docs/openai)、Grok、Mistral、Cohere、Perplexity、Groq |
| 聚合与云服务 | 硅基流动、OpenRouter、Together AI、NVIDIA NIM、Azure OpenAI |
| 本地与自定义 | Ollama、LM Studio、其他 OpenAI 兼容接口 |

长期使用可把 [code/.env.example](code/.env.example) 中需要的配置填入 `code/.env` 并重启服务。已有配置请按需追加。以 OpenAI 为例，设置 `LLM_PROVIDER=openai`、`OPENAI_API_KEY`，用 `OPENAI_MODEL` 指定模型。默认使用 Chat Completions，设置 `OPENAI_API_MODE=responses` 可改用 [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create)。其他平台的标识、密钥变量、默认地址和模型也列在示例文件中。

- [Azure OpenAI](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/latest) 需配置 `AZURE_OPENAI_BASE_URL`，以 `/openai/v1` 结尾。模型栏填写部署名。豆包可填写方舟的接入点 ID。
- [Ollama](https://docs.ollama.com/api/openai-models) 和 [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) 默认连接本机 11434 和 1234 端口。请先启动本地服务并选择已安装的模型。未启用鉴权时可留空密钥。
- 其他兼容接口在服务端设置 `CUSTOM_BASE_URL`，例如 `https://example.com/v1`，不附加 `/chat/completions`。远程服务使用 HTTPS，本地服务可用回环 HTTP。填写密钥前请核对页面显示的目标主机。

自定义节点可以覆盖全局服务商和模型。任务栏按需显示其他平台的密钥输入框，同一平台共用一份密钥，各平台独立读取。切换全局服务商会清空临时密钥。密钥不写入历史、编排配置或报告。跨平台运行会把任务及所选上游产物发送给对应平台，请按数据权限选择。

## 流程和扩展

```mermaid
flowchart TD
    U[用户需求] --> R[需求 Agent]
    R --> D[设计 Agent：架构设计]
    R --> T[设计 Agent：测试规划]
    D --> C[编码 Agent]
    T --> C
    C --> V[设计 Agent：审查]
    V --> B{是否通过审查}
    B -->|通过| O[完成并导出]
    B -->|需修订且未达上限| C
    B -->|达到次数上限| F[保留状态并报告失败]
```

系统保留三个Agent角色。测试规划和代码审查复用设计Agent的不同职责节点。并行规划开启时，架构与测试规划同时启动，执行器用 Promise.allSettled 等待两个分支结束，两个分支都成功后才开始编码。审查结果是严格校验的JSON，决定完成还是重新编码。修订循环最多运行1至3轮，达到上限时明确失败，不会把未通过结果标成成功。

可在可视化编排区切换并行规划、审查、最大轮数，编辑三个角色的附加提示词，并保存、导入或导出编排配置。界面会据配置重绘节点和流程，执行器使用同一份配置。关闭并行和审查即可运行基础的三节点顺序流程。

## 使用步骤

1. 启动本地服务，选择需求模板或填写自己的需求。
2. 首次可勾选离线演示，它使用明确标记的固定待办示例，不调用模型。
3. 在编排区启用并行、审查和2轮修订，并打开离线“强制首次修订”，可观察并行、拒绝分支、回路及通过分支。该开关仅对离线模式有效。
4. 真实运行时关闭离线演示及强制修订，选择服务商并配置对应Key。默认高级流程比基础流程调用模型更多，修订也会增加用量。
5. 点击画布节点或产物标签查看各节点输出，在共享状态中检查消息、执行事件和修订记录。
6. 运行中可停止。临时失败、停止或服务重启后的中断记录可从历史中恢复，已完成节点会跳过。恢复时需求、服务商、模型、模式和编排配置必须一致。
7. 在已完成记录中点击某个节点，再点「从当前节点重跑」。系统新建一条运行记录，只重跑该节点和它的后继，保留原记录与其他分支。缓存的兄弟审查不会消耗这次子运行的审查额度。真实模式会增加模型调用。
8. 导出 JSON 或 Markdown 报告，下载代码并独立运行验收。工作流不会自动执行模型生成的业务代码。

## 状态与恢复

首次调用模型前会先写一份可恢复的运行快照，此后每个节点完成时继续保存到 `code/data/runs/<运行ID>.json`，`code/data/history-index.json` 保存最近 30 条摘要。第一次启动新版服务时，若只有旧版 `history.json`，服务会导入旧记录并保留原文件。网页先读取摘要，选中后才请求完整记录。

中断恢复会沿用同一运行 ID，并跳过成功的节点。后端使用原节点记录的模型，不用今天的新默认值替换旧值。只需提供待运行节点对应平台的密钥；如果审查否决重新打开了旧节点，再为这些节点补充密钥。较老的跨平台历史如果无法确定待执行节点的模型，请复制为新流程并明确填写模型。审查达到上限后需修改编排或需求并新建运行。第二轮尚未完成的代码或审查不会用第一轮产物填补，旧版内容可在共享状态的 `iterations` 中查看。

工作流记录节点状态、耗时、消息交接、事件时间、轮数及Token用量。请求限流、暂时故障或超时会重试，鉴权失败直接报告。审查格式错误会失败并保存状态。每次模型请求超时120秒。

## 验收与作业要求

完整对应表见[REQUIREMENTS.md](REQUIREMENTS.md)，架构说明见[DESIGN.md](DESIGN.md)。实现覆盖全部必做项及列出的推荐扩展。可选项目方向选择Mini SE流程，其余方向是替代选题。

```bash
cd code
npm test
```

Node 测试覆盖基础流程、并行重叠、条件分支、循环上限、失败恢复、逐节点落盘、重启恢复、模型请求与响应格式、密钥隔离、长输出处理、画布运行配置隔离及 HTTP 边界。新接入平台用模拟响应验证，实际可用模型和权限以各平台账号为准。`code/test-results/` 包含历史真实调用结果和 Python 示例测试。

`npm run test:live`手动验证基础真实流程，`npm run test:live -- --advanced`验证高级流程，均会消耗API额度。高级结果单独保存到`advanced-live-result.json`，千问已真实完成并行规划及审查，使用5392 Tokens。DeepSeek没有提供真实Key，目前通过模拟接口验证协议。生成代码是否正确仍需独立验收。

## 文件结构

| 文件 | 用途 |
| --- | --- |
| index.html、code/app.js | 可视化编排、画布、产物、日志、历史与导出 |
| code/workflow.mjs | Agent职责、并行、条件分支、循环和模型调用 |
| code/workflow-config.mjs、code/custom-config.mjs | 内置与自定义编排、双审查模板、配置校验 |
| code/custom-workflow.mjs、code/run-state.mjs | 依赖执行、审查合并、事件和检查点 |
| code/history.mjs、code/rerun.mjs | 历史迁移、分记录存储与局部重跑 |
| code/node-editor.mjs、code/graph-canvas.mjs、code/workbench.css | 节点属性、画布交互和页面样式 |
| code/artifacts.mjs | 版本对比、时间轴、报告和 ZIP 导出 |
| code/server-app.mjs、code/server.mjs | 本机HTTP服务、检查点和启动入口 |
| code/provider-catalog.mjs | 平台预设和模型候选项 |
| code/providers.mjs | 服务端配置、地址校验和密钥隔离 |
| code/model-api.mjs | 请求格式、鉴权、模型列表和响应解析 |
| code/*.test.mjs | 工作流、适配器与HTTP集成测试 |
| code/test-results/ | 真实调用记录、生成示例及验收材料 |

## 常见问题

- 地址栏是D:/…/index.html：改用http://127.0.0.1:3000。
- 更新后未出现新功能：关闭旧启动窗口，重新双击启动.cmd并刷新网页。
- 编码完成但测试规划或审查仍显示等待：检查是否使用旧后端或旧运行记录。新版会提示后端版本，并按该次运行的实际配置绘图；编辑属性会进入独立草稿，原记录保留。旧版顺序记录仅有三个节点，不会自动补做高级节点。
- 端口占用：关闭旧服务，或在code目录设置`$env:PORT='3001'`后执行`npm start`。
- PowerShell阻止脚本：使用启动.cmd或在code目录执行`npm start`。
- HTTP 401：检查当前服务商的Key、地域及权限。HTTP 429：检查限流和额度。
- 输出达到长度上限时，普通产物最多自动续写两次，审查 JSON 截断会明确失败。续写会增加调用和 Token 用量。Claude 默认设置 8192 个输出 Token，其他平台默认不指定上限。可在 `.env` 设置正整数 `MAX_OUTPUT_TOKENS`，或按平台覆盖，如 `OPENAI_MAX_OUTPUT_TOKENS`，修改后重启服务。
- 审查未通过且到达上限：查看审查意见，修改需求或提示词后新建运行。

网页需要Node.js后端，仅部署到GitHub Pages不能运行模型请求。提交或分享时不要包含.env、本地密钥笔记或运行历史。

## 自定义工作流

已支持自由添加、删除和编辑节点、Agent角色、提示词与上游依赖。无依赖的就绪节点并行执行，审查节点可指定返工目标和1至5轮上限。保留内置模板、历史恢复和JSON配置导入导出。

详见[自定义工作流说明](自定义工作流说明.md)。

支持缩放、平移、拖动标题、端口连线、自动布局及撤销重做。有效编排自动保存在当前浏览器中，重要流程可额外导出 JSON。
