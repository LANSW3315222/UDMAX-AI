# Third-Party Notices

UDMAX 的源代码以 [MIT License](./LICENSE) 发布。UDMAX 是一个引擎编排与管理前端，本身不捆绑第三方推理引擎二进制或模型权重；用户通过在线部署、本地导入或下载功能获取的第三方组件，均受其各自许可证约束。

## 集成的推理引擎

| 引擎 / 项目 | 上游仓库 | 说明 |
| --- | --- | --- |
| Seppia | https://github.com/sfumato-ai/seppia | 支持 GGUF 与 Safetensors 的推理引擎 |
| llama.cpp | https://github.com/ggml-org/llama.cpp | 通用 GGUF 推理引擎（MIT License） |
| Strata | https://github.com/Niko1221/Strata | 多后端推理控制包与组件生态 |
| Basalt | https://github.com/jesdga95/basalt | `.basalt` 模型包推理引擎；部分变体使用社区维护的分支仓库 |

## Basalt 社区构建来源

在 Basalt 适配器中可选的社区构建变体包括：

- `dunkman/Basalt-Ampere`：Ampere / Ada 社区构建
- `xiaohei939/Basalt-3060`：RTX 3060 整合包（含 cuBLAS 运行时）
- `KurrynDev13/Basalt-Ada`：RTX 40 系 Ada 架构构建

## 其他外部组件与工具

- `astral-sh/uv`：用于部分引擎 Python 运行环境的部署（仅在用户触发对应功能时下载）。
- NVIDIA cuBLAS / CUDA Runtime：按用户配置从 NVIDIA 官方源下载，需遵守 NVIDIA CUDA EULA。
- Electron 与 electron-builder：仅用于桌面端运行与打包，属于开发依赖，遵循各自开源许可。

## 模型权重

模型文件（GGUF、Safetensors、`.strata`、`.basalt` 等）的版权归模型作者所有。下载、分发或商用模型前，请确认对应模型页面的许可证（例如 Qwen、Llama 等系列许可）。

在分发包含第三方二进制或模型的安装包前，请务必核对其原始仓库的 LICENSE 文件与再分发条款。
