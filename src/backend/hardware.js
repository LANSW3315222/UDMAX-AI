'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      windowsHide: true,
      timeout: opts.timeout || 15000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: opts.encoding || 'utf8'
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code || 1) : 0,
        stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr || ''),
        error: err ? err.message : ''
      });
    });
  });
}

function decodeWslOutput(buf) {
  if (!Buffer.isBuffer(buf)) return String(buf || '');
  const nulCount = buf.subarray(0, Math.min(buf.length, 200)).reduce((n, b) => n + (b === 0 ? 1 : 0), 0);
  const looksUtf16 = nulCount > Math.min(buf.length, 200) * 0.2;
  return (looksUtf16 ? buf.toString('utf16le') : buf.toString('utf8')).replace(/\0/g, '');
}

function parseWslDistros(text) {
  return text.split(/\r?\n/)
    .map(l => l.replace(/\*/g, '').trim())
    .filter(Boolean)
    .map(l => l.match(/^(\S+)\s+(Running|Stopped|正在运行|已停止)\s+([12])$/i))
    .filter(Boolean)
    .map(m => ({ name: m[1], state: m[2], version: m[3] }));
}

function findNvidiaSmi() {
  const candidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe'),
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe') : '',
    'nvidia-smi'
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'nvidia-smi' || fs.existsSync(c)) return c;
  }
  return 'nvidia-smi';
}

function classifyWindows(buildNum, caption) {
  const b = Number(buildNum) || 0;
  if (b >= 26100) return { family: 'Windows 11', label: caption || `Windows 11 (${b})`, profileId: 'win11-24h2', minSupported: true };
  if (b >= 22000) return { family: 'Windows 11', label: caption || `Windows 11 (${b})`, profileId: 'win11-23h2', minSupported: true };
  if (b >= 19045) return { family: 'Windows 10', label: caption || `Windows 10 22H2 (${b})`, profileId: 'win10-22h2', minSupported: true };
  return { family: 'Windows', label: caption || `Windows (Build ${b})`, profileId: 'legacy', minSupported: false };
}

function parseGpus(csvText) {
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const gpus = [];
  for (const line of lines) {
    const parts = line.split(',').map(s => s.trim());
    if (parts.length < 9) continue;
    const cc = parts[5];
    const ccMajor = parseInt(cc.split('.')[0], 10);
    const smCode = `sm_${cc.replace('.', '')}`;
    let support = 'supported';
    let supportNote = '';
    if (cc === '12.0' || cc === '12.1' || cc === '12.8') {
      support = cc === '12.1' ? 'source-only' : 'supported';
      supportNote = cc === '12.1' ? 'DGX Spark 需源码构建 sm121' : '';
    } else if (['8.6', '8.9'].includes(cc)) {
      support = 'supported';
    } else if (cc === '8.0') {
      support = 'source-only';
      supportNote = 'A100 (sm_80) 需源码构建';
    } else if (ccMajor < 8) {
      support = 'unsupported';
      supportNote = `${smCode} (${cc}) 架构不在官方支持范围 (需 sm_86+)`;
    } else {
      support = 'unsupported';
      supportNote = `算力 ${cc} 未在官方支持列表 (sm_86/sm_89/sm_120)`;
    }
    gpus.push({
      index: Number(parts[0]),
      name: parts[1],
      vramTotalMiB: Number(parts[2]),
      vramUsedMiB: Number(parts[3]),
      vramFreeMiB: Number(parts[4]),
      computeCap: cc,
      smCode,
      driverVersion: parts[6],
      tempC: Number(parts[7]),
      utilPct: Number(parts[8]),
      vramTotalGiB: +(Number(parts[2]) / 1024).toFixed(1),
      vramFreeGiB: +(Number(parts[4]) / 1024).toFixed(2),
      support,
      supportNote
    });
  }
  return gpus;
}

function driveFreeBytes(dirPath) {
  try {
    const target = fs.existsSync(dirPath) ? dirPath : path.parse(path.resolve(dirPath)).root;
    const st = fs.statfsSync(target);
    return Number(st.bavail) * Number(st.bsize);
  } catch (_) {
    return 0;
  }
}

async function getHardware(config) {
  const release = os.release();
  const build = release.split('.')[2] || '';
  const isWin = process.platform === 'win32';

  const cimPromise = isWin
    ? runCmd('powershell.exe', ['-NoProfile', '-Command',
      "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $o=Get-CimInstance Win32_OperatingSystem; $c=Get-CimInstance Win32_Processor; $cs=Get-CimInstance Win32_ComputerSystem; [pscustomobject]@{Caption=$o.Caption; PhysicalCores=$c.NumberOfCores; LogicalCores=$c.NumberOfLogicalProcessors; TotalRAM=$cs.TotalPhysicalMemory} | ConvertTo-Json -Compress"],
      { timeout: 12000 })
    : Promise.resolve({ ok: false, stdout: '' });

  const smiPath = findNvidiaSmi();
  const smiQueryPromise = runCmd(smiPath, [
    '--query-gpu=index,name,memory.total,memory.used,memory.free,compute_cap,driver_version,temperature.gpu,utilization.gpu',
    '--format=csv,noheader,nounits'
  ], { timeout: 10000 });
  const smiHeaderPromise = runCmd(smiPath, [], { timeout: 10000 });

  const wslPromise = (isWin && process.env.UDMAX_SKIP_WSL !== '1')
    ? new Promise((resolve) => {
      let settled = false;
      const done = (val) => { if (!settled) { settled = true; resolve(val); } };
      const unavailable = () => ({ available: false, distros: [], raw: '' });
      try {
        const child = execFile('wsl.exe', ['-l', '-v'], { windowsHide: true, timeout: 8000, encoding: 'buffer' }, (err, stdout) => {
          if (err && !stdout) return done(unavailable());
          const text = decodeWslOutput(stdout);
          const distros = parseWslDistros(text);
          const validHeader = /(NAME\s+STATE|名称\s+状态|没有已安装的分发|no installed distributions)/i.test(text);
          const available = !err && (distros.length > 0 || validHeader);
          done({ available, distros, raw: available ? text.trim().slice(0, 300) : '' });
        });
        if (child && child.on) child.on('error', () => done(unavailable()));
      } catch (_) {
        done(unavailable());
      }
    })
    : Promise.resolve({ available: process.platform === 'linux', distros: [] });

  const [cimRes, smiQ, smiH, wsl] = await Promise.all([cimPromise, smiQueryPromise, smiHeaderPromise, wslPromise]);

  let cim = {};
  try { cim = cimRes.ok ? JSON.parse(cimRes.stdout) : {}; } catch (_) {}

  let driverCuda = '';
  const m = (smiH.stdout || '').match(/CUDA(?:\s+UMD)?\s+Version:\s*(\d+\.\d+)/i);
  if (m) driverCuda = m[1];

  const gpus = smiQ.ok ? parseGpus(smiQ.stdout) : [];
  const osInfo = isWin
    ? (() => {
      const w = classifyWindows(build, cim.Caption);
      return { type: 'windows', platform: process.platform, release, build: Number(build), caption: cim.Caption || w.label, ...w };
    })()
    : { type: 'linux', platform: process.platform, release, caption: `Linux ${release}` };

  const cpuModel = (os.cpus()[0] && os.cpus()[0].model || 'Unknown CPU').trim();
  const totalRamGiB = +((cim.TotalRAM || os.totalmem()) / (1024 ** 3)).toFixed(1);
  const freeRamGiB = +(os.freemem() / (1024 ** 3)).toFixed(1);

  const installDir = config.engine.installDir;
  const modelDir = config.modelStoreDir;
  const disk = {
    installFreeGiB: +(driveFreeBytes(installDir) / (1024 ** 3)).toFixed(1),
    modelFreeGiB: +(driveFreeBytes(modelDir) / (1024 ** 3)).toFixed(1)
  };

  const driverMajor = parseInt(driverCuda.split('.')[0], 10) || 0;
  const recommendedCuda = driverMajor >= 13 ? 'cu134' : 'cu128';
  const supportedGpus = gpus.filter(g => g.support === 'supported');
  const bestGpu = supportedGpus.slice().sort((a, b) => b.vramTotalMiB - a.vramTotalMiB)[0] || null;

  let verdictLevel = 'unsupported';
  let verdictTitle = '未检测到兼容的 NVIDIA 显卡';
  let verdictDesc = 'seppia 官方预编译包仅支持 sm_86 (RTX 30系)、sm_89 (RTX 40系) 与 sm_120 (RTX 50系) NVIDIA GPU。';
  if (bestGpu) {
    if (bestGpu.vramTotalGiB >= 22) {
      verdictLevel = 'excellent';
      verdictTitle = `${bestGpu.name} 可原生满血运行 35B 级 MoE`;
      verdictDesc = `${bestGpu.vramTotalGiB} GiB 显存 + ${bestGpu.smCode}，推荐 UD-IQ4_XS + KV int8 + ctx auto（最高可上探百万上下文）。`;
    } else if (bestGpu.vramTotalGiB >= 14) {
      verdictLevel = 'good';
      verdictTitle = `${bestGpu.name} 适合显存预算模式运行 35B`;
      verdictDesc = `${bestGpu.vramTotalGiB} GiB 显存可用 --vram-budget auto + MoE 专家内存卸载，搭配 SealKV (kv=seal2/seal4) 长上下文。`;
    } else {
      verdictLevel = 'tight';
      verdictTitle = `${bestGpu.name} 显存较紧凑，需严格显存预算`;
      verdictDesc = `${bestGpu.vramTotalGiB} GiB 显存建议 --vram-budget 8gb/10gb + kv=seal2 并确保系统内存充足（专家走内存 LRU 缓存）。`;
    }
  }

  const warnings = [];
  if (gpus.some(g => g.support === 'unsupported')) {
    warnings.push('检测到非支持架构显卡（如 RTX 20系 sm_75）。多卡混插时请为模型指定受支持的 GPU 设备序号，避免引擎在旧卡上初始化失败。');
  }
  if (gpus.length && gpus.every(g => g.vramFreeGiB < g.vramTotalGiB * 0.5)) {
    warnings.push('当前 GPU 空闲显存低于总显存 50%，可能有其他程序正在占用显卡，启动前建议关闭占用显存的程序。');
  }

  // Recommended launch defaults from hardware
  const recommendedLaunch = buildRecommendedLaunch(bestGpu, config);

  return {
    os: osInfo,
    cpu: {
      model: cpuModel,
      cores: Number(cim.PhysicalCores) || os.cpus().length,
      threads: Number(cim.LogicalCores) || os.cpus().length
    },
    ram: { totalGiB: totalRamGiB, freeGiB: freeRamGiB },
    gpus,
    bestGpuIndex: bestGpu ? bestGpu.index : 0,
    driverCuda,
    recommendedCuda,
    wsl,
    disk,
    verdict: { level: verdictLevel, title: verdictTitle, desc: verdictDesc, warnings },
    recommendedLaunch,
    fetchedAt: new Date().toISOString()
  };
}

function buildRecommendedLaunch(bestGpu, config) {
  const base = { ...config.launch };
  if (!bestGpu) return base;
  const sm = bestGpu.computeCap;
  const vram = bestGpu.vramTotalGiB;
  base.profile = 'auto';
  if (sm.startsWith('8.6') || vram < 28) {
    base.kvQuant = 'int8';
    base.ctx = 'auto';
    base.vramBudget = vram >= 22 ? 'auto' : 'auto';
    if (vram < 22) base.vramBudget = `${Math.max(8, Math.floor(vram - 1.5))}gb`;
    base.embedHost = 'auto';
  } else if (sm.startsWith('8.9')) {
    base.kvQuant = 'fp8';
    base.ctx = 'auto';
    base.vramBudget = 'auto';
  } else if (sm.startsWith('12')) {
    base.kvQuant = 'fp8';
    base.ctx = 'auto';
    base.vramBudget = 'auto';
  }
  return base;
}

async function getLiveGpuStats() {
  if (process.platform !== 'win32' && process.platform !== 'linux') return [];
  const smiPath = findNvidiaSmi();
  const res = await runCmd(smiPath, [
    '--query-gpu=index,memory.used,memory.free,utilization.gpu,temperature.gpu,power.draw',
    '--format=csv,noheader,nounits'
  ], { timeout: 5000 });
  if (!res.ok) return [];
  return res.stdout.split(/\r?\n/).filter(Boolean).map(line => {
    const p = line.split(',').map(s => s.trim());
    return { index: Number(p[0]), vramUsedMiB: Number(p[1]), vramFreeMiB: Number(p[2]), utilPct: Number(p[3]), tempC: Number(p[4]), powerW: Number(p[5]) };
  });
}

module.exports = { getHardware, getLiveGpuStats, runCmd, parseGpus, classifyWindows, driveFreeBytes, decodeWslOutput, parseWslDistros };
