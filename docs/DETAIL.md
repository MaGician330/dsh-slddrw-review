# 工程图规范检查（dsh-slddrw-review）

用 SolidWorks API 静默读取 `.SLDDRW` 的结构化数据（不导出图片、不做 OCR），先计算确定性预标记，再交给**检查阶段选定的判定模型**逐项判定 GB/T 制图规范与车间可读性。判定模型可与生成任务的主模型不同（默认先询问用户，选 API 或本地均可，目的即节省 token）：DeepSeek API、任意 OpenAI 兼容端点、LM Studio / Ollama 本地模型都行。

## 工具

`slddrw_find_drawings`：列出工作区（或 `root`）下的 `.SLDDRW`，只做文件发现，不启动 SolidWorks、不调用模型。

| 参数 | 说明 |
|---|---|
| `root` | 搜索根目录，默认当前工作区 |
| `nameFilter` | 只返回文件名包含该字符串的图纸 |
| `limit` / `offset` | 分页（默认 100，最大 500） |

`slddrw_standard_check`：检查文件、目录或通配符；不传路径时自动搜索工作区。

| 参数 | 说明 |
|---|---|
| `drawing` | `.SLDDRW` 文件、目录或通配符（如 `D:\图纸\**\*.SLDDRW`）；相对路径按 `root`/工作区解析 |
| `root` | 搜索根目录，默认当前工作区 |
| `limit` / `offset` | 每次最多检查几张（默认 1，最大 10）与跳过数；结果里的 `batch.nextOffset` 用于续跑 |
| `nameFilter` | 只检查文件名包含该字符串的图纸 |
| `checklist` | 可选，自定义检查项 JSON 路径；默认使用内置 GB/T 清单 |
| `modelMode` | 判定（检查图纸）模型的选择方式：`ask`（默认，先向用户询问再带参重调，同一会话只问一次）/ `api`（用 `apiProvider`+`apiModel` 预设）/ `local`（用 `localProvider`+`localModel` 预设）/ `dsh`（沿用 DSH 当前模型）/ `custom` |
| `provider` / `model` | 可选，本次调用显式指定判定模型，优先级最高；与生成任务的主模型无关 |
| `openArtifacts` | 默认 `true`，保留 digest.json 与 result.json |

返回逐项结论（符合 / 不符合 / 待确认）、依据、建议，以及 Markdown 报告路径；批量时每张图纸一条结果，单张失败不会中断其余图纸。

## 前置条件

- SolidWorks 已安装（默认 `D:\ProgramFiles\SOLIDWORKS Corp\SOLIDWORKS`，可用 `solidWorksDir` 修改）。
- 在 DeepSeek Harness 里选择可用的模型（生成任务用主模型）；检查判定模型默认先询问用户（API 或本地，同一会话只问一次）。也可在插件配置里固定：`modelMode: local/api/dsh` 配合预设（`localProvider`+`localModel` 或 `apiProvider`+`apiModel`），或沿用旧键写死 `provider` + `model`（例如 `lmstudio` + `qwen3.5-9b`）；调用时传 `modelMode` 或 `provider`/`model` 可再覆盖。
- 工程图可以被 SolidWorks 打开；提取过程静默打开、不保存修改。

## 检查项（22 项，见 standards/gbt-drawing.json）

- 图幅/模板、比例（区分优先/允许/超范围）、标题栏、公差块与单位、修订记录、图线图层、字体
- 视图完整性、剖视/局部放大标签、拥挤度
- 尺寸完整性（缺总尺寸用模型包围盒比对）、重复/过约束、精度、箭头、孔标注
- **尺寸值被覆盖（Critical）**、**悬空标注**、**基准引用未定义**
- 粗糙度、形位公差、技术要求、可制造性提示
- 明细栏、明细栏与球标对应、图号一致性

## 确定性预标记（先于模型判定）

| 事实 | 判定 |
|---|---|
| `overriddenDimensions > 0` | 不符合（尺寸打印值被手工改写） |
| `danglingAnnotations > 0` | 不符合（参考几何丢失） |
| `undefinedDatums` 非空 | 不符合（公差框引用了未定义基准） |
| 有中心标记但 `diameterDimensions`/`holeCalloutDimensions` 都为 0 | 不符合（孔无任何直径/孔标注） |
| `missingOverallDimensions` 非空 | 不符合（模型外形无对应尺寸） |
| 标题栏/技术要求/明细栏数据读不到 | 待确认（不猜 pass/fail） |
| 无字体、无版面、无几何 | 待确认（不下结论） |

## 已知限制

- 图纸格式里的静态文字（标题栏栏目、技术要求）读不到 → 待确认。
- 明细栏 BOM 行读不到 → 待确认；零件图无明细栏属正常。
- 拥挤度、可制造性需要版面/几何 → 待确认。
- 需要几何推理的“该标未标”只给提示，不下结论。
- SolidWorks 需要交互桌面；远程桌面断开会让 COM 调用卡住，工具会超时报错。
