# 工程图规范检查（slddrw-standard-check）

用 SolidWorks API 静默读取 `.SLDDRW` 的结构化数据（不导出图片、不做 OCR），先计算确定性预标记，再交给 **DSH 当前选择的模型**逐项判定 GB/T 制图规范与车间可读性。模型不限定：DeepSeek API、任意 OpenAI 兼容端点、LM Studio / Ollama 本地模型都行。

## 工具

`slddrw_standard_check`

| 参数 | 说明 |
|---|---|
| `drawing` | `.SLDDRW` 路径，绝对路径或相对当前工作目录 |
| `checklist` | 可选，自定义检查项 JSON 路径；默认使用内置 GB/T 清单 |
| `provider` / `model` | 可选，本次调用覆盖模型；不填则用 DSH 当前选择 |
| `openArtifacts` | 默认 `true`，保留 digest.json 与 result.json |

返回逐项结论（符合 / 不符合 / 待确认）、依据、建议，以及 Markdown 报告路径。

## 前置条件

- SolidWorks 已安装（默认 `D:\ProgramFiles\SOLIDWORKS Corp\SOLIDWORKS`，可用 `solidWorksDir` 修改）。
- 在 DeepSeek Harness 里选择可用的模型；也可以在插件配置里写死 `provider` + `model`（例如 `lmstudio` + `qwen3.5-9b`），或按次传参覆盖。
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
