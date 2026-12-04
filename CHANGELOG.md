# Changelog

本项目的版本变更记录。各版本发布说明同样用于 GitHub Release 页。

## [1.3.1] — 2026-12-04

### 修复：`value is not lossless JSON`（工具返回值被 DSH 整体拒收）

DSH 会对工具返回值做「无损 JSON」校验：任何 `undefined`、`NaN`/`Infinity` 都会导致**整个结果被拒收**，每张图的真实报错被吞掉，界面上只剩这一句——所以换任何模型都照样报。两个根因：

- **根因 A**（零件图偶发失败）：`facts.missingOverallDimensions` 的 `view` 字段来自模型包围盒时是 `undefined`；
- **根因 B**（批量 `limit>1` 时易发）：批次全部失败（或失败条目在成功条目之前）时，汇总 payload 的 `overall / summary / counts / items / facts / artifacts / reportPath` 全是 `undefined`。

修复内容：

- `summarize()`：`view: c.view ?? null`，源头不再产生 `undefined`；
- 新增 `buildBatchPayload()`：批量汇总字段显式默认（`?? null / ?? [] / ?? ''`）；
- 新增 `sanitizeJson()` 并应用于 `slddrw_standard_check` 与 `slddrw_find_drawings` 的**全部返回分支**（单张、批量、模型询问短路）：对象 `undefined` 键删除、数组 `undefined` 与非有限数转 `null`；
- 修复后失败原因正常显示（如「同名文档已在 SolidWorks 中打开」「LLM 调用失败」），不再被校验错误掩盖。

### 测试

- 新增 `tools/test-json.mjs`（不启动 SolidWorks、不调模型）：含 `undefined` 的对象、数组/非有限数、全部失败批次（根因 B）、混合批次、缺总尺寸零件图 facts（根因 A）——均通过 JSON 回环无损断言。

### 文档

- 两份 README 排错表补充该报错的含义与升级提示。

## [1.3.0] — 2026-12-04

检查图纸阶段的判定模型可以与生成任务的主模型分开选择了——默认先询问用户（API 或本地模型均可），以节省判定阶段的 token。同时修复了 SolidWorks 会话中同名文档导致无法打开图纸的问题。

### 新功能：检查阶段独立选择判定模型

`slddrw_standard_check` 新增 `modelMode` 参数：

| 值 | 行为 |
|---|---|
| `ask`（默认） | 先询问用户再检查：工具在**启动 SolidWorks 之前**短路返回 `needModelChoice` 选项列表（API 预设 / 本地预设 / 沿用 DSH 当前模型 / 自定义），由助手转述给用户，选择后带参重新调用，询问零等待 |
| `api` | 使用插件配置的 `apiProvider` + `apiModel` 预设 |
| `local` | 使用插件配置的 `localProvider` + `localModel` 预设（如 `lmstudio` + 本地小模型） |
| `dsh` | 沿用 DSH 当前选择的模型（1.2.1 的默认行为） |
| `custom` | 使用本次调用传入的 `provider` / `model` |

- **会话记忆**：用户选过一次后，同一 DSH 会话内的批量续跑不再重复询问（`askModelOnce: false` 可关闭）。
- **解析优先级**：调用参数 `provider`/`model` → 调用参数 `modelMode` → 旧配置写死的 `provider`/`model` → 配置 `modelMode` 预设 → 会话记忆 → 询问。
- **向后兼容**：旧配置键 `provider` + `model`（写死检查模型）语义不变、优先级高于询问，已部署安装升级后行为不变。

新增插件配置键（`cordis.patch.yml`）：`modelMode`（默认 `ask`）、`apiProvider`/`apiModel`、`localProvider`/`localModel`、`askModelOnce`（默认 `true`）。

### 修复：SolidWorks 同名文档打不开图纸

此前若 SolidWorks 会话中已打开同名（往往来自另一个文件夹）的图纸/装配体，`OpenDoc6` 返回 `errs=65536`（`swFileWithSameTitleAlreadyOpen`），工具只报裸错误码。现在（`scripts/SldExtract.cs`）：

- 路径完全一致时，自动**附加**到已打开的图纸，不再重复打开（也不会误关用户的文档）；
- 路径不一致时，明确列出**是哪几个同名文档在阻塞**（含完整路径），提示关闭后重试。

### 测试

- 新增 `tools/test-model-selection.mjs`：10 个用例（mock DSH 宿主），覆盖默认询问、预设解析、旧配置兼容、会话记忆、参数优先级、询问短路不启动 SolidWorks / 不调用 LLM。
- 新增 `tools/test-real-drawing.mjs`：真实图纸的端到端路由测试桩——真实路径解析 + 真实 SolidWorks 提取 + 真实模型路由，仅判定环节用本地桩替换。

### 文档

- `README.zh-CN.md` / `README.md`：使用、参数表、配置键表、工作流程图、排错表（含同名文档冲突）全部同步。
- `docs/DETAIL.md`、`locale/zh.json` / `en.json`：插件页与描述文案更新。

### 升级提示

升级到 1.3.0 后首次检查会先询问一次判定模型；不想被询问，在插件配置里固定 `modelMode`（`api`/`local`/`dsh`）或沿用旧的 `provider`+`model` 写死方式即可。

## [1.2.1] — 2026-12-04

目录发现与批量检查、路径参数鲁棒性。

### 新增

- **新工具 `slddrw_find_drawings`**：递归列出工作区或指定 `root` 下的 `.SLDDRW`，只做文件发现，不启动 SolidWorks、不调用模型，秒级返回；支持 `nameFilter`、`limit/offset` 分页。
- **`slddrw_standard_check` 支持多种输入**：
  - 单个 `.SLDDRW` 文件；
  - 一个目录（自动递归查找）；
  - 通配符（如 `D:\图纸\**\*.SLDDRW`）；
  - **省略 `drawing`**：自动搜索当前工作区。
- **批量检查**：新增 `root`、`limit`（默认 1，最大 10）、`offset`、`nameFilter`。返回 `batch: { root, found, offset, checked, remaining, nextOffset }`，用 `nextOffset` 作为下一次的 `offset` 即可续跑上百张图纸。
- 批量结果逐张返回 `results[]`，单张失败不中断；渲染会显示每张图的通过/不符合/待确认数量与剩余张数。

### 变更

- 相对路径现在基于**会话工作区**解析（`ctx.workingDirectory.ensure(agent)`），不再落到 DSH profile 目录。这是此前「传空参数却报当前目录不是 SLDDRW」的根因之一。
- `drawing` 从必填改为可选；`parameters` 改为标准 JSON Schema（`type: object` + `properties`），并保留 `provider` / `model` 覆盖参数。
- 工具描述更新：说明支持文件/目录/通配符/省略路径，以及 `limit/offset` 分批。

### 修复

- 模型可能用错参数名或格式，现在统一兼容：
  - 别名：`drawing` / `path` / `file` / `drawingPath` / `slddrw`；
  - 单元素数组自动拆包；多元素数组给出明确报错；
  - 自动去掉路径两端的直引号/中文引号（`"D:\...\x.SLDDRW"`）。
- 错误信息改为可执行提示，覆盖四类情况：缺少参数（给出示例 JSON）；文件不存在（提示检查盘符/中文目录，建议先用 `slddrw_find_drawings`）；传了目录（明确指出并提示正确传参）；非 `.SLDDRW` 文件（明确指出扩展名不符）。

### 文档与其他

- `README.md` / `README.zh-CN.md`：补充发现工具、目录/通配符/省略路径、批量参数与 `nextOffset` 续跑示例；安装示例路径改为通用占位。
- `docs/DETAIL.md`：补充两个工具的参数表与批量行为说明。
- `docs/review-demo.png`：由真实运行的 `result.json` 生成并嵌入 README（生成脚本 `tools/make-demo.mjs`）。
- `.gitignore`：忽略 `.idea/`、`.vscode/`、`*.suo`、`*.user` 以及生成的演示 HTML。

### 升级说明

- 插件以 `link:` 方式安装时，仅改文件不会更新已加载的模块；升级请执行：

  ```text
  plugin_manager remove_bundle target=dsh-slddrw-review
  plugin_manager install_bundle target=<仓库目录>
  ```

  或直接在「插件 → 添加插件 → 安装本地目录」重新选择目录。

- 升级后刷新 DSH 页面，工具 schema 才会更新（`drawing` 变为可选、新增 `root/limit/offset/nameFilter`）。

### 兼容性

- `slddrw_standard_check` 单张调用的返回字段保持兼容（`drawing`、`overall`、`counts`、`items`、`reportPath` 等）。
- 新增 `results[]` 与 `batch{}` 字段；`drawing` 不再必填属于 schema 变更，旧的「必须传 drawing」调用仍可用。
- 报告目录结构不变：`<图纸目录>\.slddrw-check\<图名>-<时间>\{report.md,digest.json,result.json}`。

## [1.1.1] — 2026-11-28

首次发布（Initial release）。SolidWorks 工程图规范检查插件的完整核心流程：

- **SolidWorks 静默提取**：通过 `powershell.exe` + SOLIDWORKS 互操作程序集（`scripts/SldExtract.cs`）只读打开 `.SLDDRW`，提取图幅、比例、视图、尺寸、公差、注释、形位公差、基准、表格、图层、自定义属性与零件包围盒，输出 `digest.json`；不保存、不导出图片、不做 OCR。
- **确定性预标记**：`overriddenDimensions`（尺寸打印值被手工改写）、悬空标注、未定义基准、有孔无直径标注、缺总尺寸等由 API 数据直接判定，小模型无法推翻。
- **LLM 逐项判定**：`slddrw_standard_check` 工具按 GB/T 制图清单（`standards/gbt-drawing.json`，22 项）判定，模型用 DSH 当前选择或插件配置的 `provider`/`model`；判定结果经事实守卫（fact guards）复核。
- **报告输出**：逐项结论（符合/不符合/待确认）、依据、建议，生成 Markdown 报告与 `result.json`，存于 `<图纸目录>\.slddrw-check\<图名>-<时间>\`。
- 纯 Node ESM，无第三方依赖，仅通过 `ctx.llm` 访问模型。
