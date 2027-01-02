# UDMAX — Local Multi-Engine LLM Inference Platform

[简体中文](./README.md) | **English**

UDMAX is an all-in-one management and launcher platform for local LLM inference. It unifies four inference engines — **Seppia, llama.cpp, Strata, and Basalt** — behind a single UI and backend service. It supports both an **Electron desktop client** and a **pure Node.js headless web mode** (no desktop environment required, ideal for GPU servers).

Supported on Windows 10/11 and Ubuntu 22.04 / 24.04 (other Linux distributions may also work).

## Features

- **Unified 4-engine management**: Online update checks and one-click deployment, local directory / binary / archive import, multi-version switching and uninstallation.
- **Multi-format model management**: Supports `.gguf`, Safetensors, `.strata`, and `.basalt` model packages; local model scanning ("Model Radar"), online search & download from Hugging Face / ModelScope, shard integrity checks, and automatic vision `mmproj` association.
- **One-click hardware optimization**: Automatically detects NVIDIA GPUs, driver CUDA version, VRAM, and system RAM, then recommends context length (16K ~ 1M and custom), KV cache quantization, expert cache, MTP speculative decoding, and other settings — annotated with measured/estimated throughput and VRAM headroom.
- **One-click diagnostics & auto-repair (Launch Doctor)**: Startup failure log diagnosis, port conflict resolution, context/KV VRAM relief, Strata component and profile matching repair, and parameter compatibility checks.
- **Deep Strata ecosystem integration**: Model family and quantization auto-routing, engine build variant selection, batch component installation, local engine package import, and signature verification source configuration.
- **Built-in chat playground & runtime monitoring**: Real-time status and VRAM monitoring, service log viewer, and OpenAI-compatible endpoint benchmarking (TTFT / tok/s).
- **Network acceleration & mirrors**: GitHub mirror pool keeps the original mirrors (`ghproxy.net`, `gh-proxy.com`, `ghfile.geekertao.top`) alongside faster ones (`ghproxy.vip`, `ghproxy.xyz`), with custom primary/backup mirror support. **Official GitHub URLs are always kept in the candidate pool and race in parallel speed tests** — VPN-friendly (custom HTTP/SOCKS proxy, system proxy including Windows/GNOME, `HTTP_PROXY`/`HTTPS_PROXY`, or TUN/global VPN direct routing); official origin is preferred automatically when it is fastest. Also includes rejection of HTML landing pages disguised as files, cooldown on failing routes, multi-source model downloads (ModelScope / hf-mirror) with safe cross-source resume, PyPI mirrors, and GitHub / Hugging Face tokens (tokens are only sent to their official domains).

## Screenshots

![UDMAX main launcher UI](docs/screenshots/launcher-main.png)

*Figure: Launcher "Run Console" main interface (example dual-GPU setup: RTX 3080 Ti Laptop 16GB + RTX 2080 Super 8GB; models and paths shown are demo data).*

<details>
<summary>View context profile selection dialogs</summary>

![llama.cpp context profiles](docs/screenshots/context-plan-llamacpp.png)

![Strata context profiles](docs/screenshots/context-plan-strata.png)

</details>

See [Benchmarks](docs/BENCHMARKS.md) (Chinese) for measured performance and the GPU compatibility matrix.

## Supported Engines

| Engine | Model Formats | Highlights | Upstream |
| --- | --- | --- | --- |
| Seppia | GGUF, Safetensors | VRAM budgeting, KV quantization and speculative draft control | [sfumato-ai/seppia](https://github.com/sfumato-ai/seppia) |
| llama.cpp | GGUF | Broadest ecosystem; CUDA / Vulkan / CPU and multi-GPU support | [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp) |
| Strata | `.strata`, GGUF | Multi-backend support for NVIDIA / AMD / Intel, modular engine components and model family routing | [Niko1221/Strata](https://github.com/Niko1221/Strata) |
| Basalt | `.basalt` | NVFP4 / INT8 KV; covers RTX 20-series (local build) / 30 / 40 / 50 series | [jesdga95/basalt](https://github.com/jesdga95/basalt) |

> Third-party engine binaries and model weights are not included in this repository. They remain copyrighted by their respective authors and governed by their own licenses. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Downloads & Releases

Pre-built clients and benchmark report archives are published on GitHub Releases:
**https://github.com/LANSW3315222/UDMAX-AI/releases/latest**

- Windows: `UDMAX-Setup-*.exe` (installer) and `UDMAX-Portable-*.exe` (portable)
- Linux: `*.AppImage` (run directly) and `*.deb` (Debian/Ubuntu package)
- Benchmark attachments: `UDMAX-Benchmarks-*.zip` (condensed report `BENCHMARKS.md` + full cleaned CSV data) and `SHA256SUMS.txt`

## Quick Start

### Requirements

- **Web HTTP mode**: Only **Node.js >= 20** (Node 22 LTS recommended). The backend relies entirely on Node built-in modules and runs **without `npm install`**.
- **Electron desktop mode**: Node.js >= 20; run `npm ci` to install Electron development dependencies.
- For NVIDIA GPU inference, install the GPU driver beforehand and verify that `nvidia-smi` works.

### Option 1: Web HTTP Mode (recommended for servers, zero npm dependencies)

Linux:

```bash
# Defaults to 127.0.0.1:5173, data directory ~/.local/share/udmax
./start-web.sh

# Custom listen address, port, and data directory
HOST=127.0.0.1 PORT=5173 UDMAX_DATA_DIR=$HOME/.local/share/udmax node src/backend/httpServer.js
```

Windows (PowerShell):

```powershell
$env:HOST = "127.0.0.1"
$env:PORT = "5173"
npm run preview   # or: node src/backend/httpServer.js
```

Accessing a remote server UI (SSH tunnel recommended — do not expose the management port directly):

```bash
ssh -N -L 5173:127.0.0.1:5173 user@server-ip
# Open http://127.0.0.1:5173 in your browser
```

> **Security note**: The management endpoints `/api/*` in Web mode do not have built-in login authentication. Do **not** expose port 5173 directly to the public internet or untrusted networks. Keeping the default loopback binding `127.0.0.1` is the safe deployment practice.

### Option 2: Electron Desktop Mode

```bash
npm ci
npm start
```

If downloading Electron is slow in your region, use a mirror:

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm ci
npm start
```

On Ubuntu, if unprivileged user namespace / AppArmor restrictions prevent Electron from starting:

```bash
npx electron . --no-sandbox
```

### Build Packages

```bash
# Windows: NSIS installer + Portable (output in dist/)
npm run dist

# Linux: AppImage + deb (output in dist/)
npm run dist:linux
```

## Deployment & Operations

For detailed instructions on running as a systemd service, compiling/importing engines, migrating models, configuration directories, and GitHub releases, see (Chinese):

- **[Full Deployment Guide docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)**
- Linux systemd unit template: [`deploy/udmax-web.service`](./deploy/udmax-web.service)

## Runtime Data & Configuration Files

| Item | Windows | Linux |
| --- | --- | --- |
| Electron config | `%APPDATA%\UDMAX\udmax-data\config.json` | `~/.config/UDMAX/udmax-data/config.json` |
| Web mode config (when `UDMAX_DATA_DIR` is unset) | `%USERPROFILE%\.udmax\config.json` | `~/.udmax/config.json` |
| Default model store directory `modelStoreDir` | `%USERPROFILE%\.udmax\models` | `~/.udmax/models` |
| Default engine install root | `%LOCALAPPDATA%\UDMAX\engines\<engine>` | `$XDG_DATA_HOME/udmax/engines/<engine>` (defaults to `~/.local/share/udmax/engines/<engine>`) |

Configuration files are generated and persisted automatically by the app. **Never commit a `config.json` containing personal paths or tokens to Git** (already covered by `.gitignore`).

## Directory Structure

```text
src/
  main/               # Electron main process, windows, and preload bridge
  backend/            # Pure Node backend: orchestration, engine adapters, model management, Launch Doctor, HTTP server
    engines/          # Seppia / llama.cpp / Strata / Basalt adapters
  renderer/           # Frontend static assets (vanilla HTML/CSS/JS, no frontend build step)
  assets/             # Application icons
scripts/
  generate-icon.js    # Icon generator utility
deploy/               # systemd deployment template
tests/                # Unit and HTTP integration tests based on node:test
docs/                 # Documentation and screenshots
```

## Development & Testing

```bash
npm test          # Run all unit tests (collected cross-platform by scripts/run-tests.js)
npm run preview   # Start locally in pure-backend Web mode
```

Unit tests depend only on the Node standard library, and CI skips the Electron binary download (`ELECTRON_SKIP_BINARY_DOWNLOAD=1`). Some Windows-specific test cases are automatically skipped on non-Windows platforms.

## Contributing & Security Recommendations

- Run `npm test` before submitting an Issue or PR to make sure all tests pass.
- Do not write real API tokens, GitHub tokens, personal directories, or internal server addresses into code, tests, or documentation.
- To expose an inference endpoint (as opposed to the management panel) to a LAN, configure an **API key** in the corresponding engine's launch arguments and restrict host binding and firewall rules to trusted networks.

## License

This project's code is open-sourced under the [MIT License](./LICENSE). Third-party inference engines, runtimes, and model weights are subject to their respective licenses.
