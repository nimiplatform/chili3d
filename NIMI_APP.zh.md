# Chili3D

Chili3D 是一款面向 Nimi Desktop 与 Hosted Web 的浏览器原生参数化 3D CAD 工作室，基于 OpenCascade (OCCT) WebAssembly 与 Three.js 构建。你可以绘制带约束的 2D 草图，通过拉伸、旋转、放样、扫掠、圆角、倒角、抽壳、布尔与偏移等特征构建参数化实体，导入导出 STEP / IGES / BREP / STL 与 `.cd` 工程文件，并在 3D 视口右侧直接使用内置 AI CAD 建模助手。

## 快速开始

1. 在 Chili3D 主页点击 **新建** 创建空白 3D 文档，或点击 **打开** 导入现有的 `.cd`、`.step`、`.iges`、`.brep` 或 `.stl` 文件。
2. 无需登录即可立即开始草图绘制、实体建模、参数编辑与本地文件导出。
3. 需要用自然语言创建或修改 3D 模型（例如手机支架、带安装孔的支架或外壳盒）或解释选中几何体时，直接在右侧 **AI 助手** 面板输入需求即可；发起 AI 请求时会按需唤起 Nimi Center 完成登录与模型配置。

## 模型与配置

所有 AI 模型路由、本地/云端选择与密钥均由 Nimi PC 上的 Nimi Center 统一管理，Chili3D 不会索取或保存任何第三方模型 API Key。

- **AI CAD 建模助手（`cad_assistant`，AI 功能必填）：** 驱动内置 3D CAD 工具链（几何建模程序执行、参数化特征、变换与材质编辑、变量管理、视口检查与形状解释）。随时点击助手面板内的模型胶囊即可切换模型或打开 Nimi Center。

## 数据处理与存储

- **本地模式（未连接 Nimi）：** 文档仅保存在隔离的浏览器本地 IndexedDB 数据库（`chili3d-guest`）中，**不会** 同步到 Nimi PC；你可以随时本地导出 `.cd` 或通用 CAD 文件。
- **已连接 Nimi PC 模式：** 保存文档时会将完整的序列化 CAD 工程写入 Nimi PC Runtime 托管资产存储（`assets`），并在 Runtime JSON 存储中维护轻量级最近文档索引。
- **分区严格隔离：** 本地浏览器项目与已认证的 Nimi PC 项目绝不静默合并；如需迁移或复制工程，随时使用 **保存到文件** / **打开**（`.cd`）手动操作。
- **临时断连与显式退出：** 临时断连仅中止进行中的 AI 生成，绝不清空当前 3D CAD 文档或本地项目；显式退出登录、授权撤销或切换账号时会立即清空内存中的私有 Nimi PC 最近记录缓存。

## 已知限制

- **浏览器会话内执行：** OpenCascade WASM 几何内核计算与 AI 工具调用均在当前标签页内运行。关闭或刷新页面会中止进行中的 AI 生成，请在离开前保存文档。
- **桌面端与网页端存储分区隔离：** Desktop（`managed-web`）与 Hosted Web（`web`）使用各自的 Nimi Runtime 存储分区；如需跨端复制工程，请使用 **保存为文件**（`.cd`）或导出 STEP / BREP。
- **离线状态：** 如果会话期间与 Nimi PC 断开连接，应用会明确提示当前状态，不会在未确认写入时宣称已保存到 Nimi PC。

## 帮助与源码

- 适配仓库：https://github.com/nimiplatform/chili3d
- 上游项目（AGPL-3.0）：https://github.com/xiangechen/chili3d
- 问题反馈与支持：[Nimi Issues](https://github.com/nimiplatform/nimi/issues)
