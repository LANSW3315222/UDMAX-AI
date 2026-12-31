'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { getHardware, runCmd } = require('./hardware');
const { downloadFile, fetchJson, buildProxiedGithubUrl, sha256File } = require('./download');

const REPO = 'sfumato-ai/seppia';
const WINDOWS_VERSION_PROFILES = [
  { id: 'win11-24h2', name: 'Windows 11 24H2+', build: 26100, note: '推荐，驱动与虚拟内存支持最佳' },
  { id: 'win11-23h2', name: 'Windows 11 23H2', build: 22631, note: '官方支持' },
  { id: 'win10-22h2', name: 'Windows 10 22H2 (19045)', build: 19045, note: '当前广泛使用的稳定版本' },
  { id: 'win10-old', name: 'Windows 10 早期版本 (<19045)', build: 10240, note: '不推荐，建议升级系统' }
];
const UBUNTU_VERSION_PROFILES = [
  { id: '24.04', name: 'Ubuntu 24.04 LTS (Noble Numbat)', note: '推荐，内核 6.8+ 默认大页与 io_uring 支持完善' },
  { id: '22.04', name: 'Ubuntu 22.04 LTS (Jammy Jellyfish)', note: '经典稳定版，内核 5.15+，建议升级 HWE 内核' }
];

class EnvManager {
  constructor(configStore, emit) {
    this.store = configStore;
    this.emit = emit || (() => {});
    this.activeJob = null;
    this.cancelController = null;
  }

  log(step, message) {
    this.emit('deploy-log', { step, message: `[${new Date().toLocaleTimeString()}] ${message}` });
  }

  progress(stepIndex, totalSteps, stepTitle, percent = 0, detail = '') {
    this.emit('deploy-progress', { stepIndex, totalSteps, stepTitle, percent, detail, running: true });
  }

  getInstallPaths() {
    const cfg = this.store.get();
    const dir = cfg.engine.installDir;
    const binName = process.platform === 'win32' ? 'seppia.exe' : 'seppia';
    return {
      installDir: dir,
      binDir: path.join(dir, 'bin'),
      exe: path.join(dir, 'bin', binName),
      customExe: cfg.engine.binaryPath || ''
    };
  }

  getBinaryPath() {
    const p = this.getInstallPaths();
    if (p.customExe && fs.existsSync(p.customExe)) return p.customExe;
    if (fs.existsSync(p.exe)) return p.exe;
    // fallback search directly under installDir
    const binName = process.platform === 'win32' ? 'seppia.exe' : 'seppia';
    const flat = path.join(p.installDir, binName);
    if (fs.existsSync(flat)) return flat;
    return '';
  }

  async status(hw) {
    const cfg = this.store.get();
    const paths = this.getInstallPaths();
    const exe = this.getBinaryPath();
    let version = '';
    let helpOk = false;
    let doctorText = '';
    let doctorJson = null;

    if (exe) {
      const [vRes, hRes] = await Promise.all([
        runCmd(exe, ['--version'], { timeout: 12000 }),
        runCmd(exe, ['--help'], { timeout: 12000 })
      ]);
      version = (vRes.stdout || vRes.stderr || '').trim().split('\n')[0] || '';
      helpOk = hRes.ok || vRes.ok;
      if (!hw) hw = this._lastHw || null;
      if (hw) this._lastHw = hw;
    }

    const sysProfile = cfg.systemVersion.windowsProfile === 'auto'
      ? 'auto'
      : cfg.systemVersion.windowsProfile;
    const matchedProfile = WINDOWS_VERSION_PROFILES.find(p => p.id === sysProfile);

    return {
      installed: Boolean(exe && helpOk),
      exe,
      version,
      installDir: paths.installDir,
      helpOk,
      doctorJson,
      doctorText,
      binaryExists: Boolean(exe),
      cudaVariant: cfg.engine.cudaVariant,
      engineVersion: cfg.engine.version,
      windowsProfiles: WINDOWS_VERSION_PROFILES,
      ubuntuProfiles: UBUNTU_VERSION_PROFILES,
      activeWindowsProfile: sysProfile,
      windowsProfileNote: matchedProfile ? matchedProfile.note : '自动跟随本机检测到的 Windows 版本',
      ubuntuVersion: cfg.systemVersion.ubuntuVersion,
      ubuntuMode: cfg.systemVersion.ubuntuMode,
      wsl: hw ? hw.wsl : { available: false, distros: [] },
      activeJob: this.activeJob ? { kind: this.activeJob.kind, title: this.activeJob.title } : null
    };
  }

  resolveCudaVariant(hw) {
    const cfg = this.store.get();
    const v = cfg.engine.cudaVariant;
    if (v === 'cu134' || v === 'cu128') return v;
    return (hw && hw.recommendedCuda) || 'cu128';
  }

  async deployOnline() {
    if (this.activeJob) throw new Error('已有部署任务正在进行中');
    const cfg = this.store.get();
    const targetOs = cfg.targetOs;
    const controller = new AbortController();
    this.cancelController = controller;
    this.activeJob = { kind: 'online', title: targetOs === 'windows' ? '在线一键部署 Windows 引擎环境' : '部署 Ubuntu 引擎环境' };
    this.runOnlineJob(controller.signal).catch(err => {
      this.emit('deploy-finished', { ok: false, error: err.message });
    }).finally(() => {
      this.activeJob = null;
      this.cancelController = null;
    });
    return { started: true };
  }

  async runOnlineJob(signal) {
    const steps = ['环境预检', '解析发行版本', '下载预编译包', '解压安装', '校验与注册'];
    try {
      this.emit('deploy-started', { title: this.activeJob.title, steps });
      this.progress(0, 5, '环境预检', 5, '正在采集硬件与驱动信息...');
      this.log(0, '开始环境预检...');
      const hw = await getHardware(this.store.get());
      if (process.platform !== 'win32') throw new Error('当前仅支持在 Windows 本机执行一键部署');

      const arch = process.env.PROCESSOR_ARCHITEW6432 || process.env.ARCH || 'AMD64';
      this.log(0, `系统架构: ${arch}，OS Build: ${hw.os.build} (${hw.os.caption})`);
      if (hw.os.build && hw.os.build < 19045) {
        this.log(0, '警告: 当前 Windows 构建版本低于 19045，可能存在兼容性问题。');
      }

      const cudaVariant = this.resolveCudaVariant(hw);
      this.log(0, `驱动 CUDA 版本: ${hw.driverCuda || '未检测到 nvidia-smi'}，选定引擎包变体: ${cudaVariant}`);
      if (!hw.driverCuda) {
        throw new Error('未检测到 NVIDIA 驱动 (nvidia-smi 不可用)。请先安装 NVIDIA 显卡驱动后再部署。');
      }
      if (!hw.gpus.length) {
        throw new Error('未检测到 NVIDIA GPU。seppia 为 CUDA 推理引擎，需要支持的 NVIDIA 显卡。');
      }
      const supported = hw.gpus.filter(g => g.support === 'supported');
      if (!supported.length) {
        throw new Error('当前所有 NVIDIA GPU 均为不支持的架构（如 sm_75 Turing）。官方预编译包要求 sm_86/sm_89/sm_120。');
      }
      if (supported.length < hw.gpus.length) {
        this.log(0, '注意: 部分显卡架构不受官方支持，启动模型时会自动指定受支持显卡的设备序号。');
      }

      const cfg = this.store.get();
      if (hw.disk.installFreeGiB > 0 && hw.disk.installFreeGiB < 3) {
        throw new Error(`安装目录所在磁盘剩余空间不足 (${hw.disk.installFreeGiB} GiB < 3 GiB)`);
      }
      this.progress(1, 5, '解析发行版本', 10, '正在查询 GitHub 最新 Release...');

      // Resolve release asset URL & size & sha256
      let tag = cfg.engine.version || 'latest';
      let downloadUrl = '';
      let assetName = `seppia-windows-x86_64-${cudaVariant}.zip`;
      let expectedSize = 0;
      let expectedSha = '';

      if (tag === 'latest') {
        const apiUrl = `https://api.github.com/repos/${REPO}/releases/latest`;
        const res = await fetchJson(apiUrl, cfg);
        if (res.ok && res.data) {
          tag = res.data.tag_name || 'latest';
          const asset = (res.data.assets || []).find(a => a.name === assetName);
          if (asset) {
            downloadUrl = asset.browser_download_url;
            expectedSize = asset.size || 0;
          }
          this.log(1, `最新版本: ${tag}`);
        } else {
          this.log(1, `GitHub API 查询受限 (${res.error || ''})，使用固定 latest 下载链接。`);
        }
      }
      if (!downloadUrl) {
        const cleanTag = tag.startsWith('v') || tag === 'latest' ? tag : `v${tag}`;
        downloadUrl = `https://github.com/${REPO}/releases/${tag === 'latest' ? 'latest/download' : 'download/' + cleanTag}/${assetName}`;
      }
      const realUrl = buildProxiedGithubUrl(downloadUrl, cfg.network.githubMirror);
      this.log(2, `下载地址: ${realUrl}`);

      // SHA256SUMS for integrity check
      try {
        const sumsTag = tag === 'latest' ? (await this.latestTagSafe()) : tag;
        if (sumsTag && sumsTag !== 'latest') {
          const sumsUrl = buildProxiedGithubUrl(`https://github.com/${REPO}/releases/download/${sumsTag}/SHA256SUMS.txt`, cfg.network.githubMirror);
          const tmpSums = path.join(os.tmpdir(), `seppia-sha256-${Date.now()}.txt`);
          const sdl = await downloadFile({ url: sumsUrl, dest: tmpSums, config: cfg, signal });
          if (sdl.ok) {
            const text = fs.readFileSync(tmpSums, 'utf8');
            const line = text.split(/\r?\n/).find(l => l.includes(assetName));
            if (line) expectedSha = line.trim().split(/\s+/)[0];
            try { fs.unlinkSync(tmpSums); } catch (_) {}
            if (expectedSha) this.log(2, `已获取官方 SHA-256 校验值: ${expectedSha.slice(0, 16)}...`);
          }
        }
      } catch (_) {}

      const installDir = cfg.engine.installDir;
      const tmpDir = path.join(os.tmpdir(), `seppia-install-${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      const archive = path.join(tmpDir, assetName);

      this.progress(2, 5, '下载预编译包', 15, `${assetName} 开始下载...`);
      const dl = await downloadFile({
        url: realUrl,
        dest: archive,
        expectedSize,
        expectedSha256: expectedSha,
        config: cfg,
        signal,
        label: assetName,
        onProgress: (p) => {
          const pct = 15 + Math.round(p.percent * 0.55);
          const sizeStr = `${(p.receivedBytes / 1048576).toFixed(1)} / ${p.totalBytes ? (p.totalBytes / 1048576).toFixed(0) : '?'} MB`;
          this.progress(2, 5, '下载预编译包', pct, `${sizeStr} · ${p.speedMBs} MB/s`);
        }
      });
      if (!dl.ok) throw new Error(dl.error || '下载失败');
      this.log(2, `下载完成: ${(dl.bytes / 1048576).toFixed(1)} MB`);

      this.progress(3, 5, '解压安装', 74, '正在解压到 ' + installDir);
      fs.mkdirSync(installDir, { recursive: true });
      const oldExe = path.join(installDir, 'bin', 'seppia.exe');
      if (fs.existsSync(oldExe)) {
        try { fs.unlinkSync(oldExe); } catch (_) {}
      }
      const tarRes = await runCmd('tar.exe', ['-xf', archive, '-C', installDir], { timeout: 300000 });
      if (!tarRes.ok) {
        this.log(3, 'tar.exe 解压失败，改用 PowerShell Expand-Archive...');
        const ps = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${installDir.replace(/'/g, "''")}' -Force`], { timeout: 300000 });
        if (!ps.ok) throw new Error('解压失败: ' + ps.stderr);
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}

      const finalExe = path.join(installDir, 'bin', 'seppia.exe');
      if (!fs.existsSync(finalExe)) {
        throw new Error(`解压后未找到 ${finalExe}，请确认压缩包结构。`);
      }

      this.progress(4, 5, '校验与注册', 88, '正在运行 --help 自检...');
      const helpRes = await runCmd(finalExe, ['--help'], { timeout: 30000 });
      if (!helpRes.ok) {
        throw new Error(`seppia.exe --help 自检失败 (exit ${helpRes.code}): ${helpRes.stderr || helpRes.stdout}`);
      }
      const verRes = await runCmd(finalExe, ['--version'], { timeout: 15000 });
      this.log(4, `引擎自检通过: ${(verRes.stdout || '').trim()}`);

      // Add bin to User PATH if not present
      const binDir = path.join(installDir, 'bin');
      const psAdd = `& { $bin = '${binDir.replace(/'/g, "''")}'; $u = [Environment]::GetEnvironmentVariable('Path','User'); $arr = @($u -split ';' | Where-Object { $_ }); if (-not ($arr | Where-Object { $_.TrimEnd('\\') -ieq $bin.TrimEnd('\\') })) { [Environment]::SetEnvironmentVariable('Path', ($arr + $bin) -join ';', 'User'); Write-Output 'PATH_UPDATED' } else { Write-Output 'PATH_EXISTS' } }`;
      await runCmd('powershell.exe', ['-NoProfile', '-Command', psAdd], { timeout: 15000 });

      this.progress(4, 5, '运行 doctor 环境检查', 95, '正在检查 CUDA 设备与缓存...');
      const docRes = await runCmd(finalExe, ['doctor'], { timeout: 60000 });
      this.log(4, (docRes.stdout || docRes.stderr || '').trim());

      this.emit('deploy-progress', { stepIndex: 4, totalSteps: 5, stepTitle: '部署完成', percent: 100, detail: `seppia 已安装至 ${finalExe}`, running: false });
      this.emit('deploy-finished', { ok: true, message: `seppia 部署成功 (${cudaVariant})`, exe: finalExe });
    } catch (err) {
      const cancelled = signal.aborted;
      this.log(-1, cancelled ? '部署已取消' : ('部署失败: ' + err.message));
      this.emit('deploy-finished', { ok: false, cancelled, error: cancelled ? '已取消部署' : err.message });
    }
  }

  async latestTagSafe() {
    const res = await fetchJson(`https://api.github.com/repos/${REPO}/releases/latest`, this.store.get());
    return res.ok && res.data ? res.data.tag_name : '';
  }

  async importLocalZip(zipPath) {
    const cfg = this.store.get();
    const installDir = cfg.engine.installDir;
    if (!fs.existsSync(zipPath)) throw new Error('文件不存在: ' + zipPath);
    fs.mkdirSync(installDir, { recursive: true });
    const tarRes = await runCmd('tar.exe', ['-xf', zipPath, '-C', installDir], { timeout: 300000 });
    if (!tarRes.ok) {
      const ps = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${installDir.replace(/'/g, "''")}' -Force`], { timeout: 300000 });
      if (!ps.ok) throw new Error('解压失败: ' + ps.stderr);
    }
    const exe = path.join(installDir, 'bin', 'seppia.exe');
    if (!fs.existsSync(exe)) throw new Error('导入包中未找到 bin/seppia.exe');
    const check = await runCmd(exe, ['--help'], { timeout: 30000 });
    if (!check.ok) throw new Error('seppia.exe 自检失败: ' + check.stderr);
    return { ok: true, exe };
  }

  async runDoctor(modelPath) {
    const exe = this.getBinaryPath();
    if (!exe) throw new Error('尚未安装 seppia，请先部署环境或指定二进制路径。');
    const args = ['doctor'];
    if (modelPath) args.push(modelPath);
    const res = await runCmd(exe, args, { timeout: 60000 });
    return { ok: res.ok, code: res.code, output: (res.stdout + '\n' + res.stderr).trim() };
  }

  async planMemory(modelPath, extraArgs = []) {
    const exe = this.getBinaryPath();
    if (!exe) throw new Error('尚未安装 seppia。');
    const args = ['plan'];
    if (modelPath) args.push(modelPath);
    args.push(...extraArgs);
    const res = await runCmd(exe, args, { timeout: 60000 });
    return { ok: res.ok, code: res.code, output: (res.stdout + '\n' + res.stderr).trim() };
  }

  buildUbuntuScript() {
    const cfg = this.store.get();
    const cudaVariant = cfg.engine.cudaVariant === 'auto' ? 'auto' : cfg.engine.cudaVariant;
    const lines = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `# Target: Ubuntu ${cfg.systemVersion.ubuntuVersion} (${cfg.systemVersion.ubuntuMode === 'wsl2' ? 'WSL2' : '原生 Linux'})`,
      'command -v nvidia-smi >/dev/null 2>&1 || { echo "未找到 nvidia-smi，请先安装 NVIDIA 驱动"; exit 1; }',
      `export SEPPIA_INSTALL_DIR="$HOME/.local"`
    ];
    if (cudaVariant !== 'auto') lines.push(`export SEPPIA_CUDA="${cudaVariant}"`);
    if (cfg.engine.version && cfg.engine.version !== 'latest') lines.push(`export SEPPIA_VERSION="${cfg.engine.version}"`);
    const rawBase = cfg.network.githubMirror
      ? cfg.network.githubMirror.replace(/\/$/, '') + '/https://raw.githubusercontent.com'
      : 'https://raw.githubusercontent.com';
    lines.push(`curl -fsSL "${rawBase}/sfumato-ai/seppia/main/install.sh" | sh`);
    lines.push(`echo "安装完成，尝试启动检查: $SEPPIA_INSTALL_DIR/bin/seppia doctor"`);
    lines.push(`"$SEPPIA_INSTALL_DIR/bin/seppia" doctor`);
    return lines.join('\n');
  }

  async installWslUbuntu(distroName = '') {
    const cfg = this.store.get();
    const distro = distroName || (cfg.systemVersion.ubuntuVersion === '22.04' ? 'Ubuntu-22.04' : 'Ubuntu-24.04');
    return new Promise((resolve) => {
      const ps = spawnElevatedPowershell(`wsl --install -d ${distro} --web-download`);
      ps.on('close', (code) => resolve({ ok: code === 0, code, distro }));
      ps.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
  }
}

function spawnElevatedPowershell(command) {
  const escaped = command.replace(/'/g, "''");
  const psCmd = `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-Command','${escaped}'`;
  return execFile('powershell.exe', ['-NoProfile', '-Command', psCmd], { windowsHide: true });
}

module.exports = { EnvManager, WINDOWS_VERSION_PROFILES, UBUNTU_VERSION_PROFILES };
