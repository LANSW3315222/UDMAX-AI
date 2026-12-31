'use strict';

const fs = require('fs');
const path = require('path');
const { buildServeCommand } = require('../launchBuilder');
const { findBinaryInDir } = require('./common');

module.exports = {
  id: 'seppia',
  name: 'Seppia',
  shortName: 'Seppia',
  vendor: 'sfumato-ai',
  color: '#22d3ee',
  tagline: 'GGUF 与 Safetensors 混合精度推理引擎',
  description: '支持 GGUF 及 NVFP4/Safetensors 模型，提供精细 KV 量化、显存预算与投机解码控制。',
  website: 'https://github.com/sfumato-ai/seppia',
  repo: 'sfumato-ai/seppia',
  defaultPort: 8003,
  defaultVariant: 'auto',
  variants: [
    { id: 'auto', label: '自动选择 CUDA', hint: '根据显卡与驱动自动匹配 cu134 或 cu128' },
    { id: 'cu134', label: 'CUDA 13.4 (cu134)', hint: '适配新版驱动（如 CUDA 13.x）' },
    { id: 'cu128', label: 'CUDA 12.8 (cu128)', hint: '兼容 CUDA 12.x 驱动环境' }
  ],
  modelFormats: ['gguf', 'safetensors'],
  binaryNames: ['seppia.exe', 'seppia'],
  versionArgs: ['--version'],
  healthPaths: ['/ready'],
  healthCheck: (code) => code === 200,
  statsPath: '/v1/stats',
  supportsUbuntu: true,

  resolveVariant(variant, hw) {
    if (variant && variant !== 'auto') return variant;
    return (hw && hw.recommendedCuda) || 'cu128';
  },

  compatibility(hw) {
    return { level: 'ok', ok: true, label: 'Windows / Ubuntu', reason: '支持 NVIDIA CUDA GPU；Safetensors 与 GGUF 模型' };
  },

  selectAssets(assets, { variant, hw }) {
    const v = this.resolveVariant(variant, hw);
    if (process.platform !== 'win32') {
      const pkg = assets.find(a => /^seppia-(?:linux|ubuntu)-x86_64-/.test(a.name) && a.name.includes(`-${v}`) && /\.(zip|tar\.gz)$/.test(a.name))
        || assets.find(a => /^seppia-(?:linux|ubuntu)/.test(a.name) && a.name.includes(`-${v}`));
      if (!pkg) return { ok: false, error: `未找到 ${v} 版本的 Linux 压缩包，请切换变体或在 Release 手动下载后通过「本地导入」安装` };
      const sums = assets.find(a => a.name === 'SHA256SUMS.txt');
      return { ok: true, files: [pkg], checksumAsset: sums || null, variantUsed: v };
    }
    const asset = assets.find(a => a.name === `seppia-windows-x86_64-${v}.zip`)
      || assets.find(a => a.name.includes(`-${v}`) && a.name.endsWith('.zip') && a.name.startsWith('seppia'));
    if (!asset) return { ok: false, error: `未找到 ${v} 版本的 Windows 压缩包，请切换变体或查看 Release 列表` };
    const sums = assets.find(a => a.name === 'SHA256SUMS.txt');
    return { ok: true, files: [asset], checksumAsset: sums || null, variantUsed: v };
  },

  findExe(rootDir) {
    const direct = path.join(rootDir, 'bin', 'seppia.exe');
    if (fs.existsSync(direct)) return direct;
    const flat = path.join(rootDir, 'seppia.exe');
    if (fs.existsSync(flat)) return flat;
    return findBinaryInDir(rootDir, this.binaryNames);
  },

  buildCommand({ exePath, model, launch, hw, allowMissing = false }) {
    return buildServeCommand({ exePath, model, launch, hw, allowMissing });
  },

  doctorArgs() { return null; },
  stopArgs: null
};
