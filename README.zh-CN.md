# SolidWorks 工程图规范检查（DeepSeek Harness 插件）

>**[简体中文](README.zh-CN.md) | **English**

**用 SOLIDWORKS 的真实数据审查工程图，而不是截图。** 本插件为 [DeepSeek Harness](https://github.com/deepseek-ai) 增加 `slddrw_standard_check` 工具：静默打开 `.SLDDRW`，提取图幅、视图、尺寸、公差、注释、形位公差、基准、表格、图层、自定义属性与零件包围盒，计算确定性预标记，然后交给**检查阶段选定的判定模型**逐条判定检查清单（默认先询问用户选 API 还是本地，可与生成任务的主模型不同，节省 token），最后在工作区生成 Markdown 报告与 JSON 数据。

不导出 PDF、不截图、不做 OCR；所有数字都来自模型数据，因此“打印值与模型值不一致”的尺寸能被当作事实标记，而不是靠看图猜测。

![示例报告](docs/review-demo.png)

*真实运行结果：`5D.070.001_Stiffener.SLDDRW`，10 项通过、1 项不符合（3 个孔没有直径/孔标注）、12 项待确认。图片由该次运行的 `result.json` 经 `tools/make-demo.mjs` 渲染。*

---

## 检查内容

清单在 [`standards/gbt-drawing.json`](standards/gbt-drawing.json)，可自由替换：

| 类别 | 检查点 |
| --- | --- |
| **标题栏与图纸** | 图号、名称、材料、表面处理、版本、日期、比例、张次、单位；公差块；修订表一致性；幅面 A0–A4 与模板 |
| **尺寸** | 缺总尺寸（与模型包围盒比对）、重复/过约束、精度是否统一、箭头是否一致、孔标注完整性、**尺寸值被覆盖（Critical）**、**悬空尺寸** |
| **视图** | 覆盖面、各视图比例、第一角投影、剖视/局部放大标签、拥挤（有限）、中心标记 |
| **注释与形位公差** | 技术要求、表面粗糙度、公差框引用但未定义的基准、公差框格 |
| **装配体** | 明细栏与球标对应（尽力而为） |
| **一致性** | 文件名图号与标题栏/引用模型是否一致 |

预标记是 API 确认的事实，小模型无法“说服”自己：`overriddenDimensions > 0` 一定判不符合；缺总尺寸一定报出。

---

## 工作流程

```
.SLDDRW
  │  C# 提取器（SOLIDWORKS COM API，scripts/SldExtract.cs）
  ├─► digest.json（图幅/视图/尺寸/公差/注释/形位公差/基准/表格/图层/自定义属性/包围盒）
  │  JS：汇总 + 确定性预标记
  ├─► 提示词（清单 + 事实 + 数据）
  │  DSH 的 llm 服务：判定模型在检查前选定（询问用户 / 配置预设 / 传参指定，API 或本地均可，可与主模型不同）
  └─► report.md + result.json（<图纸目录>\.slddrw-check\<图名>-<时间>\）
```

提取器通过 `powershell.exe` 调用 SOLIDWORKS 互操作程序集，只读打开、不保存；插件本身是纯 Node ESM，不依赖任何第三方包，只通过 `ctx.llm` 访问模型。

---

## 环境要求

- **Windows** + **SOLIDWORKS**（2025 已验证；只要带 `api\redist\SolidWorks.Interop.sldworks.dll` 的版本均可）。
- **DeepSeek Harness** 中至少有一个可用模型（DeepSeek API、OpenAI 兼容端点、LM Studio / Ollama 本地模型均可）。生成任务用 DSH 主模型；检查判定模型独立选择（默认询问，可固定 API 或本地）。
- PowerShell 5.1 与 .NET Framework 4.x（Windows 自带）。
- 注意：SOLIDWORKS 自动化需要交互桌面，检查运行期间不要断开远程桌面。

---

## 安装

### 本地目录安装（推荐）

1. 克隆仓库到固定位置，例如 `C:\path\to\dsh-slddrw-review`。
2. 在 DSH 中打开 **插件 → 添加插件 → 安装本地目录**，选择仓库文件夹。
3. 确认插件行已启用。
4. 直接让助手检查图纸。

### 用 DSH 工具安装

```text
plugin_manager install_bundle target=C:\path\to\dsh-slddrw-review
```

### 手动写入 profile

包名与插件行 id 都是 `dsh-slddrw-review`：

```jsonc
// profile package.json
"dependencies": { "dsh-slddrw-review": "link:C:/path/to/dsh-slddrw-review" }
```

```yaml
# cordis.patch.yml
- insert:
    - id: dsh-slddrw-review
      name: dsh-slddrw-review
      config:
        provider: ''
        model: ''
        modelMode: 'ask'
        apiProvider: ''
        apiModel: ''
        localProvider: ''
        localModel: ''
        askModelOnce: true
        temperature: 0.1
        maxTokens: 2500
        reasoningEffort: low
        timeoutMs: 900000
        solidWorksDir: 'D:\ProgramFiles\SOLIDWORKS Corp\SOLIDWORKS'
        reportDir: ''
```

仓库根目录**就是**插件包本身：`package.json`、`cordis.patch.yml`、`index.js` 与提取脚本都在顶层，克隆后直接安装该目录即可。

---

## 使用

安装后有两个工具：

- `slddrw_find_drawings`：列出工作区或指定目录下的 `.SLDDRW`，只做文件发现，不启动 SolidWorks、不调用模型。
- `slddrw_standard_check`：检查单张、整个目录或通配符；不传 `drawing` 时自动搜索工作区。

```text
检查 D:\work\5D.070.001_Stiffener.SLDDRW 是否符合制图规范
检查 D:\work\图纸\ 下的所有图纸          → 目录输入，配合 limit 分批
检查工作区下的所有图纸                    → 不传路径，自动搜索
```

上百张图纸时用 `root` + `limit` / `offset` 分批，返回里的 `batch.nextOffset` 直接作为下一次的 `offset`：

```json
{ "root": "D:\\work\\图纸\\", "limit": 3, "offset": 0 }
```

工具参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `drawing` | 否 | `.SLDDRW` 文件、目录或通配符（如 `D:\图纸\**\*.SLDDRW`）；相对路径按 `root`/工作区解析 |
| `root` | 否 | 搜索根目录，默认当前工作区 |
| `limit` / `offset` | 否 | 每次最多检查几张（默认 1，最大 10）与跳过数 |
| `nameFilter` | 否 | 只检查文件名包含该字符串的图纸，如 `8D.070` |
| `checklist` | 否 | 自定义清单 JSON；默认用内置 GB/T 清单 |
| `modelMode` | 否 | 判定模型选择方式：`ask`（默认，先向用户询问再带参重调，同一会话只问一次）/ `api` / `local` / `dsh` / `custom` |
| `provider` / `model` | 否 | 本次调用显式指定判定模型，优先级最高；与生成任务的主模型无关 |
| `openArtifacts` | 否 | 是否保留 `digest.json` / `result.json`（默认是） |

返回逐项结论（符合 / 不符合 / 待确认）、依据、建议，并给出报告路径。报告包含预标记摘要与原始数据。

---

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `modelMode` | `ask` | 检查阶段判定模型的选择方式：`ask`=先向用户询问（同一会话只问一次）；`api`/`local`=用预设；`dsh`=沿用 DSH 当前模型；`custom`=每次传参 |
| `apiProvider` / `apiModel` | 空 | `modelMode: api` 使用的 API 模型预设（如 `deepseek` + `deepseek-chat`） |
| `localProvider` / `localModel` | 空 | `modelMode: local` 使用的本地模型预设（如 `lmstudio` + `qwen3.5-9b`） |
| `askModelOnce` | `true` | 会话记忆用户选择，后续批量不再重复询问；`false` = 每次都问 |
| `provider` | 空 | （旧键，兼容）写死后固定判定模型；空 = 走 modelMode 流程 |
| `model` | 空 | （旧键，兼容）写死的模型 id |
| `temperature` | `0.1` | 采样温度 |
| `maxTokens` | `2500` | 输出上限，清单越长越要调大 |
| `reasoningEffort` | `low` | 传给推理模型；不支持关闭思考的模型会自动去掉该参数重试 |
| `timeoutMs` | `900000` | 提取 + 判定总超时 |
| `solidWorksDir` | `D:\ProgramFiles\SOLIDWORKS Corp\SOLIDWORKS` | SOLIDWORKS 安装目录（含 `api\redist`） |
| `reportDir` | 空 | 报告根目录；空 = `<图纸目录>\.slddrw-check` |

---

## 自定义清单

```json
{
  "id": "my-checklist",
  "title": "车间规则",
  "items": [
    { "id": "dimensions", "title": "尺寸", "standard": "ISO 129", "severity": "high", "question": "所有特征是否已定位与定形；总尺寸是否与模型包围盒一致…" }
  ]
}
```

`severity` 取 `critical` / `high` / `medium` / `low`。若要保留确定性守卫（尺寸被覆盖、悬空标注、基准、孔标注、缺总尺寸、明细栏等），请沿用内置项的 id。

---

## 已知限制

- **图纸格式里的文字读不到**：标题栏栏目、技术要求通常存在图纸格式中，自动化接口不暴露；这类项判「待确认」并提示人工核对，绝不猜 pass。
- **明细栏行内容读不到**：BOM 对象能拿到，但行数据不可读；零件图本来就没有明细栏，装配体读不到时判「待确认」。
- **拥挤与可制造性**需要版面/几何，判「待确认」。
- **缺尺寸**只能证明“总尺寸缺失”和“有孔但无任何直径标注”；需要几何推理的“该标未标”只给提示，不下结论。
- SOLIDWORKS 必须在交互桌面运行；远程桌面断开会让 COM 调用卡住，工具会超时报错而不是无限挂起。
- 一次检查一张图；提取几十秒，模型耗时取决于你选的 provider。

---

## 排错

| 现象 | 处理 |
| --- | --- |
| 找不到 SolidWorks 互操作程序集 | 设置 `solidWorksDir` 指向含 `api\redist` 的目录 |
| `没有可用的 LLM` | 在 DSH 里选一个模型，或配置/传参 `provider` + `model` |
| 首次检查返回「请选择检查判定用的模型」 | 这是默认询问流程：向用户转述选项，选择后带 `modelMode`（或 `provider`/`model`）重调；不想被问就在配置里固定 `modelMode` 或 `provider`+`model` |
| 工具报 `value is not lossless JSON` | 1.3.1 已修复：旧版在批量全部失败或零件图缺总尺寸时返回值里含 `undefined`，被 DSH 整体拒收、每张图的真实报错被吞掉；升级到 ≥1.3.1 后失败原因会正常显示 |
| `该模型始终思考，不支持关闭思考` | 把 `reasoningEffort` 设为 `low`/`high`/`max`；否则工具会自动去掉该参数重试 |
| 提取阶段卡住 | 保持桌面会话连接，检查 SOLIDWORKS 是否弹窗 |
| 「同名文档已在 SolidWorks 中打开」 | 运行中的 SolidWorks 会话里开着同名（往往来自另一个文件夹）的图纸/装配体；SolidWorks 不允许同会话打开两个同名文档，关闭它们或整个 SolidWorks 后重试（若路径完全一致，工具会自动附加已打开的文档） |
| 模型输出不是 JSON | 调大 `maxTokens` 或换更强的模型；工具会自动重试一次 |

---

## 致谢

- 检查清单结构与“先预标记、再让 LLM 复核”的思路参考了 [kilwizac/claude-solidworks-review](https://github.com/kilwizac/claude-solidworks-review)（MIT），并改造为 DSH 内的纯数据审查。
- 引用标准：GB/T 14689、14690、14691、4457.4、4458.1、4458.4、10609.1/2、1182、1800.1、131。

## 许可

MIT，见 [LICENSE](LICENSE)。
