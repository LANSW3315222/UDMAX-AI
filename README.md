# UDMAX — 本地多引擎聚合推理平台

**简体中文** | [English](./README.en.md)

UDMAX 是一款面向本地大模型推理的聚合管理与启动平台，将 **Seppia、llama.cpp、Strata、Basalt** 四套推理引擎统一到一个界面与后端服务中。支持 **Electron 桌面客户端** 与 **纯 Node 无头 Web 模式**（无需桌面环境，适合 GPU 服务器）。

支持 Windows 10/11 与 Ubuntu 22.04 / 24.04（Linux 其他发行版亦可尝试）。

## 功能特性

- **四引擎统一管理**：在线检查更新与一键部署、本地目录 / 二进制 / 压缩包导入、多版本切换与卸载。
- **多格式模型管理**：支持 `.gguf`、Safetensors、`.strata`、`.basalt` 模型包；支持本地模型扫描（模型雷达）、Hugging Face / ModelScope 在线检索下载、分片完整性检查与视觉 `mmproj` 自动关联。
- **按硬件一键优化**：自动识别 NVIDIA GPU、驱动 CUDA 版本、显存与系统内存，给出上下文（16K ~ 1M 与自定义）和 KV 量化、专家缓存、MTP 投机解码等参数方案，并标注实测/估算速度与显存余量。
- **一键自检与自动修复（Launch Doctor）**：启动失败日志诊断、端口冲突换端口、上下文/KV 显存减压、Strata 组件与档位匹配修复、参数兼容性检查。
- **Strata 生态深度集成**：模型族与量化自动路由、引擎构建版本选择、组件批量安装、本地引擎包导入与签名校验源配置。
- **内置对话测试与运行监控**：实时状态与显存监控、服务日志查看、OpenAI 兼容接口测速（TTFT / tok/s）。
- **网络加速与镜像**：内置 GitHub 镜像池保留原有 `ghproxy.net`、`gh-proxy.com`、`ghfile.geekertao.top` 并加入 `ghproxy.vip`、`ghproxy.xyz`（支持自定义首选/备用镜像）；**GitHub 官方原地址始终保留在候选池并参与并行测速**，兼容挂 VPN 加速（自定义 HTTP/SOCKS 代理、系统代理、`HTTP_PROXY`/`HTTPS_PROXY` 或 TUN 全局透明代理，自动读取 Windows / GNOME 系统代理），官方原地址最快时优先走官方源；自动过滤返回网页的无效镜像并临时拉黑失败线路，支持 ModelScope / hf-mirror 多源自动切换与防串包断点续传、PyPI 镜像与 GitHub / Hugging Face Token（Token 仅发往对应官方域名）。

## 界面预览

![UDMAX 启动器主界面](docs/screenshots/launcher-main.png)

*图：启动器「运行控制台」主界面（示例双卡环境 RTX 3080 Ti Laptop 16GB + RTX 2080 Super 8GB，模型与路径为演示数据）。*

<details>
<summary>查看上下文方案选择弹窗预览</summary>

![llama.cpp 上下文方案选择](docs/screenshots/context-plan-llamacpp.png)

![Strata 上下文方案选择](docs/screenshots/context-plan-strata.png)

</details>

实测性能与显卡兼容矩阵见 [模型 · 引擎 · 显卡实测报告](docs/BENCHMARKS.md)。

## 支持的引擎

| 引擎 | 模型格式 | 特点 | 上游项目 |
| --- | --- | --- | --- |
| Seppia | GGUF、Safetensors | 显存预算、KV 量化与投机草稿控制 | [sfumato-ai/seppia](https://github.com/sfumato-ai/seppia) |
| llama.cpp | GGUF | 生态最广，支持 CUDA / Vulkan / CPU 与多 GPU | [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp) |
| Strata | `.strata`、GGUF | 多后端覆盖 NVIDIA / AMD / Intel，组件化引擎与模型族路由 | [Niko1221/Strata](https://github.com/Niko1221/Strata) |
| Basalt | `.basalt` | NVFP4 / INT8 KV，覆盖 RTX 20（本地编译）/ 30 / 40 / 50 系 | [jesdga95/basalt](https://github.com/jesdga95/basalt) |

> 第三方引擎二进制与模型权重不包含在本仓库中，其版权归各自作者并受各自许可证约束，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 下载与发布包

预编译客户端与测速报告归档发布在 GitHub Releases：
**https://github.com/LANSW3315222/UDMAX-AI/releases/latest**

- Windows：`UDMAX-Setup-*.exe`（安装版）与 `UDMAX-Portable-*.exe`（便携版）
- Linux：`*.AppImage`（直接运行）与 `*.deb`（Debian/Ubuntu 安装包）
- 测速报告附件：`UDMAX-Benchmarks-*.zip`（精简报告 `BENCHMARKS.md` + 完整清洗明细 CSV）与 `SHA256SUMS.txt`

## 快速开始

### 环境要求

- **Web HTTP 模式**：仅需 **Node.js >= 20**（推荐 Node 22 LTS）。后端完全基于 Node 标准库，**无需执行 `npm install`** 即可运行。
- **Electron 桌面模式**：Node.js >= 20，需执行 `npm ci` 安装 Electron 开发依赖。
- NVIDIA GPU 推理需提前安装显卡驱动；使用 `nvidia-smi` 可正常查询。

### 方式一：Web HTTP 模式（服务器推荐，零 npm 依赖）

Linux：

```bash
# 默认监听 127.0.0.1:5173，数据目录 ~/.local/share/udmax
./start-web.sh

# 自定义监听地址、端口与数据目录
HOST=127.0.0.1 PORT=5173 UDMAX_DATA_DIR=$HOME/.local/share/udmax node src/backend/httpServer.js
```

Windows（PowerShell）：

```powershell
$env:HOST = "127.0.0.1"
$env:PORT = "5173"
npm run preview   # 或 node src/backend/httpServer.js
```

远程访问服务器界面（推荐通过 SSH 隧道，不要直接暴露管理端口）：

```bash
ssh -N -L 5173:127.0.0.1:5173 user@server-ip
# 浏览器打开 http://127.0.0.1:5173
```

> **安全提示**：Web 模式的管理接口 `/api/*` 没有独立登录鉴权，请勿将 5173 端口直接暴露到公网或不可信网络。默认仅监听回环地址 `127.0.0.1` 是安全的部署方式。

### 方式二：Electron 桌面模式

```bash
npm ci
npm start
```

国内网络下载 Electron 较慢时可使用镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm ci
npm start
```

Ubuntu 若遇到非特权 user namespace / AppArmor 限制导致 Electron 启动失败，可执行：

```bash
npx electron . --no-sandbox
```

### 打包安装包

```bash
# Windows：NSIS 安装包 + Portable 便携版（产物在 dist/）
npm run dist

# Linux：AppImage + deb（产物在 dist/）
npm run dist:linux
```

## 部署与运行

详细的服务器 systemd 常驻、引擎编译与导入、模型迁移、配置目录说明和 GitHub 发布步骤，请参阅：

- **[完整部署指南 docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)**
- Linux systemd 服务模板：[`deploy/udmax-web.service`](./deploy/udmax-web.service)

## 运行数据与配置文件

| 项目 | Windows | Linux |
| --- | --- | --- |
| Electron 配置 | `%APPDATA%\UDMAX\udmax-data\config.json` | `~/.config/UDMAX/udmax-data/config.json` |
| Web 模式配置（未设 `UDMAX_DATA_DIR`） | `%USERPROFILE%\.udmax\config.json` | `~/.udmax/config.json` |
| 默认模型存放目录 `modelStoreDir` | `%USERPROFILE%\.udmax\models` | `~/.udmax/models` |
| 默认引擎安装根目录 | `%LOCALAPPDATA%\UDMAX\engines\<engine>` | `$XDG_DATA_HOME/udmax/engines/<engine>`（默认 `~/.local/share/udmax/engines/<engine>`） |

配置文件由应用自动生成并持久化，**请勿将包含个人路径或 Token 的 `config.json` 提交到 Git 仓库**（`.gitignore` 已默认忽略）。

## 目录结构

```text
src/
  main/               # Electron 主进程、窗口与 preload 桥接
  backend/            # 纯 Node 后端：核心调度、引擎适配、模型管理、启动诊断、HTTP 服务
    engines/          # Seppia / llama.cpp / Strata / Basalt 适配器
  renderer/           # 前端静态页面（原生 HTML/CSS/JS，无前端构建步骤）
  assets/             # 应用图标资源
scripts/
  generate-icon.js    # 图标生成工具
deploy/               # systemd 部署模板
tests/                # 基于 node:test 的单元测试与 HTTP 集成测试
docs/                 # 部署文档与界面截图
```

## 开发与测试

```bash
npm test          # 运行全部单元测试（由 scripts/run-tests.js 跨平台收集）
npm run preview   # 以纯后端 Web 模式本地启动
```

单元测试只依赖 Node 标准库，在 CI 中会跳过 Electron 二进制下载（`ELECTRON_SKIP_BINARY_DOWNLOAD=1`）。部分 Windows 专属用例在非 Windows 平台会自动跳过。

## 开源贡献与安全建议

- 提交 Issue / PR 前请运行 `npm test` 确保测试通过。
- 不要在代码、测试或文档中写入真实的 API Token、GitHub Token、个人目录或内部服务器地址。
- 若需将推理服务（非管理面板）开放给局域网调用，请在对应引擎启动参数中配置 **API Key**，并将主机监听与防火墙策略限制在可信范围。

## License

本项目代码以 [MIT License](./LICENSE) 开源。第三方推理引擎、运行库与模型权重遵循各自的许可证。
