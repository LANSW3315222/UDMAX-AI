# UDMAX 部署与 GitHub 发布指南

版本：`2.5.3`

本文档覆盖 UDMAX 的部署形态（纯后端 Web 模式、Electron 桌面模式、systemd 常驻）、四大推理引擎安装与导入、模型配置、安全边界，以及将本源码发布到 GitHub 的完整步骤。

---

## 1. 系统要求与依赖

| 场景 | 必需环境 | 可选/辅助依赖 |
| --- | --- | --- |
| Web HTTP 模式 | Node.js `>= 20`（推荐 22 LTS） | `curl` / `tar` / `unzip`（在线下载与解压引擎包时使用） |
| Electron GUI 模式 | Node.js `>= 20`、npm、桌面环境（Windows 10/11 或 Ubuntu 桌面 / xrdp） | 无 |
| NVIDIA GPU 推理 | NVIDIA 驱动（`nvidia-smi` 可用） | CUDA Toolkit（仅自编译引擎时需要 `nvcc`） |
| 源码编译 llama.cpp | `git`、`cmake`、`build-essential` | `libcurl4-openssl-dev`（启用 `-DLLAMA_CURL=ON` 时） |

> UDMAX 后端仅使用 Node 标准库，`package.json` 中只有两个开发依赖（`electron`、`electron-builder`）。因此 Web HTTP 模式**不需要 `npm install`**。

---

## 2. 部署方式 A：Web HTTP 模式（Linux 服务器首选）

### 2.1 启动方式

解压部署包后进入目录：

```bash
tar -xzf udmax-2.5.3-source.tar.gz
cd udmax

# 方式 1：使用自带启动脚本（默认 HOST=127.0.0.1 PORT=5173）
chmod +x start-web.sh
./start-web.sh

# 方式 2：显式指定环境变量
HOST=127.0.0.1 PORT=5173 UDMAX_DATA_DIR=$HOME/.local/share/udmax \
  node src/backend/httpServer.js

# 方式 3：npm script（同样不依赖 node_modules）
npm run preview
```

停止服务按 `Ctrl+C`，或直接发送 `SIGTERM`（脚本与服务入口已注册优雅退出处理，会自动停止由 UDMAX 拉起的推理子进程并关闭 HTTP 服务）。

### 2.2 远程访问（推荐 SSH 隧道）

UDMAX 管理后台（`/api/*` 与 SSE `/api/events`）**没有登录鉴权**，管理接口能够启动/停止引擎、读取配置、下载文件与触发命令参数构造。因此：

- **默认且安全的方式**：保持 `HOST=127.0.0.1`，本地电脑通过 SSH 端口转发访问：
  ```bash
  ssh -N -L 5173:127.0.0.1:5173 用户名@服务器IP
  # 本地浏览器访问 http://127.0.0.1:5173
  ```
- **内网直连**：确需局域网访问时，将 `HOST` 设为 `0.0.0.0`（或具体内网 IP），并使用 `ufw` / `firewalld` 仅放行可信 IP。切勿将 5173 直接暴露到公网。
- 推理引擎本身的 `/v1/chat/completions` 若要对局域网开放，请在各引擎启动配置中填写 **API Key**，并注意引擎监听地址（Strata 会按 host 映射 `--access` 模式，其它引擎传 `--host` 与 `--api-key`）。

### 2.3 使用 systemd 常驻（Ubuntu）

假设部署目录为 `/opt/udmax`，运行用户为 `alice`（替换为你自己的 Linux 用户名）：

```bash
sudo mkdir -p /opt/udmax
sudo cp -r . /opt/udmax
sudo chown -R alice:alice /opt/udmax

# 生成服务文件（把 __USER__ 和 __INSTALL_DIR__ 替换为真实值）
sed -e "s/__USER__/alice/g" -e "s#__INSTALL_DIR__#/opt/udmax#g" \
  deploy/udmax-web.service | sudo tee /etc/systemd/system/udmax-web.service

sudo systemctl daemon-reload
sudo systemctl enable --now udmax-web
sudo systemctl status udmax-web
journalctl -u udmax-web -f
```

如果 Node 通过 nvm / fnm 安装在用户目录，请把 unit 文件中的 `/usr/bin/node` 改成 `which node` 的实际绝对路径，并确保 `Environment=PATH` 包含 `nvidia-smi` 与 `curl` 所在目录（通常是 `/usr/bin`）。

---

## 3. 部署方式 B：Electron 桌面模式与安装包

### 3.1 Windows 桌面

```powershell
# 安装 Node.js 20 或 22 LTS 后
npm ci
npm start

# 打包 NSIS 安装版与便携版（输出到 dist/）
npm run dist
```

产物命名：

- `dist/UDMAX-Setup-2.5.3.exe`（安装版）
- `dist/UDMAX-Portable-2.5.3.exe`（便携版）

### 3.2 Ubuntu 桌面 / xrdp

```bash
sudo apt update
sudo apt install -y curl tar unzip git python3 build-essential cmake libfuse2
# 若系统仓库 Node 版本低于 20，建议通过 NodeSource 安装 Node 22 LTS

npm ci
npm start

# 若提示 user namespace 权限受限：
npx electron . --no-sandbox

# 打包 AppImage 与 deb：
npm run dist:linux
```

海外或官方源网络不稳定时，可在执行 `npm ci` 时设置 `ELECTRON_MIRROR` 环境变量指定 Electron 镜像；npm 包本身可通过 `npm ci --registry=https://registry.npmmirror.com` 加速。

---

## 4. 数据目录、配置文件与环境变量

### 4.1 路径对照表

| 项目 | Windows | Linux / Ubuntu |
| --- | --- | --- |
| Electron 用户数据根目录 | `%APPDATA%\UDMAX`（受 `UDMAX_USER_DATA_DIR` 覆盖） | `~/.config/UDMAX`（受 `UDMAX_USER_DATA_DIR` / `XDG_CONFIG_HOME` 影响） |
| Electron 配置文件 | `%APPDATA%\UDMAX\udmax-data\config.json` | `~/.config/UDMAX/udmax-data/config.json`（或 `$UDMAX_USER_DATA_DIR/udmax-data/config.json`） |
| Web 模式配置文件 | 默认 `~/.udmax/config.json` | 默认 `~/.udmax/config.json`；设置了 `UDMAX_DATA_DIR` 则为 `$UDMAX_DATA_DIR/config.json`；`start-web.sh` 默认使用 `~/.local/share/udmax/config.json` |
| 默认模型存储 `modelStoreDir` | `~/.udmax/models` | `~/.udmax/models` |
| 默认引擎安装目录（全新配置） | `%LOCALAPPDATA%\UDMAX\engines\<engine>`，Seppia 位于 `%LOCALAPPDATA%\UDMAX\engines\seppia` | `$XDG_DATA_HOME/udmax/engines/<engine>`（未设 `XDG_DATA_HOME` 时为 `~/.local/share/udmax/engines/<engine>`） |
| Strata 运行状态目录 | `%LOCALAPPDATA%\Strata\...` | `~/.local/state/strata/...`（遵循 XDG state 规范） |

### 4.2 环境变量一览

| 变量 | 作用 |
| --- | --- |
| `HOST` | Web 管理面板监听地址（默认 `127.0.0.1`） |
| `PORT` | Web 管理面板端口（默认 `5173`） |
| `UDMAX_DATA_DIR` | Web 模式配置与运行数据目录 |
| `UDMAX_USER_DATA_DIR` | Electron 的 `userData` 目录覆盖（隔离测试实例很有用） |
| `XDG_DATA_HOME` / `XDG_CONFIG_HOME` / `XDG_STATE_HOME` | Linux 默认数据、配置与状态目录前缀 |
| `STRATA_LAUNCH_DIR` / `STRATA_STATE_DIR` | Strata launch profile 与状态目录覆盖 |
| `ELECTRON_MIRROR` | `npm ci` 下载 Electron 二进制时使用的镜像前缀 |

**跨平台迁移注意**：不要把 Windows 的 `config.json` 原样复制到 Linux 使用——其中保存的是 `C:\...` 盘符路径。跨机器迁移模型权重请用 `rsync -avP` 或 `scp` 传输文件，到新机器后在界面「添加本地模型」重新登记路径，或将引擎指向新的 `binaryPath`。从非 Linux 原生文件系统拷贝二进制后记得执行 `chmod +x`。

---

## 5. 四大引擎安装与模型部署

所有引擎均可在界面「引擎管理」中通过 **在线部署 / 升级** 安装，或点击 **导入本地引擎**（支持选择二进制文件、本地目录、zip / tar.gz 压缩包，以及原位引用外部目录）。手动指定 `engines.<id>.binaryPath` 或 `engine.binaryPath`（Seppia）也可直接生效。

### 5.1 llama.cpp（推荐优先部署）

- 模型格式：`.gguf`（视觉模型需在模型目录放置 `mmproj` 或在界面指定 `mmprojPath`）。
- 在线变体：`auto`、`cuda13`、`cuda12`、`vulkan`、`cpu`。Linux 官方 Ubuntu 预编译包通常以 CPU / Vulkan 为主；**NVIDIA CUDA 加速建议在 Ubuntu 上源码编译**：
  ```bash
  git clone https://github.com/ggml-org/llama.cpp.git
  cd llama.cpp
  # 按显卡算力填写：RTX 20 系=75，RTX 30 系=86，RTX 40 系=89，H100=90，RTX 50 系=120
  cmake -B build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="86" -DLLAMA_CURL=ON
  cmake --build build --config Release -j$(nproc)
  ```
- 导入路径请指向 `.../llama.cpp/build/bin/llama-server`。保留 `build/bin/` 目录结构，因为二进制依赖同目录下的 `libllama.so` 等动态库（构建目录已带 rpath）。拷走单个 `llama-server` 文件会导致找不到 `.so`。
- RTX 20 系（`sm_75`）如遇到 CUDA 13.x 构建的 PTX 工具链不兼容报错，一键自检会提示切换 CUDA 12 或 Vulkan 构建。

### 5.2 Seppia

- 模型格式：`.gguf` 与 `Safetensors`（含 NVFP4）。
- 变体：`auto`、`cu134`（CUDA 13.4）、`cu128`（CUDA 12.8）。官方预编译包主要面向 NVIDIA Ampere 及以上显卡（`sm_80+`）。
- Linux 在线包命名匹配 `seppia-(linux|ubuntu)-x86_64-*-cuXXX`；若上游 Release 资产命名不同，可手动下载压缩包后用「导入压缩包」安装。
- MoE 大模型建议显式设置显存预算 `vramBudget`（如 16GB 卡填 `10gb` 或 `12gb`），不要长期依赖 `auto`（部分场景下 auto 只会把极少数专家层放入显存导致速度下降）。遇到 `memory teardown failed` 时一键自检会保留参数干净重启。

### 5.3 Strata

- 模型格式：原生 `.strata` 包与 `.gguf`。在线安装的是控制包（control），首次运行或切换模型族时会按需拉取对应的引擎组件与构建。
- Linux 下要求 `bin/strata` 有可执行权限（`chmod +x bin/strata`）且首行 shebang 有效。
- `.strata` 原生模型包需保持其配套分片（PLE GGUF / 分词器文件等）在同一目录，不要只拷贝单个 `.strata` 后缀文件。
- 支持在界面中选择模型族路由、模型量化档位、`mtp`（投机草稿）与 `drafting` 策略，以及管理本地引擎构建版本。

### 5.4 Basalt

- 模型格式：`.basalt`。需要 NVIDIA GPU，变体与显卡架构对应关系：
  - `win-x64`：官方 Blackwell（`jesdga95/basalt`，RTX 50 系 / `sm_120`）
  - `win-x64-ada`：Ada 原生 `sm_89`（RTX 40 系，社区仓库 `KurrynDev13/Basalt-Ada`）
  - `win-x64-ampere` / `win-x64-3060`：Ampere / 3060 社区整合包（RTX 30 系，部分依赖 cuBLAS 13 动态库；UDMAX 提供 `engines.fetchCublas` / `engines.basaltEnv` 辅助拉取运行环境）
  - `local-sm75`：Turing / RTX 20 系本地源码编译版，**只能本地导入**编译产出的 `bin/basalt`（建议放在完整源码构建目录中，保证 `.venv` 与 `serve/` 可被找到）
- 20 系推荐 `kv=int8` + `spec=4`；长上下文（256K+）显存不足时可考虑 `kv=zha` 并搭配 `spec=0`（需要充足系统内存）。

---

## 6. 模型获取与扫描

1. **本地模型**：「添加本地模型」选择文件；或使用「模型雷达」扫描指定目录/硬盘分区，自动合并多卷 GGUF 分片并过滤 `mmproj`、草稿模型等伴随文件。
2. **在线下载**：支持 Hugging Face（`huggingface.co`，可配置镜像 `hf-mirror.com`）与 ModelScope（默认源，国内速度快）。遇到 GitHub 限流或 Hugging Face 私有模型时，可在「设置 / 网络」中填写 GitHub Token 或 HF Token。
3. **Token 安全**：应用只会把 Token 发送给对应官方域名或明确配置的镜像请求，但请不要把填入了 Token 的 `config.json` 分享或提交到公开仓库。

---

## 7. 发布到 GitHub（全新干净历史）

本部署包不包含任何旧 `.git` 历史，直接初始化即可避免历史记录携带已剔除的文件。

### 7.1 使用网页 + 命令行

1. 在 GitHub 网页点击 **New repository**，填写仓库名（例如 `udmax`），选择 **Public**。
   - **不要勾选** "Add a README"、".gitignore" 或 "License"（本地包内已有这些文件，避免首次推送冲突）。
2. 在解压后的源码根目录执行：

```bash
git init -b main
git add .
git status          # 确认只包含源码、tests、scripts、docs 等文件，无 node_modules / config.json / *.log
git commit -m "Initial public release: UDMAX 2.5.3"
git remote add origin https://github.com/<你的GitHub用户名>/<仓库名>.git
git push -u origin main
```

### 7.2 使用 GitHub CLI（`gh`）

```bash
gh auth login
gh repo create udmax --public --source=. --remote=origin --push --description "UDMAX 本地多引擎聚合推理平台"
```

### 7.3 发布后建议

- 仓库 **Settings → General** 中确认默认分支为 `main`。
- 已内置 GitHub Actions CI（`.github/workflows/ci.yml`）：每次 push / PR 会在 Ubuntu 与 Windows、Node 20 与 22 上自动运行 `npm test`（跳过 Electron 二进制下载，速度快）。
- 若后续要发布桌面安装包，可在本地执行 `npm run dist` 或 `npm run dist:linux`，到 GitHub **Releases** 上传 `dist/` 中生成的 `.exe` / `.AppImage` / `.deb` 产物（不要把几百 MB 的安装包直接提交进 Git 仓库）。

---

## 8. 常见问题排查

- **Electron 启动黑屏 / 沙箱报错**：Ubuntu 24.04 默认 AppArmor 策略可能阻止 Electron 非特权命名空间，使用 `npx electron . --no-sandbox` 启动。
- **Linux 停止 Web 服务后端口仍被占用**：优先通过 `systemctl stop udmax-web` 或 `kill -TERM <pid>` 触发 UDMAX 的优雅退出逻辑；若是手动强杀（`kill -9`）主进程，残留的引擎子进程需手动检查 `ss -ltnp` 并结束。
- **导入 llama-server 后启动报找不到 `libllama.so`**：请导入编译树中的 `build/bin/llama-server` 原路径，而不是单独复制到其它目录的文件。
- **端口冲突**：修改对应引擎启动参数中的端口，或启动失败后使用「一键自检」中的自动换端口修复。
