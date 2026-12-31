# UDMAX 模型 · 引擎 · 显卡实测报告（精简版）

> 本报告基于 UDMAX 2.5.x 真机实测数据整理，只保留模型、引擎、显卡参数、吞吐、时延与显存占用结果，并附清洗后的完整明细 CSV（位于 `docs/benchmarks/`，UTF-8 BOM 编码，可直接用 Excel 打开）。
> 测速期间显卡处于空闲状态、无其他高负载任务占用；所有数据为特定硬件与模型量化下的实测值，供选型与调参参考。

## 一、测试环境与测量口径

| 项目 | 配置 |
| --- | --- |
| GPU 0 | NVIDIA GeForce RTX 3080 Ti Laptop 16 GiB（16384 MiB，算力 `sm_86`） |
| GPU 1 | NVIDIA GeForce RTX 2080 Super 8 GiB（8192 MiB，算力 `sm_75`） |
| CPU / 系统内存 | Intel Xeon E5-2673 v3（12 物理核 / 24 线程），110 GiB RAM |
| 驱动 / CUDA UMD | 驱动 `615.71.09`（支持的最高 CUDA UMD 版本 `13.4`） |
| 引擎版本 | Strata `v0.2.42`；llama.cpp `b13741-cuda13.5` 与 `b13574-vulkan`（另附早期 `b13710` 上下文测试）；Basalt `v0.11.0-ampere.4`（另附 `ampere.2` 长上下文测试）；Seppia `v0.8.6`（另附 `v0.8.5` 上下文预算测试） |
| 测试模型 | Qwen4-35B-A3B（MoE，GGUF `UD-IQ3_XXS` / `UD-IQ3_S` / `UD-IQ4_XS` 及 Strata 原生 `Compact` 包，部分带 902 MiB `mmproj-BF16`）；Muse-Glimmer-1.5-30B（稠密 GGUF `IQ3_XXS` / `IQ3_S` / `IQ4_XS` 与 Basalt 专用 `STQ` `.basalt` 包）；Flash-Next `IQ3_S` GGUF（约 78 GiB） |

**测量口径**：
- 推理请求统一走 OpenAI 兼容接口 `/v1/chat/completions` 流式输出，优先读取引擎返回的 `timings` 吞吐数据。
- 纯文本测试：先 warmup，再跑 2 轮取均值（常规矩阵每轮 128 token；同参数对比表每轮 256 token）。
- 多模态测试：预热图 + 不同图表交替提问防止 KV 缓存命中，并核验返回文本与 `prompt_tokens` 非 0，避免把“HTTP 200 但空回复”误判为成功。
- 峰值显存由后台每 1.2~1.5 秒读取一次 `nvidia-smi` 取得（含桌面少量常驻占用）。

## 二、显卡与四引擎兼容矩阵

| 引擎 | RTX 2080 Super（8GB / `sm_75`） | RTX 3080 Ti Laptop（16GB / `sm_86`） | 关键说明 |
|---|---|---|---|
| **Strata** | **原生支持**，实测 **59.97 ~ 71.04 t/s** 文本解码 | **支持**，开 MTP 文本 **132.5 ~ 152.55 t/s**、带图 **155.08 t/s** | 8GB 卡需关闭 MTP、预留 `vramReserveMib: 768`；启动器会自动携带 `sm_75` 防内核崩溃环境变量 |
| **llama.cpp** | **可运行，但需选 Vulkan 或 CUDA 12 构建**（`b13574-vulkan` 实测 20~31 t/s） | **原生支持**（`b13741-cuda13.5`），MoE 文本最高 82.61 t/s | CUDA 13.5 预编译的 PTX 高于驱动 CUDA 13.4，在 `sm_75` 上 PTX JIT 会触发 SIGABRT；选 `sm_75` 卡时一键推荐会自动切到 Vulkan 变体 |
| **Seppia** | **不支持**（预编译仅 `sm_86 / sm_89 / sm_120`），自检报 `gpu-arch-mismatch` 并自动改选兼容卡 | **支持**，`vramBudget 12gb` + MTP 纯文本 **97.14 t/s**、带图 **118.3 t/s** | 显式设置 `vramBudget`（如 `10gb`/`12gb`）比 `auto` 专家驻留更充分，实测避免预算自动收缩导致的速度折损 |
| **Basalt** | **不支持**（官方 Linux 预编译要求 `sm_80+`），一键推荐自动改选 GPU 0 | **支持**，STQ 包开 `spec=4` 纯文本 **54.5 ~ 64.85 t/s** | `.basalt` STQ 包的视觉模式只接受 `--vision dynamic`（传 `cpu` 或卡号会被拒绝） |

## 三、RTX 3080 Ti Laptop 16GB（sm_86）核心结果

### 3.1 一键推荐方案总览

| 引擎 | 推荐关键配置 | 纯文本实测 | 多模态实测 | 峰值显存 |
|---|---|---|---|---|
| **Strata** | `32k` + `kv int8` + `vramReserveMib 1536` + `mtp on` + `vision on` | **132.5 t/s**（开视觉纯文本；纯文本峰值最高 152.55 t/s） | 带图 **155.08 t/s**，读图首字 **1.50s**（原生 `.strata` 包 `vision gpu` 首字仅 **0.58s**） | **14.14 GiB**（余量约 1.8 GiB） |
| **Seppia** | `vramBudget 12gb` + `16k` + `kv int8` + `drafter mtp` + `vision dynamic` | **97.14 t/s** | 带图 **118.3 t/s**，读图首字 **0.88s** | **12.32 GiB**（余量约 3.6 GiB） |
| **llama.cpp (MoE)** | `16k` + `kv q4_0` + `fa on` + `--load-mode none` + GPU mmproj；IQ3_S 用 `--n-cpu-moe 14 --moe-cache-mib 1024`，IQ4_XS 用 `--n-cpu-moe 16` | IQ3_S **74.1 t/s**；IQ4_XS **59.9 t/s**（无视觉塔纯文本最高 **82.61 t/s**） | IQ3_S 带图 **79.7 t/s**（首字 1.28s）；IQ4_XS 带图 **68.25 t/s**（首字 1.60s） | **15.07 ~ 15.08 GiB** |
| **Basalt** | `16k` + `kv nvfp4` + `vramReserveMib 1200` + `spec 4` + `vision dynamic`（STQ 包） | **54.46 ~ 64.85 t/s**（开 `vision dynamic` 纯文本 64.85 t/s） | 带图 **49.09 t/s**，读图首字 **4.00s** | **13.84 GiB** |

### 3.2 各引擎代表性实测明细

#### Strata（GGUF 与原生包）

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 IQ3_S | context=32k, kv=int8, reserve=1536MiB, mtp=off, vision=off, np=1 | 111.5 | 1615 | 87.7 | 14.13 | 成功 |
| Qwen4 IQ3_S | context=64k, kv=int8, reserve=1536MiB, mtp=off, vision=off, np=1 | 110.63 | 1653.8 | 80.8 | 14.13 | 成功 |
| Qwen4 IQ3_S | context=128k, kv=q4_0, reserve=1536MiB, mtp=off, vision=off, np=1 | 108.56 | 1501.2 | 80.9 | 14.13 | 成功 |
| Qwen4 IQ3_S | context=32k, kv=q4_0, reserve=1024MiB, mtp=off, vision=off, np=1 | 112.22 | 1645.6 | 80.7 | 14.63 | 成功 |
| Qwen4 IQ3_S | context=32k, kv=fp16, reserve=1536MiB, mtp=off, vision=off, np=1 | 110.86 | 1604.9 | 78.8 | 14.13 | 成功 |
| Qwen4 IQ3_S | context=32k, kv=int8, reserve=1536MiB, mtp=on, vision=off, np=1 | 152.55 | 1622.5 | 261.0 | 14.14 | 成功 |

**多模态：**

| 模型 | 关键参数 | 图像 TTFT | 带图解码 (t/s) | 开视觉纯文本 (t/s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 IQ3_S | context=32k, kv=int8, reserve=1536MiB, mtp=off, vision=on, np=1 | 1.47 s | 116.15 | 103.04 | 14.13 | 成功（读图已核验） |
| Qwen4 Compact 原生包 (.strata) | context=32k, kv=int8, reserve=1536MiB, mtp=off, vision=gpu, np=1 | 0.58 s | 99.43 | 92.14 | 13.01 | 成功（读图已核验） |
| Qwen4 Compact 原生包 (.strata) | context=32k, kv=int8, reserve=1536MiB, mtp=off, vision=cpu, np=1 | 4.64 s | 100.59 | 96.35 | 11.79 | 成功（读图已核验） |
| Qwen4 IQ3_S | context=32k, kv=int8, reserve=1536MiB, mtp=on, vision=on, np=1 | 1.50 s | 155.08 | 132.5 | 14.14 | 成功（读图已核验） |

#### llama.cpp（CUDA 13.5）

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 10 --load-mode none | 49.46 | 887.7 | 8.3 | 14.24 | 成功 |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 8 --load-mode none | 52.53 | 990.8 | 6.2 | 14.93 | 成功 |
| Qwen4 IQ3_S | ctx=32k, KV=q4_0, FA=on, np=1, --n-cpu-moe 10 --load-mode none | 54.34 | 921 | 6.2 | 14.35 | 成功 |
| Qwen4 IQ3_S | ctx=16k, KV=q8_0, FA=on, np=1, --n-cpu-moe 10 --load-mode none | 53.93 | 919 | 6.2 | 14.33 | 成功 |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=2, --n-cpu-moe 10 --load-mode none | 54.01 | 890.5 | 6.2 | 14.29 | 成功 |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 12 --moe-cache-mib 1024 | 69.97 | 808.4 | 6.2 | 14.55 | 成功 |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 10 --moe-cache-mib 1024 --load-mode none | 81.33 | 1029.9 | 8.3 | 15.23 | 成功 |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 12 --moe-cache-mib 1536 --load-mode none | 82.61 | 1011.2 | 8.1 | 15.04 | 成功 |

**多模态（含 GPU/CPU 视觉编码与显存红线对照）：**

| 模型 | 关键参数 | 图像 TTFT | 带图解码 (t/s) | 开视觉纯文本 (t/s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 10 --load-mode none, 视觉GPU | 1.26 s | 47.69 | 51.69 | 15.46 | 成功（读图已核验） |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 10 --load-mode none, 视觉CPU | 11.28 s | 52.27 | 53.73 | 14.32 | 成功（读图已核验） |
| Muse IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, (默认参数), 视觉CPU | 75.40 s | 28.34 | 28.28 | 12.06 | 成功（读图已核验） |
| Qwen4 IQ4_XS | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 16 --load-mode none, 视觉GPU | 1.76 s | 52.3 | 52.46 | 14.05 | 成功（读图已核验） |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 10 --moe-cache-mib 512 --load-mode none, 视觉GPU | 0.20 s | - | 73.13 | 15.59 | 假成功（显存贴边，prompt_tokens=0 空回复） |
| Qwen4 IQ3_S | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 14 --moe-cache-mib 1024 --load-mode none, 视觉GPU | 1.28 s | 79.7 | 74.1 | 15.08 | 成功（读图已核验） |
| Qwen4 IQ4_XS | ctx=16k, KV=q4_0, FA=on, np=1, --n-cpu-moe 16 --moe-cache-mib 1024 --load-mode none, 视觉GPU | 1.60 s | 68.25 | 59.86 | 15.07 | 成功（读图已核验） |

> **多模态显存红线**：llama.cpp 在峰值显存达到约 `15.54~15.59 GiB` 时会出现“HTTP 200 但 `prompt_tokens=0` 空回复”的假成功。开启 GPU 视觉塔后务必把峰值控制在 **≤15.1 GiB**（例如 Qwen4 IQ3_S 用 `ncm14 mc1024`、IQ4_XS 用 `ncm16 mc1024`），CSV 中已如实保留被判定为假成功的边界样本供参考。

#### Seppia

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 IQ3_S | ctx=8k, kv=int8, vramBudget=auto, drafter=none, vision=off, embedHost=auto | 101.98 | 1973.5 | 54.3 | 15.41 | 成功 |
| Qwen4 IQ3_S | ctx=8k, kv=int8, vramBudget=12gb, drafter=none, vision=off, embedHost=auto | 92.41 | 1307.5 | 32.3 | 12.32 | 成功 |
| Qwen4 IQ3_S | ctx=8k, kv=int8, vramBudget=13gb, drafter=none, vision=off, embedHost=auto | 96.13 | 1456.8 | 20.3 | 13.32 | 成功 |
| Qwen4 IQ3_S | ctx=8k, kv=int8, vramBudget=12gb, drafter=auto, vision=off, embedHost=auto | 92.27 | 1096.4 | 26.3 | 12.33 | 成功 |
| Qwen4 IQ3_S | ctx=8k, kv=int8, vramBudget=12gb, drafter=mtp, vision=off, embedHost=auto | 100.98 | 1152 | 26.3 | 12.33 | 成功 |
| Qwen4 IQ3_S | ctx=16k, kv=int8, vramBudget=12gb, drafter=none, vision=off, embedHost=auto | 91.02 | 1307.3 | 20.3 | 12.32 | 成功 |
| Qwen4 IQ3_S | ctx=32k, kv=int8, vramBudget=12gb, drafter=none, vision=off, embedHost=auto | 90.66 | 1335 | 20.3 | 12.32 | 成功 |
| Qwen4 IQ3_S | ctx=16k, kv=fp8, vramBudget=12gb, drafter=none, vision=off, embedHost=auto | 91.57 | 1362.7 | 20.3 | 12.32 | 成功 |
| Qwen4 IQ3_S | ctx=16k, kv=seal2, vramBudget=12gb, drafter=none, vision=off, embedHost=auto | 90.31 | 1343.7 | 20.3 | 12.32 | 成功 |
| Qwen4 IQ4_XS | ctx=8k, kv=int8, vramBudget=12gb, drafter=none, vision=off, embedHost=auto | 83.06 | 1109.3 | 22.3 | 12.32 | 成功 |
| Qwen4 UD-IQ4_XS | ctx=128k, kv=int8, vramBudget=10gb | 60.96 | — | 55.07 | 11.04 | 成功（显存专家 16/40 层；vramBudget=auto 仅约 25 t/s） |

**多模态：**

| 模型 | 关键参数 | 图像 TTFT | 带图解码 (t/s) | 开视觉纯文本 (t/s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 IQ3_S | ctx=8k, kv=int8, vramBudget=12gb, drafter=none, vision=on, embedHost=auto | 0.79 s | 95.97 | 81.34 | 12.32 | 成功（读图已核验） |
| Qwen4 IQ3_S | ctx=16k, kv=int8, vramBudget=12gb, drafter=none, vision=dynamic, embedHost=auto | 0.77 s | 97.13 | 88.45 | 12.32 | 成功（读图已核验） |
| Qwen4 IQ3_S | ctx=16k, kv=int8, vramBudget=12gb, drafter=mtp, vision=dynamic, embedHost=auto | 0.88 s | 118.3 | 97.14 | 12.32 | 成功（读图已核验） |

#### Basalt（Muse STQ `.basalt` 包）

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Muse STQ (.basalt) | maxContext=8192, kv=nvfp4, reserve=1200MiB, spec='4', vision=off, maxRunning=1 | 56.26 | 485.1 | 6.3 | 13.83 | 成功 |
| Muse STQ (.basalt) | maxContext=8192, kv=nvfp4, reserve=768MiB, spec='4', vision=off, maxRunning=1 | 62.24 | 485.1 | 6.2 | 13.84 | 成功 |
| Muse STQ (.basalt) | maxContext=16384, kv=nvfp4, reserve=1200MiB, spec='2', vision=off, maxRunning=1 | 46.06 | 474.8 | 6.3 | 13.83 | 成功 |
| Muse STQ (.basalt) | maxContext=65536, kv=nvfp4, reserve=1200MiB, spec='', vision=off, maxRunning=1 | 32.38 | 478.1 | 6.3 | 11.78 | 成功 |
| Muse STQ (.basalt) | maxContext=16384, kv=nvfp4, reserve=1600MiB, spec='', vision=off, maxRunning=1 | 32.31 | 476.4 | 6.2 | 11.78 | 成功 |
| Muse STQ (.basalt) | maxContext=16384, kv=nvfp4, reserve=1200MiB, spec='', vision=off, maxRunning=2 | 32.39 | 476.2 | 8.2 | 12.1 | 成功 |
| Muse STQ (.basalt) | maxContext=16384, kv=nvfp4, reserve=1200MiB, spec='4', vision=off, maxRunning=1 | 54.46 | 484.5 | 10.2 | 13.84 | 成功 |

**多模态（STQ 仅支持 `vision=dynamic`）：**

| 模型 | 关键参数 | 图像 TTFT | 带图解码 (t/s) | 开视觉纯文本 (t/s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Muse STQ (.basalt) | maxContext=16384, kv=nvfp4, reserve=1200MiB, spec='4', vision=dynamic, maxRunning=1 | 4.00 s | 49.09 | 64.85 | 13.84 | 成功（读图已核验） |

**长上下文（`ampere.2` 补充测试）：**

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Muse STQ (.basalt) | ctx=8K, kv=int8, spec=16 | 116.4 | — | 14.07 | — | 成功（代码 116.4 / 中文 47.8 t/s，TTFT 1.17s） |
| Muse STQ (.basalt) | ctx=64K, kv=int8, spec=16 | 103.9 | — | 14.03 | — | 成功（代码 103.9 / 中文 53.9 t/s） |
| Muse STQ (.basalt) | ctx=128K, kv=nvfp4, spec=16 | 106.7 | — | 16.04 | — | 成功（代码 106.7 / 中文 44.9 t/s） |
| Muse STQ (.basalt) | ctx=256K, kv=nvfp4, spec=0 | 28.3 | — | 17.4 | — | 成功（代码 28.3 / 中文 28.2 t/s，保留 256K 关 spec） |
| Muse STQ (.basalt) | ctx=1M, kv=zha, spec=off | 27.8 | — | 14.05 | — | 成功（代码 27.8 / 中文 28.3 t/s，KV 叶子驻留内存） |

## 四、RTX 2080 Super 8GB（sm_75）核心结果

8GB 显存无法常驻 27~30 GiB 的 MoE 全部权重，大量专家依赖系统内存与 PCIe 调度。**Strata 凭借形状引擎与专家缓存调度在 PCIe 链路上效率最高（60~71 t/s），比 llama.cpp Vulkan（20~31 t/s）快约 2~2.5 倍。**

### 4.1 一键推荐方案

| 场景 | 引擎与推荐参数 | 实测性能 | 峰值显存 |
|---|---|---|---|
| **MoE 首选（GGUF）** | **Strata**：`32k` + `kv int8` + `vramReserveMib 768` + `mtp off`（`drafting` 保持 `auto`） | UD-IQ4_XS **67.57 t/s**（最高 71.04 t/s，预填 870~926 t/s）；UD-IQ3_XXS **60.13 t/s**（`r1024`） | **6.58 ~ 6.82 GiB**（余量近 1 GiB） |
| **Strata 开启视觉** | UD-IQ3_S GGUF（同目录带 mmproj），`32k int8 r768` + 手动 `vision on` | 纯文本 **59.97 t/s**（几乎无损失），读图首字 **1.74s**，带图解码 **81.4 t/s** | **6.83 GiB** |
| **llama.cpp MoE（<29.2 GiB）** | 后端切 **Vulkan `b13574`**：`16k` + `-ngl 99` + KV `q4_0` + `fa on` + `threads 20` + `--n-cpu-moe 32 --moe-cache-mib 1024 --load-mode none` | **30.65 t/s**（预填 399 t/s；对比无缓存基线 20.15 t/s 提速约 **52%**） | **6.60 GiB** |
| **llama.cpp MoE（≥29.2 GiB）** | Vulkan：`16k` + `threads 20` + `--n-cpu-moe 29 --load-mode none`（**不加 moe-cache**） | **28.48 t/s** | **7.13 GiB** |
| **llama.cpp 多模态** | Vulkan：`8k` + GPU mmproj（`mmprojOffload: true`）+ `--n-cpu-moe 32`（不加 moe-cache） | 读图首字 **3.19s**、带图解码 **24.16 t/s**、纯文本 **24.76 t/s** | **7.39 GiB** |

### 4.2 Strata 在 2080S 上的代表性实测

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 UD-IQ3_XXS | 32k, kv=q4_0, r=1024, mtp=off | 58.94 | 979 | 147.1 | 6.57 | 成功 |
| Qwen4 UD-IQ3_XXS | 32k, kv=int8, r=1024, mtp=off | 60.13 | 1006.5 | 141.0 | 6.58 | 成功 |
| Qwen4 UD-IQ3_XXS | 32k, kv=int8, r=768, mtp=off | 58.84 | 1044.7 | 133.0 | 6.82 | 成功 |
| Qwen4 UD-IQ3_XXS | 32k, kv=int8, r=640, mtp=off | 61.22 | 1007 | 138.4 | 7.6 | 成功 |
| Qwen4 UD-IQ3_XXS | 16k, kv=q4_0, r=1024, mtp=on | 59.05 | 901.4 | 277.1 | 6.59 | 成功 |
| Qwen4 UD-IQ4_XS | 32k, kv=int8, r=1024, mtp=off | 63.24 | 856.5 | 191.9 | 6.57 | 成功 |
| Qwen4 UD-IQ4_XS | 32k, kv=int8, r=768, mtp=off, draft=off | 65.69 | 872.7 | 149.7 | 6.82 | 成功 |
| Qwen4 UD-IQ4_XS | 32k, kv=int8, r=768, mtp=off | 71.04 | 870 | 198.1 | 6.82 | 成功 |
| Qwen4 UD-IQ3_S | 32k, kv=int8, r=768, mtp=off | - | - | - | 6.91 | 失败：首次预设转换后加载退出（原参数重试可通过） |
| 原生包 Compact | 16k, kv=int8, r=1024, mtp=off | 45.25 | 879.3 | 89.2 | 6.61 | 成功 |

**多模态（原生 `.strata` Compact 包与 GGUF）：**

| 模型 | 关键参数 | 图像 TTFT | 带图解码 (t/s) | 开视觉纯文本 (t/s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| 原生包 Compact | 16k, kv=int8, r=1024, mtp=off, vis=gpu | 1.13s | 40.36 | 29.73 | 6.62 | 成功（读图已核验） |
| 原生包 Compact | 16k, kv=int8, r=1024, mtp=on, vis=gpu | 1.14s | 39.98 | 31.02 | 6.62 | 成功（读图已核验） |
| Qwen4 UD-IQ3_S | 32k, kv=int8, r=768, mtp=off, vis=on | 1.74s | 81.4 | 59.97 | 6.83 | 成功（读图已核验） |

### 4.3 llama.cpp Vulkan（b13574）在 2080S 上的代表性实测

| 模型 | 关键参数 | 解码 (t/s) | 预填 (t/s) | 加载 (s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 UD-IQ3_XXS | 8192, --n-cpu-moe 28 --load-mode none, kv=q4_0 | 20.15 | 398.8 | 12.3 | 7.04 | 成功 |
| Qwen4 UD-IQ3_XXS | 16384, --n-cpu-moe 32 --moe-cache-mib 1024 --load-mode none, -t 20, kv=q4_0 | 30.65 | 399.1 | 12.3 | 6.6 | 成功 |
| Qwen4 UD-IQ3_XXS | 16384, --n-cpu-moe 30 --moe-cache-mib 1024 --load-mode none, -t 20, kv=q4_0 | 31.45 | 412.9 | 14.3 | 7.42 | 成功 |
| Qwen4 UD-IQ3_XXS | 16384, --n-cpu-moe 28 --moe-cache-mib 512 --load-mode none, -t 20, kv=q4_0 | 28.4 | 356 | 12.3 | 7.61 | 成功 |
| Qwen4 UD-IQ4_XS | 16384, --n-cpu-moe 29 --load-mode none, kv=q4_0 | 28.48 | 359.5 | 12.3 | 7.13 | 成功 |
| Qwen4 UD-IQ4_XS | 16384, --n-cpu-moe 28 --load-mode none, -t 20, kv=q4_0 | 28.93 | 381.6 | 26.3 | 7.56 | 成功 |
| Qwen4 UD-IQ4_XS | 16384, --n-cpu-moe 32 --moe-cache-mib 256 --load-mode none, -t 20, kv=q4_0 | 19.87 | 332.6 | 42.3 | 6.19 | 成功 |

**多模态（视觉编码器放 GPU vs 放 CPU 对比）：**

| 模型 | 关键参数 | 图像 TTFT | 带图解码 (t/s) | 开视觉纯文本 (t/s) | 峰值显存 (GiB) | 结果 |
|---|---|---:|---:|---:|---:|---|
| Qwen4 UD-IQ3_S | 16384, --n-cpu-moe 32 --load-mode none, -t 20, kv=q4_0, vis=auto | 3.19s | 24.16 | 24.76 | 7.39 | 成功（读图已核验） |
| Qwen4 UD-IQ3_S | 8192, --n-cpu-moe 32 --load-mode none, kv=q4_0, vis=auto | 3.23s | 21.6 | 21.13 | 6.46 | 成功（读图已核验） |
| Qwen4 UD-IQ3_S | 8192, --n-cpu-moe 28 --load-mode none, kv=q4_0, vis=auto, mmproj=CPU | 15.53s | 23.8 | 24.19 | 7.05 | 成功（读图已核验） |

> **视觉编码器必须放 GPU**：在 2080S 上 Qwen4 视觉塔放 GPU 首字约 **3.2s**，放 CPU（`mmprojOffload: false`）首字暴涨到 **15.53s**（慢近 5 倍）。
> **专家卸载下限与缓存协同**：8GB 卡不开 moe-cache 时 `ncm 24 / 26` 会直接报 `ErrorOutOfDeviceMemory` 加载失败；`--moe-cache-mib` 对量化档位敏感（IQ3_XXS 配 `mc1024` 可提速，而 IQ4_XS 配 `mc256` 反而从 27 t/s 跌到 19.87 t/s）。线程数 `t=20`（24 线程平台留出 4 线程给系统）明显优于默认 8~12 线程。

## 五、通用调参与使用建议（基于实测）

1. **引擎选型**：
   - 16GB（`sm_86`）追求极限吞吐选 **Strata（`mtp on`）**；追求显存余量与多模态响应速度选 **Seppia（`vramBudget 12gb` + `drafter mtp`）**；要模型生态兼容与 512K 长上下文选 **llama.cpp**；有 `.basalt` STQ 包且需超长上下文（256K~1M）选 **Basalt**。
   - 8GB `sm_75`（如 2080S）首选 **Strata（`mtp off` + `r768`）**；llama.cpp 务必切 **Vulkan / CUDA12** 二进制，避免 CUDA 13.5 PTX 版本高于驱动导致启动崩溃。
2. **KV 量化与 Flash Attention**：在 llama.cpp 中对 V cache 使用 `q8_0` / `q4_0` 等量化格式时必须开启 `fa`（Flash Attention），否则引擎直接退出。本启动器的一键自检已包含该校验与自动开启修复。
3. **多模态参数对齐**：Basalt `.basalt` STQ 包视觉只传 `--vision dynamic`；Strata GGUF 需确认同目录存在 `mmproj` 再开视觉（无 mmproj 强开视觉虽显示启动就绪，但读图会返回 HTTP 400，自检已能识别并提示关闭视觉或关联 mmproj）。
4. **超长上下文取舍**：256K 档位下 Strata `Compact`（~86 t/s）速度最高；Basalt 在 16GB 下跑 256K 建议 `kv=nvfp4` 并关闭草稿 `spec=0`（~28 t/s），或降到 128K 开 `spec=16` 恢复到 **106.7 t/s**；Basalt `kv=zha` 配合 KV 叶子驻留系统内存可在 14 秒级启动 1M 上下文（~28 t/s），适合大文档通读检索。
5. **混插显卡注意**：多卡混插（如 `sm_86` + `sm_75`）时，启动器 Vulkan 后端会同时设置 `GGML_VK_VISIBLE_DEVICES` 与 `CUDA_VISIBLE_DEVICES` 避免选卡漂移；Basalt 与 Seppia 误选不支持的 `sm_75` 卡时，一键推荐与自检会自动改选兼容显卡。

---

## 附：完整清洗数据文件

- [`benchmarks/rtx3080ti-laptop-16gb.csv`](./benchmarks/rtx3080ti-laptop-16gb.csv)：RTX 3080 Ti Laptop 16GB 上四引擎全部清洗后测速记录（94 条，含文本、多模态与长上下文用例）。
- [`benchmarks/rtx2080super-8gb.csv`](./benchmarks/rtx2080super-8gb.csv)：RTX 2080 Super 8GB 上 Strata 与 llama.cpp Vulkan 全部清洗后测速记录（69 条，含成功、失败及显存贴边边界样本）。
