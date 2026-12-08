# `@hive/dsh-headless-resumable`

[English](README.md) | 中文

一个单次 `dsh` 运行接口，在一个**并非由它创建**的会话中执行轮次。

Hive 的不变式是：hive-comms 写入会话行时创建会话 id，并将它交给每次 spawn；会话的首个进程使用 `--session-id`，后续进程使用 `--resume`。没有收到 id 的 mind 会报错，而不会自行创建。这使 Telegram 轮次和浏览器终端轮次属于同一个会话。

`@deepseek-ai/dsh-headless` 创建 `session-${randomUUID()}`，且不提供恢复方式，因此依赖它的 mind 只能回答一次，无法回答下一轮。下游的轮换、跨界面继续、延迟轮次和历史延续都依赖会话跨进程持久存在。

所需的两个部分已经存在于 `@deepseek-ai/dsh-agent`：`create` 接受指定的会话 id，`resume` 加载持久化会话。缺少的是暴露它们的运行接口。本包仅承担这一职责。

## 恢复之外的功能

- **轮次以数据形式返回。** stdout 上的一行 JSON 包含运行会话、结束方式、最终助手文本、存在时的错误码和工具流量。进程退出状态无法携带这些信息，而工具流量是训练循环第一阶段唯一的测量依据。
- **每种拒绝都明确报告。** 缺少 id、同时提供两个 id、缺少任务、缺少模型或会话无法加载，都会报告对应原因。要求继续不存在的会话时，它会拒绝而不是新建；新建会让回答进入没有历史的会话，而原本指定的会话既未改变也无法找到。
- **不压缩历史。** Hive 根据每个轮次报告的大小，把超出模型容量的会话轮换到携带摘要的新会话，因此 harness 不会在会话运行时缩减它。仍然触及上限的轮次报告 `CONTEXT_WINDOW_EXCEEDED`。
- **无法保存的轮次仍会报告。** 最终保存被拒绝时（最常见的原因是另一个进程先写入了同一会话），报告会携带该轮次的文本、`outcome: error` 以及存储自身的代码（`SESSION_WRITER_CONFLICT`；存储未给出代码时为 `TURN_NOT_SAVED`）。这些内容已流式输出；该轮次的部分或全部内容可能未进入已存储的会话。自身以错误结束的轮次保留其代码，并在旁边说明保存失败。常驻进程随后退出，因为它持有的内容可能已不是已存储的内容，下一轮次会在已存储的会话上启动新进程。
- **Hive 要求轮换时，目标运行结束。** 每个目标 Round 都像普通轮次一样在 Stop hook 结束。Stop hook 输出 `{"rotate": true}` 时，运行在该 Round 后以 `outcome: rotation_needed` 和 `goal: {objective, roundsLeft}` 结束，Hive 将目标带入新会话。harness 不自行轮换。

## 工具进度归属

两个驱动都为所属会话及其委派输出完整的工具开始和完成行。共享的 `toolLine`/`toolDoneLine` 序列化器保留调用 id、工具名和调用的说明文字（模型的叙述，截断为 160 个字符），但排除命令、其他参数和结果。shell `limitMs` 使用已安装执行器的有效默认值与上限；未知时限和后台启动不声明截止时间保护。身份字段不是通用的秘密信息清洗机制。

常驻工具开始时会保存接纳其原生轮次的请求 id。匹配的完成行携带该已保存的外层 `id`，与内层调用 id 分开。委派的工具行在其请求仍在应答期间携带首次听到该委派时的请求。真正的空闲原生轮次工具，以及存活超过其请求的委派，携带 `unsolicited: true`。就绪行的 `reports` 包含 `tool_owner`。已结束轮次、未知调用、轮次不匹配的完成以及重复事件会被抑制，而不会归入下一请求。关联状态在原生轮次结束或请求结算时清除。配套 Hive 适配器必须保留请求 id，并拒绝过期或主动产生的工具事件；本包不修改该接收端。

单次运行的关联状态属于一次调用，包括该调用接纳的所有目标 Round。仅新接纳原生轮次中的调用及其匹配轮次和步骤的完成事件输出进度。恢复会话不会接纳旧结果内容重写、未知完成或重复通知。原生轮次结束时清除关联状态，使这些事件无法重置下一调用的静默时钟，同时保留后续步骤或 Round 中合法的调用 id 复用。

这项仅影响输出的策略不增加模型提示词、schema、历史 token 或 KV Cache 开销。工具结果仍保留在原始会话日志中。

## 所在位置

本包位于树中的 `hive/dsh-headless-resumable`，是 `pnpm-workspace.yaml` 声明的工作区成员。该 harness 独立于它所 fork 的 DeepSeek 开发者预览版本维护，因此不需要避开上游，也没有理由把运行接口隔离在树外。

本包的独立发布副本位于 `github.com/danielstewart77/dsh-headless-resumable`，采用 MIT 许可证，供直接使用预览版本的用户使用。此树中的版本是工作副本。

## 测试

```sh
../../node_modules/.bin/vitest run
```

测试使用真实的 `SessionStore` 和 `AgentRegistry`，搭配脚本化 agent（智能体）工厂。定向归属回归覆盖第二个请求期间到达的旧调用结果、重复或未知调用、空闲时的主动工具、委派归属和有效 shell 时限。无密钥的组装式快照测试真实 Loader 与进程输出。

## 命令行验证

测试在进程内运行模块。此验证则采用 mind 的实际运行方式：真实 `dsh` 启动器、配置目录和真实模型。

`profile/` 就是该配置目录：`package.json` 指定两个 bundle 层（`@deepseek-ai/dsh-base` 和本包），`cordis.patch.yml` 将模型 seam 指向此主机的推理代理。这里不提供默认值：模型、provider 路由、路由端点和模型上下文窗口均来自 spawn 环境（`DSH_MODEL`、`DSH_PROVIDER`、`DSH_PROXY_BASE_URL`、`DSH_MODEL_CONTEXT_WINDOW`），因为网关按会话解析模型，而在配置目录中固定偏好模型会让错误模型长时间不被察觉。将它复制到 `$DSH_HOME/profiles/hive/`，把本包符号链接到配置目录的 `node_modules/@hive/`，并使用该 mind 的代理凭据设置 `HIVE_PROXY_KEY`。`dsh` 从自己的安装目录解析内置 bundle，因此只有本包需要这个链接。

本包由宿主 TypeScript 项目编译：它是 `tsconfig.host.json` 的引用项目，`exports` 指向编译输出（`lib/types/*.js`），而不是 `src/*.ts`。普通 `node` 无法加载 `.ts` 入口，因此直接链接源树的配置会在首次导入时报 `ERR_UNKNOWN_FILE_EXTENSION`。它刻意**不在** tsdown 的工作区列表中：对于仅从构建树解析的插件，打包的 `lib/index.js` 没有收益。

必须先构建 monorepo 的两个编译面：

```sh
./node_modules/.bin/tsc -b tsconfig.host.json
./node_modules/.bin/tsdown --env.DSH_BUILD_FACE host
./node_modules/.bin/tsc -b tsconfig.client.json
./node_modules/.bin/tsdown --env.DSH_BUILD_FACE client
```

需要两个编译面，是因为 `dsh-base` 挂载的 `dsh-api-gateway` 的 `lib/index.js` 由客户端编译面输出。

对于 mind 容器，应使用仓库的 `Dockerfile` 构建树：它在 mind 镜像的基础环境中安装依赖并构建两个编译面，使原生模块（sharp、node-pty、koffi）匹配容器的 glibc，然后把树输出到由运行命令的用户拥有的宿主目录：

```sh
docker build --target tree --output type=local,dest="$HIVE_HOME/dsh" .
```

将该目录只读挂载到 `/opt/dsh`；启动器是 `/opt/dsh/apps/cli/lib/bin.js`。

通过代理使用 `qwen35-131k` 时，验证结果如下：

- `--task-file <path>` 可传递 argv 无法携带的轮次：组合系统提示词加用户消息会超过 `MAX_ARG_STRLEN`（128 KiB），该上限针对单个 argv 项，与命令行总空间无关。
- `--session-id <id> "..."` 在指定 id 中回答，并报告 `{"mode":"create","outcome":"completed"}`。
- 在**独立进程**中使用 `--resume <id> "..."`，会基于首个进程的历史回答；要求重复先前记住的词时，回答会使用该词。
- `--resume` 指向从未创建的 id 时，报告 `outcome: refused` 和 `NO_SUCH_SESSION`，且不创建任何会话。
- 完全没有 id 时，命令行在 agent 创建之前就拒绝运行。
- 读取文件的轮次报告 `traffic: {emitted: 1, answered: 1, succeeded: 1, callsByTool: {read: 1}}`。
