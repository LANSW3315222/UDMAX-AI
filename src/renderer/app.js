'use strict';

/* UDMAX - 本地聚合推理引擎前端 */

const bridge = (() => {
  const native = window.udmaxBridge || window.seppiaBridge;
  if (native) return { isElectron: true, invoke: native.invoke, onEvent: native.onEvent };
  return {
    isElectron: false,
    async invoke(action, payload = {}) {
      const res = await fetch('/api/' + encodeURIComponent(action), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {})
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || '请求失败');
      return json.result;
    },
    onEvent(cb) {
      const es = new EventSource('/api/events');
      es.onmessage = (ev) => {
        try { const m = JSON.parse(ev.data); if (m && m.channel) cb(m); } catch (_) {}
      };
      return () => es.close();
    }
  };
})();

const ENGINE_IDS = ['seppia', 'llamacpp', 'strata', 'basalt'];
const ENGINE_BADGES = {
  seppia: { letter: 'S', bg: 'rgba(34,211,238,.18)', fg: '#67e8f9', short: 'GGUF / NVFP4' },
  llamacpp: { letter: 'L', bg: 'rgba(167,139,250,.2)', fg: '#c4b5fd', short: 'GGUF 通用生态' },
  strata: { letter: 'ST', bg: 'rgba(52,211,153,.18)', fg: '#6ee7b7', short: '.strata / GGUF' },
  basalt: { letter: 'B', bg: 'rgba(251,146,60,.2)', fg: '#fdba74', short: '.basalt 专家包' }
};
const FORMAT_LABEL = { gguf: 'GGUF', strata: '.strata', basalt: '.basalt', safetensors: 'Safetensors' };
const STRATA_FAMILY_META = [
  { id: 'qwen', label: 'Qwen 通用 / Flash-Next（Qwen3.8 等）', shortLabel: 'Qwen 通用引擎', shape: '', component: 'strata-engine', engineKind: 'generic' },
  { id: 'swift', label: 'Swift 系列（通用引擎）', shortLabel: 'Swift 引擎', shape: '', component: 'strata-engine', engineKind: 'generic' },
  { id: 'coder', label: 'Coder 系列（通用引擎）', shortLabel: 'Coder 引擎', shape: '', component: 'strata-engine', engineKind: 'generic' },
  { id: 'qwen4-35b-a3b', label: 'Qwen4-35B-A3B · q4_lite 形状引擎', shortLabel: 'Qwen4-35B (q4-lite)', shape: 'q4_lite', component: 'strata-q4-lite', engineKind: 'shape' },
  { id: 'glimmer', label: 'Muse-Glimmer 30B · glimmer 形状引擎', shortLabel: 'Muse-Glimmer (glimmer)', shape: 'glimmer', component: 'strata-glimmer', engineKind: 'shape' },
  { id: 'deepseek41', label: 'DeepSeek V4.1 · dsv41 形状引擎', shortLabel: 'DeepSeek V4.1 (dsv41)', shape: 'dsv41', component: 'strata-dsv41', engineKind: 'shape' },
  { id: 'hy4-flash', label: 'Hy4-Flash · hy4 形状引擎', shortLabel: 'Hy4-Flash (hy4)', shape: 'hy4', component: 'strata-hy4', engineKind: 'shape' },
  { id: 'inkling-2-mini', label: 'Inkling-2-Mini · inkling2 形状引擎', shortLabel: 'Inkling-2 (inkling2)', shape: 'inkling2', component: 'strata-inkling', engineKind: 'shape' },
  { id: 'ling-3.2-air', label: 'Ling-3.2-Air · ling32 形状引擎', shortLabel: 'Ling-3.2 (ling32)', shape: 'ling32', component: 'strata-ling32', engineKind: 'shape' },
  { id: 'nemochonk', label: 'NemoChonk · nemochonk 形状引擎', shortLabel: 'NemoChonk', shape: 'nemochonk', component: 'strata-nemochonk', engineKind: 'shape' }
];
function engineLabel(eid) {
  const st = getStatusFor(eid);
  return (st.meta && (st.meta.shortName || st.meta.name)) || ({ llamacpp: 'llama.cpp', strata: 'Strata', seppia: 'Seppia', basalt: 'Basalt' }[eid] || eid);
}

const state = {
  page: 'run',
  ready: false,
  config: {},
  hardware: null,
  engines: [],
  engineMetas: [],
  engineById: {},
  activeEngineId: 'seppia',
  models: [],
  servers: {},
  server: {},
  downloads: [],
  catalogs: {},
  kvOptionsMap: {},
  launchDrafts: {},
  runModelByEngine: {},
  preview: { ok: true, command: '', warnings: [] },
  modelTab: 'local',
  modelFilterFormat: 'all',
  modelFilterEngine: 'all',
  envSelectedEngine: 'seppia',
  releasesByEngine: {},
  releasesLoading: {},
  deployByEngine: {},
  updateCheckByEngine: {},
  doctorByEngine: {},
  busyEnv: {},
  importVersion: '',
  importInPlace: true,
  cublasProgress: null,
  chatByEngine: {},
  recByEngine: {},
  doctorByEngine: {},
  lastAutoDiagTs: {},
  logsByEngine: {},
  telemetry: {},
  liveGpu: [],
  strataFamilies: [],
  strataComponents: null,
  strataCompLoading: false,
  strataCompBusy: false,
  strataBatchBusy: false,
  strataCompProgress: null,
  strataMatchCache: {},
  strataMatchLoading: {},
  strataComponentsError: '',
  strataModelSizes: {},
  strataLastMatchByModel: {},
  strataEngineBuilds: null,
  strataBuildsLoading: false,
  radar: {
    path: '', drives: [], status: 'idle', scanId: '',
    scannedDirs: 0, scannedFiles: 0, skippedDirs: 0, currentDir: '', message: '',
    startedAt: 0, elapsedMs: 0, items: [], selected: {}, engineByItem: {},
    filterEngine: 'all', filterText: '', hideAdded: false, maxDepth: '20',
    adding: false, drivesLoaded: false
  },
  repoModal: null,
  ctxRecModal: null,
  _confirmOk: null
};
window.state = state;
window.navigate = navigate;
window.renderPage = renderPage;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function icon(name, size = 14) {
  return `<svg style="width:${size}px;height:${size}px;flex-shrink:0" viewBox="0 0 24 24"><use href="#i-${name}"/></svg>`;
}
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}
function toast(msg, type = '') {
  const root = document.getElementById('toastRoot');
  if (!root) return;
  const el = document.createElement('div');
  el.className = 'toast ' + (type || '');
  el.textContent = String(msg);
  root.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 250); }, 4200);
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板', 'ok');
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('已复制', 'ok'); } catch (e) { toast('复制失败: ' + e.message, 'error'); }
    ta.remove();
  }
}
function getStatusFor(eid) {
  return state.engineById[eid] || { id: eid, meta: (state.engines.find(e => e.id === eid) || {}).meta || {}, installed: false, versions: [] };
}
function getServerFor(eid) {
  return state.servers[eid] || { engineId: eid, state: 'stopped', ready: false };
}
function getLaunchDraft(eid) {
  if (!state.launchDrafts[eid]) {
    const l = eid === 'seppia' ? (state.config.launch || {}) : ((state.config.engineLaunch && state.config.engineLaunch[eid]) || {});
    state.launchDrafts[eid] = JSON.parse(JSON.stringify(l));
  }
  return state.launchDrafts[eid];
}
function compatibleModels(eid) {
  const st = getStatusFor(eid);
  const fmts = (st.meta && st.meta.modelFormats) || [];
  return state.models.filter(m => {
    if (m.missing || (m.anomalousShards && m.anomalousShards.length)) return false;
    if (Array.isArray(m.compatibleEngines) && m.compatibleEngines.length) return m.compatibleEngines.includes(eid);
    return fmts.includes(m.format);
  });
}
function selectedRunModelId(eid) {
  const list = compatibleModels(eid);
  const cur = state.runModelByEngine[eid];
  if (cur && list.some(m => m.id === cur)) return cur;
  const activeId = state.config.activeModelId;
  if (activeId && list.some(m => m.id === activeId)) {
    state.runModelByEngine[eid] = activeId;
    return activeId;
  }
  state.runModelByEngine[eid] = list[0] ? list[0].id : '';
  return state.runModelByEngine[eid];
}

const PAGES = {
  run: ['运行控制台', '选择推理引擎与兼容模型，一键部署 OpenAI 兼容本地服务'],
  models: ['模型中心', '跨引擎模型库、灵活量化/原生包下载、目录自定义与下载任务管理'],
  radar: ['模型雷达', '扫描本地文件夹或硬盘分区，自动识别适用引擎与 Strata 专用组件，按需添加到模型库并启动'],
  env: ['引擎管理', 'Seppia / llama.cpp / Strata / Basalt 在线检测更新、版本切换、卸载与本地导入'],
  monitor: ['硬件与运行监控', '显卡显存、运行实例、推理指标与 OpenAI API 接入信息'],
  settings: ['全局设置', '模型默认保存目录、网络代理与镜像源、各引擎安装目录配置']
};

function navigate(page) {
  if (!PAGES[page]) page = 'run';
  state.page = page;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.nav === page));
  document.getElementById('pageTitle').textContent = PAGES[page][0];
  document.getElementById('pageDesc').textContent = PAGES[page][1];
  renderPage();
  if (page === 'run') { refreshPreview(); loadServerLogs(state.activeEngineId); ensureStrataPageData(); }
  if (page === 'radar') ensureRadarPageData();
  if (page === 'monitor') refreshLiveGpu();
  if (page === 'env') autoLoadReleases(state.envSelectedEngine);
}

function renderPage() {
  const root = document.getElementById('pageContent');
  if (!state.ready) { root.innerHTML = '<div class="empty-state">正在初始化 UDMAX 聚合推理引擎...</div>'; return; }
  if (state.page === 'run') root.innerHTML = renderRunPage();
  else if (state.page === 'models') root.innerHTML = renderModelsPage();
  else if (state.page === 'radar') root.innerHTML = renderRadarPage();
  else if (state.page === 'env') root.innerHTML = renderEnvPage();
  else if (state.page === 'monitor') root.innerHTML = renderMonitorPage();
  else if (state.page === 'settings') root.innerHTML = renderSettingsPage();
  updateTopbar();
  updateSidebar();
}

function updateTopbar() {
  const eid = state.activeEngineId;
  const srv = getServerFor(eid);
  const pill = document.getElementById('topStatusPill');
  const txt = document.getElementById('topStatusText');
  const st = srv.state || 'stopped';
  pill.className = 'status-pill ' + (st === 'running' ? 'running' : st === 'starting' ? 'starting' : (st === 'error' ? 'error' : ''));
  const meta = getStatusFor(eid).meta || {};
  txt.textContent = st === 'running' ? (meta.shortName || meta.name || eid) + ' 运行中' : st === 'starting' ? '模型加载中...' : (st === 'error' ? '启动异常' : '未运行');
  const btn = document.getElementById('topToggleServerBtn');
  btn.innerHTML = st === 'running' || st === 'starting'
    ? `${icon('stop')}<span>停止服务</span>` : `${icon('play')}<span>启动服务</span>`;
  btn.className = st === 'running' || st === 'starting' ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm';
  const activeCount = Object.values(state.servers).filter(s => s.state === 'running' || s.state === 'starting').length;
  document.getElementById('navStatusBadge').textContent = activeCount ? `${activeCount} 运行` : '就绪';
  document.getElementById('navModelCount').textContent = String(state.models.length);
  const instCount = state.engines.filter(e => e.installed).length;
  document.getElementById('navEnvBadge').textContent = instCount + '/4 已装';
}
function updateSidebar() {
  const eid = state.activeEngineId;
  const st = getStatusFor(eid);
  const srv = getServerFor(eid);
  const on = srv.state === 'running';
  document.getElementById('sideEngineVal').innerHTML = `<span class="side-dot ${on ? 'on' : ''}"></span>${esc((st.meta && st.meta.shortName) || eid)} ${esc(st.version || st.installedVersion || (st.installed ? '' : '未安装'))}`;
  const gpus = (state.hardware && state.hardware.gpus) || [];
  const gv = document.getElementById('sideGpuVal');
  if (gpus.length) {
    const g = gpus[0];
    gv.textContent = `${g.name.replace(/NVIDIA\s*/i, '')} · ${g.vramTotalGiB || Math.round((g.vramTotalMiB || 0) / 1024)}G`;
    gv.title = gpus.map(x => `${x.name} (${x.vramTotalGiB} GiB, ${x.smCode || ''})`).join('\n');
  } else gv.textContent = '未检测到独立显卡';
}

/* ================= 运行页 ================= */

function engineCardHtml(st, selected, action) {
  const id = st.id;
  const badge = ENGINE_BADGES[id] || ENGINE_BADGES.seppia;
  const srv = getServerFor(id);
  const meta = st.meta || {};
  const comp = st.compatibility || {};
  const ver = st.version || st.installedVersion || (st.installed ? '已安装' : '未安装');
  const compatBadge = comp.level === 'bad'
    ? `<span class="badge badge-red" title="${esc(comp.reason || '')}">${comp.suggestedVariant ? '需切换变体' : '硬件受限'}</span>`
    : st.installed ? `<span class="badge badge-green">已就绪</span>` : `<span class="badge">未安装</span>`;
  return `<button class="engine-card ${selected ? 'selected' : ''}" data-action="${action}" data-engine="${id}">
    <div class="engine-card-top">
      <div class="engine-logo" style="background:${badge.bg};color:${badge.fg}">${badge.letter}</div>
      <div style="min-width:0">
        <div class="engine-card-name">${esc(meta.name || id)}</div>
        <div class="engine-card-tag">${esc(meta.tagline || badge.short)}</div>
      </div>
    </div>
    <div class="engine-card-foot">
      <span class="ver-pill" title="运行版本">${esc(ver)}</span>
      <span class="flex small" style="gap:8px">
        ${srv.state === 'running' || srv.state === 'starting' ? `<span title="服务运行中"><i class="dot-mini ${srv.state}"></i></span>` : ''}
        ${compatBadge}
      </span>
    </div>
  </button>`;
}

function renderRunPage() {
  const eid = state.activeEngineId;
  const st = getStatusFor(eid);
  const meta = st.meta || {};
  const models = compatibleModels(eid);
  const selModelId = selectedRunModelId(eid);
  const selModel = models.find(m => m.id === selModelId);
  const comp = st.compatibility || {};
  const formatsHint = (meta.modelFormats || []).map(f => FORMAT_LABEL[f] || f).join(' / ');

  let banners = '';
  if (comp.level === 'bad') {
    banners += `<div class="banner banner-warn mb12 flex between flex-wrap" style="gap:10px"><span>${icon('shield')} <b>${esc(comp.label || '硬件兼容性提示')}：</b>${esc(comp.reason || '')}</span>${comp.suggestedVariant ? `<button class="btn btn-sm btn-primary" data-action="apply-suggested-variant" data-engine="${eid}" data-variant="${esc(comp.suggestedVariant)}">一键切换为本机推荐变体</button>` : ''}</div>`;
  }
  if (!st.installed) {
    if (eid === 'basalt' && currentVariantFor(eid) === 'local-sm75') {
      banners += `<div class="banner banner-info flex between flex-wrap mb12" style="gap:10px">
        <span>${icon('server')} 当前 Basalt 变体为 <b>local-sm75</b>（20 系 Turing 本地源码编译版）。该变体不使用 Ampere/Blackwell 在线预编译包，请导入本地编译生成的 <b>bin/basalt</b> 可执行文件。</span>
        <div class="flex" style="gap:8px">
          <button class="btn btn-sm btn-primary" data-action="env-import" data-engine="basalt" data-kind="exe">${icon('terminal')} 导入 bin/basalt</button>
          <button class="btn btn-sm" data-action="goto-env" data-engine="${eid}">${icon('server')} 前往引擎管理</button>
        </div>
      </div>`;
    } else {
      banners += `<div class="banner banner-info flex between mb12">
        <span>${icon('server')} 尚未检测到 <b>${esc(meta.name || eid)}</b> 引擎。可在线一键部署新版本，或本地导入已有引擎目录 / 压缩包。</span>
        <button class="btn btn-sm btn-primary" data-action="goto-env" data-engine="${eid}">${icon('server')} 前往引擎管理</button>
      </div>`;
    }
  }

  return `
    <div class="engine-switch-grid mb16">${state.engines.map(x => engineCardHtml(getStatusFor(x.id), x.id === eid, 'select-run-engine')).join('')}</div>
    ${banners}
    <div class="grid grid-run">
      <div class="col-stack">
        <div class="card">
          <div class="card-head flex between">
            <div>
              <div class="card-title">${icon('layers')} 模型选择 · ${esc(meta.name || eid)}</div>
              <div class="card-sub">支持格式：${esc(formatsHint)} · 共 ${models.length} 个本地兼容模型</div>
            </div>
            <div class="flex">
              <button class="btn btn-sm" data-action="add-local-model">${icon('plus')} 添加模型</button>
              <button class="btn btn-sm btn-ghost" data-action="goto-models">模型中心</button>
            </div>
          </div>
          <div class="field mt12">
            <select class="input" data-change="run-select-model">
              <option value="">— 请选择模型 —</option>
              ${models.map(m => `<option value="${esc(m.id)}" ${m.id === selModelId ? 'selected' : ''}>${esc(m.name)} (${FORMAT_LABEL[m.format] || m.format} · ${m.sizeGiB} GiB)</option>`).join('')}
            </select>
            ${selModel ? `<div class="model-path mt8">${esc(selModel.path)} · ${esc(selModel.shardInfo || '')}</div>` : '<div class="field-hint mt8">未找到兼容模型时，可到「模型中心」下载对应格式的权重或导入本地文件。</div>'}
            ${eid === 'strata' ? `<div id="strataMatchBox">${renderStrataMatchBox()}</div>` : ''}
          </div>
        </div>

        <div id="hardwareCardBox">${renderHardwareCard(eid)}</div>

        <div class="card">
          <div class="card-head flex between">
            <div>
              <div class="card-title">${icon('settings')} ${esc(meta.name || eid)} 启动参数</div>
              <div class="card-sub">修改后自动保存并实时刷新下方启动命令预览</div>
            </div>
            <div class="flex" style="gap:8px">
              <button class="btn btn-sm btn-primary" data-action="recommend-launch" title="弹出 16K~1M/自定义 上下文方案窗口：悬停看速度与参数说明，按当前模型和显卡精算">${icon('bolt')} 一键硬件推荐参数</button>
              <button class="btn btn-sm btn-ghost" data-action="reset-launch">${icon('refresh')} 恢复默认</button>
            </div>
          </div>
          <div class="mt12">${renderLaunchFields(eid)}</div>
        </div>
        ${eid === 'strata' ? `<div id="strataEngineCardBox">${renderStrataEngineCard()}</div>` : ''}
      </div>

      <div class="col-stack">
        <div id="runStatusPanel">${renderRunStatusPanel(eid)}</div>
        <div id="doctorPanelBox">${renderDoctorPanel(eid)}</div>
        <div class="card">
          <div class="card-head flex between">
            <div class="card-title">${icon('terminal')} 启动命令预览</div>
            <button class="btn btn-sm btn-ghost" data-action="copy-cmd">${icon('copy')} 复制</button>
          </div>
          <div class="cmd-preview mt12" id="cmdPreviewBox">${esc(state.preview.error || state.preview.command || '生成中...')}</div>
          <div id="previewWarnings" class="mt8">${renderPreviewWarnings()}</div>
        </div>
        ${renderTestChatCard(eid)}
        <div class="card">
          <div class="card-head flex between">
            <div class="card-title">${icon('terminal')} 引擎实时日志</div>
            <div class="flex">
              <button class="btn btn-sm btn-ghost" data-action="refresh-logs">${icon('refresh')} 刷新</button>
              <button class="btn btn-sm btn-ghost" data-action="clear-logs">清空显示</button>
            </div>
          </div>
          <pre class="term tall mt12" id="runLogTerm" data-engine="${eid}">${esc((state.logsByEngine[eid] || []).slice(-200).join('\n'))}</pre>
        </div>
      </div>
    </div>`;
}

/* ---------- 硬件选择与一键推荐 ---------- */

function parseGpuIdsUi(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  for (const v of arr) {
    const n = typeof v === 'number' ? v : parseInt(String(v).trim(), 10);
    if (Number.isInteger(n) && n >= 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

function gpuCcUi(g) {
  if (!g) return 0;
  const n = Number(g.computeCap);
  if (Number.isFinite(n) && n > 0) return n;
  const m = String(g.smCode || '').match(/sm_(\d+)/);
  if (m) return Math.floor(Number(m[1]) / 10) + (Number(m[1]) % 10) / 10;
  return 0;
}

function gpuCompatUi(eid, g) {
  const cc = gpuCcUi(g);
  if (!cc) return { level: 'warn', label: '未知架构', reason: '' };
  if (eid === 'seppia') {
    return (cc === 8.6 || cc === 8.9 || (cc >= 12 && cc < 13))
      ? { level: 'ok', label: 'Seppia 支持' }
      : { level: 'bad', label: 'Seppia 不支持', reason: 'Seppia 预编译版仅支持 sm_86 / sm_89 / sm_120' };
  }
  if (eid === 'basalt') {
    const ecfg = (state.config.engines && state.config.engines.basalt) || {};
    const v = ecfg.variant || 'auto';
    if (v === 'win-x64') return cc >= 12 ? { level: 'ok', label: 'Blackwell 匹配' } : { level: 'bad', label: '需 Blackwell', reason: '官方 Basalt 仅支持 RTX 50 系 (sm_120)' };
    if (v === 'win-x64-ada') return (cc >= 8.9 && cc < 9) ? { level: 'ok', label: 'Ada 匹配' } : { level: 'bad', label: '需 Ada 架构', reason: 'Basalt-Ada 仅支持 RTX 40 系 (sm_89)' };
    if (v === 'local-sm75') {
      return (cc >= 7.5 && cc < 8) ? { level: 'ok', label: 'Turing sm_75 本地版匹配' } : { level: 'bad', label: '架构不符', reason: 'local-sm75 本地编译变体仅支持 sm_75（RTX 20 系 / T4）' };
    }
    if (v === 'win-x64-ampere' || v === 'win-x64-3060') {
      return (cc >= 8 && cc < 9) ? { level: 'ok', label: 'Ampere/Ada 匹配' } : { level: 'bad', label: '架构不符', reason: '该 Basalt 变体支持 sm_80–sm_89（30/40 系）' };
    }
    return (cc >= 7.5) ? { level: 'ok', label: cc < 8 ? '支持 (本地 sm_75 编译版)' : '支持 (自动变体)' } : { level: 'bad', label: '不支持', reason: 'Basalt 支持本地 sm_75 编译版及 sm_80 以上预编译版' };
  }
  return { level: 'ok', label: '支持' };
}

function getSelectedGpuIds(eid) {
  const d = getLaunchDraft(eid);
  if (d.gpuIds !== undefined && String(d.gpuIds) !== '') return parseGpuIdsUi(d.gpuIds);
  if (d.gpuIds === undefined) {
    const legacy = (eid === 'basalt' || eid === 'strata') ? d.gpu : d.device;
    const li = parseGpuIdsUi(legacy);
    if (li.length) return li;
  }
  return [];
}

function applyGpuSelection(eid, ids) {
  const d = getLaunchDraft(eid);
  d.gpuIds = ids.join(',');
  d.gpu = ids.join(',');
  d.device = ids.length ? String(ids[0]) : '';
  // 切换选卡后，上一次推荐结果（目标显卡/理由）立即失效，不能继续挂着旧 3080Ti 的说明
  delete state.recByEngine[eid];
  bridge.invoke('engines.updateLaunch', { engineId: eid, launch: { gpuIds: d.gpuIds, gpu: d.gpu, device: d.device } }).catch(() => {});
  refreshHardwareCardBox();
  schedulePreview();
}

function toggleGpuFor(eid, idx) {
  const cur = getSelectedGpuIds(eid);
  const multi = eid !== 'seppia';
  let next;
  if (!multi) next = (cur.length === 1 && cur[0] === idx) ? [] : [idx];
  else next = cur.includes(idx) ? cur.filter(x => x !== idx) : cur.concat(idx).sort((a, b) => a - b);
  applyGpuSelection(eid, next);
}

function refreshHardwareCardBox() {
  const box = document.getElementById('hardwareCardBox');
  if (box && state.page === 'run') box.innerHTML = renderHardwareCard(state.activeEngineId);
}

function renderHardwareCard(eid) {
  const gpus = (state.hardware && state.hardware.gpus) || [];
  const sel = getSelectedGpuIds(eid);
  const multi = eid !== 'seppia';
  const rec = state.recByEngine[eid];
  const modeHint = multi ? (eid === 'seppia' ? '' : '可点选多张卡进行多卡推理；点击「自动分配」交还引擎自动选择') : 'Seppia 为单卡推理引擎，点击卡片选择目标显卡（再次点击取消，交回自动分配）';
  const cards = gpus.map(g => {
    const total = Number(g.vramTotalMiB || 0);
    const used = Number(g.vramUsedMiB || 0);
    const free = g.vramFreeMiB !== undefined ? Number(g.vramFreeMiB) : Math.max(0, total - used);
    const pct = total > 0 ? Math.min(100, Math.round(used * 100 / total)) : 0;
    const comp = gpuCompatUi(eid, g);
    const isSel = sel.includes(g.index);
    const cls = 'badge ' + (comp.level === 'ok' ? 'badge-green' : comp.level === 'warn' ? 'badge-yellow' : 'badge-red');
    return `<div class="gpu-select-card ${isSel ? 'selected' : ''} ${comp.level === 'bad' ? 'incompat' : ''}" data-action="toggle-gpu" data-engine="${eid}" data-index="${g.index}" title="${esc(comp.reason || comp.label || '')}">
      <div class="flex between" style="gap:6px">
        <span class="badge ${isSel ? 'badge-cyan' : ''}" style="${isSel ? 'border-color:rgba(34,211,238,.5);color:#67e8f9' : ''}">GPU ${g.index}</span>
        <span class="${cls}">${esc(comp.label)}</span>
      </div>
      <div style="font-weight:700;font-size:12.5px;margin-top:7px;word-break:break-all">${esc(g.name)}</div>
      <div class="field-hint mt8">${esc(g.smCode || ('cc ' + gpuCcUi(g)))} · 总显存 ${(total / 1024).toFixed(1)} GiB</div>
      <div class="gpu-vram-track"><div class="gpu-vram-fill" style="width:${pct}%"></div></div>
      <div class="field-hint">已用 ${(used / 1024).toFixed(1)} / 空闲 ${(free / 1024).toFixed(1)} GiB</div>
      <div class="gpu-select-foot"><span>${isSel ? '✓ 已选为运行显卡' : '点击选择此卡'}</span>${isSel ? icon('check') : ''}</div>
    </div>`;
  }).join('');

  return `<div class="card">
    <div class="card-head flex between" style="flex-wrap:wrap;gap:8px">
      <div>
        <div class="card-title">${icon('cpu')} 显卡硬件选择 <span class="badge ${sel.length ? 'badge-green' : ''}">${sel.length ? 'GPU ' + sel.join(', ') : '自动分配'}</span></div>
        <div class="card-sub">${esc(modeHint)}</div>
      </div>
      <div class="flex flex-wrap" style="gap:6px">
        <button class="btn btn-sm btn-ghost" data-action="select-auto-gpu">自动分配</button>
        <button class="btn btn-sm btn-ghost" data-action="refresh-hardware" title="重新读取显卡与实时显存">${icon('refresh')} 刷新显存</button>
      </div>
    </div>
    <div class="mt12">
      ${gpus.length ? `<div class="gpu-select-grid">${cards}</div>` : `<div class="banner banner-warn">未检测到 NVIDIA GPU 信息（若仅有核显或驱动未响应，引擎仍可尝试 CPU 模式）。<button class="btn btn-sm" style="margin-left:10px" data-action="refresh-hardware">重新检测硬件</button></div>`}
      <div class="flex flex-wrap mt12" style="gap:8px;align-items:center">
        <button class="btn btn-primary" data-action="recommend-launch" title="弹出上下文与参数方案选择窗口：16K/32K/64K/128K/256K/512K/1M/自定义，悬停查看实测速度与参数说明">${icon('bolt')} 一键按硬件优化运行（选上下文）</button>
        <span class="field-hint">按所选引擎与模型自动匹配显卡变体，可选 16K~1M 及自定义上下文；悬停选项查看速度提示与参数解释</span>
      </div>
      ${rec ? (rec.loading ? '' : rec.error
        ? `<div class="banner banner-err mt12">${esc(rec.error)}</div>`
        : `<div class="banner ${rec.variantMissing ? 'banner-warn' : 'banner-ok'} mt12" style="flex-direction:column;gap:6px">
            <div><b>✓ 已按本机硬件填入优化参数</b>${rec.contextLabel ? `（上下文 <b style="color:#67e8f9">${esc(rec.contextLabel)}</b>）` : ''}${rec.targetGpuName ? `（目标显卡：${esc(rec.targetGpuName)}）` : ''}${rec.speed && rec.speed.decodeTps ? `<span class="badge ${rec.speed.measured ? 'badge-green' : 'badge-yellow'}" style="margin-left:6px">参考解码 ${esc(rec.speed.decodeTps)} t/s（${rec.speed.measured ? '实测' : '估算'}）</span>` : ''}</div>
            ${rec.paramChips && rec.paramChips.length ? `<div class="ctx-chip-row">${rec.paramChips.map(c => `<span class="ctx-chip">${esc(c)}</span>`).join('')}</div>` : ''}
            <ul style="margin:2px 0 0;padding-left:18px;line-height:1.65">${(rec.reasons || []).map(r => `<li>${esc(r)}</li>`).join('')}</ul>
          </div>`) : ''}
    </div>
  </div>`;
}

async function recommendLaunchFor(eid) {
  if (state.recByEngine[eid] && state.recByEngine[eid].loading) return;
  state.recByEngine[eid] = { loading: true };
  refreshHardwareCardBox();
  try {
    const selGpuIds = getSelectedGpuIds(eid);
    const r = await bridge.invoke('launch.recommendHardware', {
      engineId: eid, modelId: selectedRunModelId(eid) || undefined, forceHardware: true,
      gpuIds: selGpuIds.length ? selGpuIds.join(',') : ''
    });
    state.config = r.config || await bridge.invoke('config.get');
    if (r.engineConfig && r.engineConfig.variant) {
      state.config.engines = state.config.engines || {};
      state.config.engines[eid] = Object.assign({}, state.config.engines[eid] || {}, { variant: r.engineConfig.variant });
      if (state.engineById[eid]) {
        // Refresh status so Basalt variant compatibility banners reflect the switch
        refreshEngineStatuses().catch(() => {});
      }
    }
    delete state.launchDrafts[eid];
    state.recByEngine[eid] = { loading: false, reasons: r.reasons || [], targetGpuName: r.targetGpuName || '', patch: r.patch || {}, variantMissing: Boolean(r.variantMissing) };
    if (r.variantMissing) {
      const vv = r.variant || (r.engineConfig && r.engineConfig.variant) || '';
      if (eid === 'basalt' && vv === 'local-sm75') {
        toast('已填入 2080S 推荐参数并选中 Turing 本地版，但尚未导入本地编译的 bin/basalt：请到「引擎管理 → 导入本地引擎 → 选择可执行文件」导入（不要在线下载）', 'warn');
      } else {
        toast(`推荐切换到 ${String(vv).toUpperCase()} 变体，但对应二进制尚未安装，请先导入或用一键修复自动安装`, 'warn');
      }
    }
    else toast('已按本机硬件填入推荐启动参数', 'ok');
    if (state.page === 'run') { renderPage(); refreshPreview(); if (eid === 'strata') { state.strataMatchCache = {}; refreshStrataMatch(); } }
  } catch (e) {
    state.recByEngine[eid] = { loading: false, error: e.message || String(e) };
    toast('硬件推荐参数生成失败: ' + (e.message || e), 'error');
    refreshHardwareCardBox();
  }
}

/* ---------- 按硬件一键优化：上下文与模型档位选择弹窗 ---------- */

let ctxCustomDebounce = null;

function openContextRecommendModal(eid) {
  eid = eid || state.activeEngineId || 'strata';
  hideCtxHoverTip();
  const initModel = selectedRunModelId(eid) || state.config.activeModelId || '';
  state.ctxRecModal = {
    engineId: eid,
    modelId: initModel,
    selectedKey: '',
    customTokens: 98304,
    loading: true,
    error: '',
    data: null,
    applying: false
  };
  renderCtxRecModal(state.ctxRecModal);
  loadCtxPlansForModal({ forceHardware: true, resetDefault: true });
}

function findCtxOption(m, key) {
  if (!m || !m.data) return null;
  if (key === 'custom') return m.data.customOption || null;
  return (m.data.options || []).find(o => o.key === key) || null;
}

async function loadCtxPlansForModal({ forceHardware = false, resetDefault = false, selectCustom = false, focusCustom = false } = {}) {
  const m = state.ctxRecModal;
  if (!m) return;
  m.loading = true;
  m.error = '';
  renderCtxRecModal(m);
  try {
    const selGpuIds = getSelectedGpuIds(m.engineId) || [];
    const r = await bridge.invoke('launch.contextPlans', {
      engineId: m.engineId,
      modelId: m.modelId || undefined,
      gpuIds: selGpuIds.length ? selGpuIds.join(',') : '',
      forceHardware: Boolean(forceHardware),
      customTokens: m.customTokens || undefined
    });
    if (state.ctxRecModal !== m) return;
    m.loading = false;
    if (!r || r.ok === false) {
      m.error = (r && r.error) || '获取上下文推荐方案失败';
    } else {
      m.data = r;
      if (resetDefault || !m.selectedKey) m.selectedKey = r.defaultKey || (r.options && r.options[0] && r.options[0].key) || '16k';
      if (selectCustom && r.customOption) m.selectedKey = 'custom';
    }
  } catch (err) {
    if (state.ctxRecModal !== m) return;
    m.loading = false;
    m.error = err.message || String(err);
  }
  renderCtxRecModal(m, { focusCustom });
}

function onCtxRecModelChange(modelId) {
  const m = state.ctxRecModal;
  if (!m) return;
  m.modelId = modelId || '';
  // Reset selected key to default of new model once computed
  m.selectedKey = '';
  loadCtxPlansForModal({ forceHardware: false, resetDefault: true });
}

function selectCtxOption(key) {
  const m = state.ctxRecModal;
  if (!m || !m.data || m.applying) return;
  if (key === 'custom') {
    const input = document.getElementById('ctxCustomInput');
    const v = input ? Number(input.value) : m.customTokens;
    const curOpt = m.data.customOption;
    if (!curOpt || curOpt.tokens !== Math.round(v)) {
      computeCustomFromInput(true);
      return;
    }
  }
  m.selectedKey = key;
  hideCtxHoverTip();
  renderCtxRecModal(m);
}

function computeCustomFromInput(selectIt = true) {
  const m = state.ctxRecModal;
  if (!m) return;
  const input = document.getElementById('ctxCustomInput');
  const raw = input ? input.value.trim() : String(m.customTokens || '');
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < 2048 || n > 4194304) {
    m.customTokens = null; // clear so backend does not compute old value
    m.customTokens = 98304;
    toast('自定义上下文请输入 2048 ~ 4194304 之间的整数 token 数（如 24576、98304、1048576）', 'warn');
    renderCtxRecModal(m);
    return;
  }
  m.customTokens = n;
  const focusCustom = Boolean(input && document.activeElement === input);
  loadCtxPlansForModal({ forceHardware: false, selectCustom: selectIt, focusCustom });
}

function renderCtxRecModal(m, { focusCustom = false } = {}) {
  if (!m || state.ctxRecModal !== m) return;
  hideCtxHoverTip();
  const prevBody = document.querySelector('#modalRoot .modal-body');
  const prevScroll = prevBody ? prevBody.scrollTop : 0;
  openModal(buildCtxRecModalHtml(m), 'modal-xl');
  const nextBody = document.querySelector('#modalRoot .modal-body');
  if (nextBody) nextBody.scrollTop = prevScroll;
  if (focusCustom) {
    const inp = document.getElementById('ctxCustomInput');
    if (inp) { inp.focus(); try { inp.setSelectionRange(String(inp.value).length, String(inp.value).length); } catch (_) {} }
  }
}

function riskBadgeHtml(level, label) {
  const cls = level === 'bad' ? 'badge-red' : (level === 'warn' ? 'badge-yellow' : 'badge-green');
  return `<span class="badge ${cls}">${esc(label || '')}</span>`;
}

function ctxSpeedTagHtml(speed) {
  if (!speed) return '';
  return speed.measured ? '<span class="ctx-pick-tag">实测</span>' : '<span class="ctx-pick-tag est">估算</span>';
}

function ctxCardHtml(o, m) {
  if (!o) return '';
  const sel = m.selectedKey === o.key;
  const s = o.speed || {};
  return `<div class="ctx-pick-card ${sel ? 'selected' : ''} risk-${esc(o.riskLevel)}" data-action="ctx-select-card" data-key="${esc(o.key)}" data-ctx-hover-key="${esc(o.key)}" title="点击查看详情；悬停查看速度提示与参数说明">
    <div class="ctx-pick-head">
      <span class="ctx-pick-size">${esc(o.label)}</span>
      ${riskBadgeHtml(o.riskLevel, o.riskLabel)}
    </div>
    <div style="margin-top:4px"><span class="ctx-pick-badge">${esc(o.badge || '硬件优化档')}</span></div>
    <div class="ctx-pick-speed">
      <span class="ctx-pick-tps">${s.decodeTps ? esc(s.decodeTps) + ' t/s' : '—'}</span>
      ${ctxSpeedTagHtml(s)}
    </div>
    <div class="ctx-pick-sub">预填 ${s.prefillTps ? esc(s.prefillTps) : '—'} t/s · 峰值 ~${o.peakVramGiB !== null && o.peakVramGiB !== undefined ? esc(o.peakVramGiB) + 'G' : '—'}</div>
    <div class="ctx-chip-row">${(o.paramChips || []).slice(0, 4).map(c => `<span class="ctx-chip">${esc(c)}</span>`).join('')}</div>
  </div>`;
}

function ctxCustomCardHtml(m) {
  const o = m.data && m.data.customOption;
  const sel = m.selectedKey === 'custom';
  return `<div class="ctx-pick-card ctx-custom-card ${sel ? 'selected' : ''} ${o ? 'risk-' + esc(o.riskLevel) : ''}" data-action="ctx-select-card" data-key="custom" data-ctx-hover-key="custom">
    <div class="ctx-pick-head">
      <span class="ctx-pick-size" style="font-size:17px">自定义</span>
      ${o ? riskBadgeHtml(o.riskLevel, o.riskLabel) : '<span class="badge">输入 tokens</span>'}
    </div>
    ${o ? `<div class="ctx-pick-speed" style="margin-top:5px"><span class="ctx-pick-tps">${o.speed && o.speed.decodeTps ? esc(o.speed.decodeTps) + ' t/s' : '—'}</span>${ctxSpeedTagHtml(o.speed)}</div>
      <div class="ctx-pick-sub" style="margin-bottom:6px">${o.paramChips.slice(0, 3).map(esc).join(' · ')}</div>` : '<div class="field-hint" style="margin:6px 0">输入数值或点下方快捷键计算</div>'}
    <input type="number" id="ctxCustomInput" class="ctx-custom-input" data-action="ctx-custom-focus-input" min="2048" max="4194304" step="1024" value="${esc(m.customTokens || 98304)}" placeholder="2048 ~ 4194304" title="单位：token。范围 2048 ~ 4194304（如 24576 或 98304）" />
    <div class="ctx-quick-row">
      ${[['24K', 24576], ['48K', 49152], ['96K', 98304], ['192K', 196608]].map(([l, v]) => `<button type="button" class="ctx-quick-btn" data-action="ctx-custom-quick" data-val="${v}">${l}</button>`).join('')}
    </div>
  </div>`;
}

function buildCtxRecModalHtml(m) {
  const eid = m.engineId;
  const head = `<div class="modal-head">
    <div class="modal-title">${icon('bolt')} 按硬件信息一键优化运行 · ${esc(engineLabel(eid))} 上下文方案选择</div>
    <button class="btn btn-sm btn-ghost" data-action="close-modal">✕</button>
  </div>`;

  if (!m.data && m.loading) {
    return head + `<div class="modal-body"><div style="padding:40px;text-align:center;color:var(--text-dim)">正在读取显卡硬件与实测推荐库，计算 16K ~ 1M 各档位参数...</div></div>
      <div class="modal-foot"><button class="btn" data-action="close-modal">取消</button></div>`;
  }
  if (m.error && !m.data) {
    return head + `<div class="modal-body"><div class="banner banner-err">${esc(m.error)}</div></div>
      <div class="modal-foot"><button class="btn" data-action="close-modal">关闭</button><button class="btn btn-primary" data-action="ctx-retry-load">重试</button></div>`;
  }

  const data = m.data;
  const g = data.gpu || {};
  const usedByOthers = Math.max(0, (g.totalGiB || 0) - (g.freeGiB || 0));

  // Model dropdown: compatible models first + current selected model if outside compatibility list
  const compatList = compatibleModels(eid).slice();
  const curModelObj = m.modelId ? (state.models.find(x => x.id === m.modelId) || null) : null;
  const listHasCur = curModelObj && compatList.some(x => x.id === curModelObj.id);
  const extraOpt = (curModelObj && !listHasCur)
    ? `<option value="${esc(curModelObj.id)}" ${m.modelId === curModelObj.id ? 'selected' : ''}>${esc(curModelObj.name)}（当前模型，注意格式兼容提示）</option>` : '';
  const modelOpts = `<option value="" ${!m.modelId ? 'selected' : ''}>自动匹配本引擎兼容模型</option>` + compatList.map(md =>
    `<option value="${esc(md.id)}" ${m.modelId === md.id ? 'selected' : ''}>${esc(md.name)}（${md.sizeGiB || '?'} GiB · ${esc(md.family || md.format || '')}）</option>`
  ).join('') + extraOpt;

  let banners = '';
  if (m.loading) banners += `<div class="banner banner-info">正在按新模型 / 新上下文重新计算参数与速度参考...</div>`;
  if (data.gpuSwitchNote) banners += `<div class="banner banner-info">${icon('cpu')} ${esc(data.gpuSwitchNote)}</div>`;
  if (usedByOthers > 1.5) banners += `<div class="banner banner-warn">当前 ${esc(g.name)} 已有其他程序占用约 ${usedByOthers.toFixed(1)} GiB 显存（当前空闲 ${g.freeGiB} / 总 ${g.totalGiB} GiB）。若正在运行其他占用显存的程序，长上下文峰值显存可能不足，建议先释放显存或开启一键自检保护。</div>`;
  if (data.formatWarning) banners += `<div class="banner banner-err">${icon('shield')} ${esc(data.formatWarning)}</div>`;
  if (data.compat && data.compat.level !== 'ok') banners += `<div class="banner ${data.compat.level === 'bad' ? 'banner-err' : 'banner-warn'}">显卡架构提示：${esc(data.compat.reason || data.compat.label)}</div>`;

  const traitText = `${data.modelIsMoe ? 'MoE 混合专家' : '稠密模型'}${data.modelSizeGiB ? ' · 模型 ' + data.modelSizeGiB + ' GiB' : ''}${data.hasMmproj ? ' · 已找到 mmproj' : ' · 无 mmproj（纯文本）'}`;

  const cardsHtml = (data.options || []).map(o => ctxCardHtml(o, m)).join('') + ctxCustomCardHtml(m);
  const sel = findCtxOption(m, m.selectedKey) || findCtxOption(m, data.defaultKey) || (data.options || [])[0];

  return head + `<div class="modal-body">
    <div class="ctx-toolbar">
      <div><div class="ctx-toolbar-label">目标显卡</div><div style="font-weight:700;font-size:13px">${esc(g.name || '')} <span class="field-hint">GPU ${esc(g.index)} · ${esc(g.smCode || '')} · ${g.totalGiB} GiB${data.variant ? ' · 变体 ' + esc(data.variant) : ''}</span></div></div>
      <div style="flex:1 1 360px;min-width:280px">
        <div class="ctx-toolbar-label">目标模型（切换后自动按该模型体积/类型重新计算参数与速度）</div>
        <select class="input ctx-model-select" data-change="ctx-rec-model">${modelOpts}</select>
      </div>
      <div style="font-size:12px;color:#a7f3d0">${esc(traitText)}</div>
    </div>
    ${banners}
    <div>
      <div class="flex between flex-wrap" style="gap:6px;margin-bottom:8px">
        <div style="font-weight:700;font-size:13px">① 选择上下文长度（点击卡片选中，悬停查看速度提示与参数说明）</div>
        <div class="field-hint">16K~32K 追求极速 · 64K~128K 日常长文 · 256K~1M 超长文档</div>
      </div>
      <div class="ctx-pick-grid">${cardsHtml}</div>
    </div>
    <div>
      <div style="font-weight:700;font-size:13px;margin-bottom:8px">② 所选方案详情与参数说明解释</div>
      ${sel ? ctxDetailHtml(sel, data) : '<div class="field-hint">请选择一个上下文档位</div>'}
    </div>
  </div>` + `<div class="modal-foot" style="align-items:center">
    <button class="btn btn-sm btn-ghost" style="margin-right:auto" data-action="ctx-legacy-auto" title="不选具体档位，直接按原默认硬件推荐规则自动填入">直接按默认规则填入</button>
    <span class="field-hint">${sel ? `已选：<b style="color:#67e8f9">${esc(sel.label)}</b> · ${(sel.paramChips || []).slice(0, 4).map(esc).join(' / ')}` : ''}</span>
    <button class="btn" data-action="close-modal">取消</button>
    <button class="btn" data-action="ctx-apply" ${!sel || m.applying ? 'disabled' : ''}>填入所选参数</button>
    <button class="btn btn-primary" data-action="ctx-apply-start" ${!sel || m.applying ? 'disabled' : ''}>${icon('play')} ${m.applying ? '正在填入...' : '填入并一键启动'}</button>
  </div>`;
}

function ctxDetailHtml(o, data) {
  const s = o.speed || {};
  const totalGiB = (data.gpu && data.gpu.totalGiB) || 0;
  const pre10k = s.prefillTps ? `1 万 token 约 ${(10000 / s.prefillTps).toFixed(1)}s` : '视输入长度';
  const kvBptNote = o.notes && o.notes.length
    ? o.notes.map(n => `<div class="banner ${o.riskLevel === 'bad' || n.includes('不匹配') ? 'banner-err' : 'banner-warn'} mt8" style="font-size:12px">${esc(n)}</div>`).join('')
    : '';
  const patchPreview = Object.entries(o.patch || {})
    .filter(([k, v]) => !['apiKey'].includes(k) && v !== '' && v !== null && v !== undefined && !['host', 'port'].includes(k))
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');

  return `<div class="ctx-detail-panel">
    <div class="flex between flex-wrap" style="gap:8px">
      <div style="font-weight:800;font-size:15px">${esc(o.label)} <span class="field-hint" style="font-weight:500">（tokens = ${Number(o.tokens).toLocaleString()}）</span></div>
      <div class="flex" style="gap:6px">${o.badge ? `<span class="badge badge-cyan">${esc(o.badge)}</span>` : ''}${riskBadgeHtml(o.riskLevel, o.riskLabel)}${ctxSpeedTagHtml(s)}</div>
    </div>
    <div class="ctx-stat-grid">
      <div class="ctx-stat-box"><div class="ctx-stat-k">代表解码速度（${s.measured ? '实测' : '估算'}）</div><div class="ctx-stat-v">${s.decodeTps ? esc(s.decodeTps) + ' t/s' : '—'}</div><div class="ctx-stat-s">代码/短对话输出速度参考</div></div>
      <div class="ctx-stat-box"><div class="ctx-stat-k">长填充后持续解码</div><div class="ctx-stat-v">${s.filledDecodeTps ? '~' + esc(s.filledDecodeTps) + ' t/s' : '—'}</div><div class="ctx-stat-s">多轮对话或塞入长文档后</div></div>
      <div class="ctx-stat-box"><div class="ctx-stat-k">提示词预填速度</div><div class="ctx-stat-v">${s.prefillTps ? '~' + esc(s.prefillTps) + ' t/s' : '—'}</div><div class="ctx-stat-s">${esc(pre10k)}</div></div>
      <div class="ctx-stat-box"><div class="ctx-stat-k">峰值显存估算</div><div class="ctx-stat-v">${o.peakVramGiB !== null && o.peakVramGiB !== undefined ? esc(o.peakVramGiB) + ' GiB' : '—'}</div><div class="ctx-stat-s">显卡总显存 ${totalGiB} GiB</div></div>
    </div>
    <div class="field-hint mt8" style="line-height:1.6"><b>测速依据：</b>${esc(s.basis || '')}${s.note ? `（${esc(s.note)}）` : ''}</div>
    <div class="ctx-chip-row">${(o.paramChips || []).map(c => `<span class="ctx-chip">${esc(c)}</span>`).join('')}</div>
    <div class="ctx-detail-grid">
      ${(o.paramDetails || []).map(d => `<div class="ctx-param-item"><div class="ctx-param-k">${esc(d.label)}</div><div class="ctx-param-d">${esc(d.desc)}</div></div>`).join('')}
    </div>
    ${kvBptNote}
    <details class="mt8"><summary class="field-hint" style="cursor:pointer">查看将写入的具体启动参数（${Object.keys(o.patch || {}).length} 项）</summary><pre class="term small mt8" style="max-height:180px;overflow:auto">${esc(patchPreview)}</pre></details>
  </div>`;
}

/* Floating tooltip for card hover */
function removeCtxHoverTipEl() {
  const el = document.getElementById('ctxHoverTip');
  if (el && el.parentNode) el.parentNode.removeChild(el);
}
function hideCtxHoverTip() {
  removeCtxHoverTipEl();
}

function showCtxHoverTip(key, anchorEl) {
  const m = state.ctxRecModal;
  if (!m || !m.data || !anchorEl) return;
  removeCtxHoverTipEl();
  let html = '';
  if (key === 'custom' && !m.data.customOption) {
    html = `<div class="ctx-tip-head"><span>自定义上下文</span></div><div class="ctx-tip-list"><div class="ctx-tip-row"><span class="ctx-tip-v">在输入框中输入 2048 ~ 4194304 的 token 数值（或点 24K/48K/96K 快捷键），会自动计算对应上下文的优化参数与速度提示。</span></div></div>`;
  } else {
    const o = findCtxOption(m, key);
    if (!o) return;
    const s = o.speed || {};
    const allDetails = (o.paramDetails || []).slice();
    const prioScore = (d) => {
      const l = d.label || '';
      if (/n-cpu-moe|moe-cache|MTP|mtp|vram|显存预算|预留显存|spec|drafter|zha|KV 固定/.test(l)) return 3;
      if (/视觉|vision|mmproj|线程|drafting|DFlash2/.test(l)) return 2;
      return 1;
    };
    const tail = allDetails.slice(2).map((d, i) => ({ d, i })).sort((a, b) => (prioScore(b.d) - prioScore(a.d)) || (a.i - b.i)).map(x => x.d);
    const topDetails = allDetails.slice(0, 2).concat(tail).slice(0, 8);
    html = `<div class="ctx-tip-head"><span>${esc(o.label)} · ${esc(o.badge || '')}</span>${riskBadgeHtml(o.riskLevel, o.riskLabel)}</div>
      <div class="ctx-tip-speed">
        <b>解码 ${s.decodeTps ? esc(s.decodeTps) + ' t/s' : '—'}</b>（${s.measured ? '实测' : '估算'}）${s.filledDecodeTps ? ` · 长填充后 ~${esc(s.filledDecodeTps)} t/s` : ''}<br/>
        预填 ~${s.prefillTps || '—'} t/s · 峰值显存 ~${o.peakVramGiB !== null && o.peakVramGiB !== undefined ? esc(o.peakVramGiB) + ' GiB' : '—'}
      </div>
      <div class="ctx-tip-list">
        ${topDetails.map(d => `<div class="ctx-tip-row"><span class="ctx-tip-k">${esc(d.label)}</span><br/><span class="ctx-tip-v">${esc(d.desc.length > 108 ? d.desc.slice(0, 106) + '…' : d.desc)}</span></div>`).join('')}
      </div>
      <div class="ctx-tip-foot">参数解释摘录（点击卡片查看全部 ${o.paramDetails ? o.paramDetails.length : 0} 项说明与完整参数） · 双击卡片可直接填入</div>`;
  }

  const tip = document.createElement('div');
  tip.id = 'ctxHoverTip';
  tip.className = 'ctx-hover-tip';
  tip.innerHTML = html;
  document.body.appendChild(tip);

  const rect = anchorEl.getBoundingClientRect();
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let left = rect.right + 12;
  if (left + w > window.innerWidth - 10) left = rect.left - w - 12;
  if (left < 10) left = Math.max(10, Math.min(window.innerWidth - w - 10, rect.left + rect.width / 2 - w / 2));
  let top = rect.top + rect.height / 2 - h / 2;
  if (top < 10) top = 10;
  if (top + h > window.innerHeight - 10) top = Math.max(10, window.innerHeight - h - 10);
  tip.style.left = Math.round(left) + 'px';
  tip.style.top = Math.round(top) + 'px';
}

async function applySelectedContextPlan(autoStart) {
  const m = state.ctxRecModal;
  if (!m || m.applying) return;
  const sel = findCtxOption(m, m.selectedKey);
  if (!sel) { toast('请先选择一个上下文方案', 'warn'); return; }
  m.applying = true;
  renderCtxRecModal(m);
  try {
    const selGpuIds = getSelectedGpuIds(m.engineId) || [];
    const r = await bridge.invoke('launch.applyContextPlan', {
      engineId: m.engineId,
      modelId: m.modelId || undefined,
      key: sel.key,
      customTokens: sel.key === 'custom' ? m.customTokens : undefined,
      gpuIds: selGpuIds.length ? selGpuIds.join(',') : ''
    });
    const eid = m.engineId, mid = m.modelId;
    const label = (r.selected && r.selected.label) || sel.label;
    state.config = r.config || await bridge.invoke('config.get');
    if (mid && state.models.some(x => x.id === mid)) {
      state.runModelByEngine[eid] = mid;
      state.config.activeModelId = mid;
      await bridge.invoke('models.selectActive', { id: mid });
    }
    delete state.launchDrafts[eid];
    state.recByEngine[eid] = {
      loading: false,
      reasons: r.reasons || [],
      targetGpuName: r.targetGpuName || '',
      patch: r.patch || {},
      contextLabel: label,
      speed: r.selected && r.selected.speed,
      peakVramGiB: r.selected && r.selected.peakVramGiB,
      paramChips: (r.selected && r.selected.paramChips) || [],
      variantMissing: Boolean(r.variantMissing)
    };
    closeModal();
    if (m.engineId === 'llamacpp' || m.engineId === 'basalt') refreshEngineStatuses().catch(() => {});
    if (state.page === 'run') {
      renderPage();
      refreshPreview();
      if (eid === 'strata') { state.strataMatchCache = {}; refreshStrataMatch(); }
    }
    toast(`已填入 ${label} 上下文硬件优化参数${r.selected && r.selected.speed && r.selected.speed.decodeTps ? '（参考解码 ' + r.selected.speed.decodeTps + ' t/s）' : ''}`, 'ok');
    if (r.variantMissing && eid === 'basalt' && r.variant === 'local-sm75') {
      toast('提示：当前尚未导入 local-sm75 本地二进制，请先在「引擎管理 → 导入本地引擎」导入编译出的 bin/basalt 后再启动', 'warn');
      if (autoStart) return;
    }
    if (autoStart) await startServerFor(eid);
  } catch (err) {
    m.applying = false;
    toast('应用上下文方案失败: ' + (err.message || err), 'error');
    if (state.ctxRecModal === m) renderCtxRecModal(m);
  }
}

/* ---------- 启动失败自检与自动修复 ---------- */

function renderDoctorStepsHtml(steps) {
  if (!steps || !steps.length) return '<div class="field-hint">正在准备修复步骤...</div>';
  return steps.map(s => {
    const color = s.status === 'error' ? '#fca5a5' : s.status === 'done' || s.status === 'ok' ? '#6ee7b7' : '#67e8f9';
    const mark = s.status === 'error' ? '✗' : s.status === 'done' || s.status === 'ok' ? '✓' : '…';
    return `<div class="doctor-step-line" style="color:${color}">[第 ${s.round || 1} 轮] ${mark} ${esc(s.message || s.title || '')}${s.detail && s.detail !== s.message ? `<div class="field-hint" style="padding-left:16px">${esc(s.detail)}</div>` : ''}</div>`;
  }).join('');
}

function renderDoctorPanel(eid) {
  const d = state.doctorByEngine[eid] || {};
  const diag = d.result;
  const busy = Boolean(d.running || d.repairing);
  const badgeCls = d.repairing || d.running ? 'badge-yellow' : diag ? (diag.issues.length ? 'badge-red' : 'badge-green') : '';
  const badgeText = d.repairing ? '自动修复中...' : d.running ? '正在自检...' : diag ? (diag.issues.length ? `发现 ${diag.issues.length} 项异常` : '自检通过') : '待自检';
  const selIds = d.selectedIds instanceof Set ? d.selectedIds : new Set();
  const autoCheckedCount = diag ? diag.issues.filter(i => i.autoFixable && i.fix && selIds.has(i.id)).length : 0;

  const issuesHtml = diag && diag.issues.length
    ? diag.issues.map(it => {
      const can = Boolean(it.autoFixable && it.fix);
      const sevCls = it.severity === 'error' ? 'badge-red' : 'badge-yellow';
      return `<div class="doctor-issue">
        <div class="flex between" style="align-items:flex-start;gap:8px">
          <div style="display:flex;gap:8px;align-items:flex-start;flex:1;min-width:0">
            ${can ? `<input type="checkbox" style="margin-top:4px;accent-color:#22d3ee" data-doctor-issue="${eid}|${esc(it.id)}" ${selIds.has(it.id) ? 'checked' : ''} title="勾选后纳入一键自动修复" />` : `<span style="margin-top:3px" class="badge">手动</span>`}
            <div style="min-width:0">
              <div style="font-weight:600;font-size:12.5px">${esc(it.title)}</div>
              <div class="field-hint mt8" style="line-height:1.5">${esc(it.detail)}</div>
            </div>
          </div>
          <span class="badge ${sevCls}">${esc(it.category || (it.severity === 'error' ? '异常' : '提示'))}</span>
        </div>
        ${it.evidence ? `<div class="doctor-evidence">${esc(it.evidence)}</div>` : ''}
        ${can ? `<div class="field-hint mt8" style="color:#67e8f9">修复动作：${esc(it.fixLabel || '')}</div>` : ''}
        ${it.recommendedEngine ? `<div class="mt8"><button class="btn btn-sm btn-primary" data-action="doctor-switch-engine" data-engine="${esc(it.recommendedEngine)}">改用 ${esc(engineLabel(it.recommendedEngine))} 启动当前模型</button></div>` : ''}
      </div>`;
    }).join('')
    : '';

  const steps = d.repairResult && d.repairResult.steps ? d.repairResult.steps : (d.liveSteps || []);
  const rr = d.repairResult;

  return `<div class="card" id="doctorCard">
    <div class="card-head flex between" style="flex-wrap:wrap;gap:8px">
      <div>
        <div class="card-title">${icon('shield')} 启动失败自检与修复</div>
        <div class="card-sub">启动失败自动触发诊断；覆盖显存溢出、端口占用、显卡/变体架构、Python 环境、cuBLAS/cudart DLL、非法参数与模型缺失</div>
      </div>
      <span class="badge ${badgeCls}">${badgeText}</span>
    </div>
    <div class="flex flex-wrap mt12" style="gap:8px">
      <button class="btn btn-sm" data-action="run-diagnose" ${busy ? 'disabled' : ''}>${icon('search')} ${d.running ? '自检中...' : '运行错误自检'}</button>
      <button class="btn btn-sm btn-primary" data-action="run-auto-repair" ${busy ? 'disabled' : ''}>${icon('bolt')} ${d.repairing ? '正在自动修复并重启...' : `一键自检修复并重启${autoCheckedCount ? ` (${autoCheckedCount})` : ''}`}</button>
    </div>
    ${d.err ? `<div class="banner banner-err mt8">${esc(d.err)}</div>` : ''}
    ${diag ? `<div class="banner ${diag.issues.length ? 'banner-warn' : 'banner-ok'} mt12">${esc(diag.summary)}</div>` : '<div class="field-hint mt12">尚未运行自检。点击「运行错误自检」主动检查环境、端口、显卡与模型配置，或在启动失败后自动诊断并一键修复。</div>'}
    ${diag && diag.lastError ? `<div class="banner banner-err mt8">最后错误：${esc(diag.lastError)}</div>` : ''}
    ${issuesHtml}
    ${diag && diag.logTail ? `<details class="mt8"><summary class="field-hint" style="cursor:pointer">查看诊断日志尾部（最近 30 行）</summary><pre class="term small mt8">${esc(diag.logTail)}</pre></details>` : ''}
    ${(busy || steps.length || d.liveStepsOpen) ? `<div id="doctorLiveSteps" class="term small doctor-steps-scroll mt12" style="height:170px"><div id="doctorLiveStepsInner">${renderDoctorStepsHtml(steps)}</div></div>` : ''}
    ${rr ? `<div class="banner ${rr.ready ? 'banner-ok' : (rr.starting && rr.ok ? 'banner-info' : (rr.repaired ? 'banner-warn' : 'banner-err'))} mt12">${esc(rr.message || '')}</div>` : ''}
  </div>`;
}

function refreshDoctorPanelBox() {
  const box = document.getElementById('doctorPanelBox');
  if (box && state.page === 'run') box.innerHTML = renderDoctorPanel(state.activeEngineId);
}

async function runDiagnoseFor(eid, { silent = false, minIntervalMs = 0 } = {}) {
  const d = state.doctorByEngine[eid] || (state.doctorByEngine[eid] = {});
  if (d.running || d.repairing) return;
  const now = Date.now();
  if (minIntervalMs && d.lastDiagRunAt && now - d.lastDiagRunAt < minIntervalMs) return;
  d.lastDiagRunAt = now;
  d.running = true;
  d.err = '';
  if (state.page === 'run' && eid === state.activeEngineId) refreshDoctorPanelBox();
  try {
    const r = await bridge.invoke('launch.diagnose', { engineId: eid, modelId: state.runModelByEngine[eid] || undefined, launchOverrides: getLaunchDraft(eid) });
    d.result = r;
    d.selectedIds = defaultSelectedIssueIds(r.issues);
    d.userTouchedSelection = false;
    d.repairResult = null;
    if (!silent) toast(r.issues.length ? `自检完成：发现 ${r.issues.length} 项问题` : '自检通过，未发现异常', r.issues.length ? '' : 'ok');
  } catch (e) {
    d.err = e.message || String(e);
    if (!silent) toast('自检失败: ' + d.err, 'error');
  } finally {
    d.running = false;
    if (state.page === 'run' && eid === state.activeEngineId) refreshDoctorPanelBox();
  }
}

function defaultSelectedIssueIds(issues) {
  const auto = (issues || []).filter(i => i.autoFixable && i.fix);
  const preferred = auto.filter(i => i.severity === 'error' || i.id === 'basalt-keep-ctx-no-spec');
  return new Set((preferred.length ? preferred : auto).map(i => i.id));
}

async function runAutoRepairFor(eid) {
  const d = state.doctorByEngine[eid] || (state.doctorByEngine[eid] = { selectedIds: new Set() });
  if (d.repairing) return;
  if (!d.result) {
    await runDiagnoseFor(eid, { silent: true });
  }
  const userTouched = Boolean(d.userTouchedSelection);
  if (d.selectedIds && d.selectedIds.size === 0) {
    toast('当前未勾选任何修复项。如需自动处理关键问题，请勾选要执行的修复项后再点击。', 'error');
    return;
  }
  // Always pass the checkbox selection shown in the UI so default-checked items match what runs on backend.
  const selectedIds = d.selectedIds ? Array.from(d.selectedIds) : undefined;
  d.repairing = true;
  d.err = '';
  d.liveSteps = [];
  d.repairResult = null;
  if (state.page === 'run' && eid === state.activeEngineId) refreshDoctorPanelBox();
  toast('开始自动自检修复并重启服务，进度见「启动失败自检与修复」面板...');
  try {
    const r = await bridge.invoke('launch.autoRepair', {
      engineId: eid, modelId: state.runModelByEngine[eid] || undefined,
      issueIds: selectedIds, autoRetry: true, launchOverrides: getLaunchDraft(eid)
    });
    d.repairResult = r;
    d.liveStepsOpen = true;
    if (r.lastDiag) d.result = r.lastDiag;
    else {
      const diag = await bridge.invoke('launch.diagnose', { engineId: eid, modelId: state.runModelByEngine[eid] || undefined });
      d.result = diag;
    }
    d.selectedIds = defaultSelectedIssueIds(d.result.issues);
    d.userTouchedSelection = false;
    state.config = await bridge.invoke('config.get');
    delete state.launchDrafts[eid];
    await syncServers();
    if (state.page === 'run' && eid === state.activeEngineId) { renderPage(); refreshPreview(); }
    const okLike = r.ready || r.starting || (r.repaired && !r.attempts);
    toast(r.ready ? '自动修复成功，模型服务已就绪' : (r.starting ? '已修复并重新拉起服务，模型正在后台加载' : (r.message || '自动修复已执行完毕，请查看剩余项')), okLike ? 'ok' : 'error');
  } catch (e) {
    d.err = e.message || String(e);
    toast('自动修复异常: ' + d.err, 'error');
  } finally {
    d.repairing = false;
    if (state.page === 'run' && eid === state.activeEngineId) refreshDoctorPanelBox();
  }
}

function textField(eid, label, field, opts = {}) {
  const d = getLaunchDraft(eid);
  const v = d[field] === undefined || d[field] === null ? '' : d[field];
  const input = `<input class="input" type="${opts.type || 'text'}" data-launch-field="${field}" data-launch-engine="${eid}" value="${esc(v)}" placeholder="${esc(opts.placeholder || '')}" />`;
  const withBrowse = opts.browse
    ? `<div class="input-row">${input}<button class="btn" data-action="browse-launch" data-engine="${eid}" data-field="${field}" data-kind="${opts.browse}">${icon('folder')} 浏览</button></div>`
    : input;
  return `<div class="field ${opts.full ? 'full' : ''}">
    <label class="field-label"><span>${esc(label)}</span>${opts.hint ? `<span class="field-hint">${esc(opts.hint)}</span>` : ''}</label>
    ${withBrowse}
  </div>`;
}
function selectField(eid, label, field, options) {
  const cur = String(getLaunchDraft(eid)[field] ?? '');
  return `<div class="field"><label class="field-label"><span>${esc(label)}</span></label>
    <select class="input" data-launch-field="${field}" data-launch-engine="${eid}">
      ${options.map(o => { const [v, l] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}" ${String(v) === cur ? 'selected' : ''}>${esc(l)}</option>`; }).join('')}
    </select></div>`;
}
function boolField(eid, label, field, desc = '') {
  const d = getLaunchDraft(eid);
  const on = d[field] !== false && d[field] !== 0 && d[field] !== 'false';
  return `<div class="toggle-row" style="grid-column:1/-1">
    <div class="flex between" style="width:100%">
      <div><div class="toggle-label">${esc(label)}</div>${desc ? `<div class="toggle-desc">${esc(desc)}</div>` : ''}</div>
      <label class="switch"><input type="checkbox" data-launch-bool="${field}" data-launch-engine="${eid}" ${on ? 'checked' : ''}/><span class="slider"></span></label>
    </div>
  </div>`;
}
function commonSamplingFields(eid) {
  return [
    textField(eid, 'API Key（留空无鉴权）', 'apiKey', { placeholder: '可选' }),
    textField(eid, 'Temperature', 'temperature', { placeholder: '默认 0.7' }),
    textField(eid, 'Top P', 'topP', { placeholder: '默认 0.95' }),
    textField(eid, '附加参数 (Extra Args)', 'extraArgs', { full: true, placeholder: '追加自定义 CLI 参数，以空格分隔' })
  ].join('');
}

function renderLaunchFields(eid) {
  if (eid === 'seppia') {
    const kvOpts = (state.kvOptionsMap && state.kvOptionsMap.generic) || ['auto', 'int8', 'q8_0', 'fp16', 'seal2'];
    return `<div class="field-grid">
      ${textField(eid, '监听地址 Host', 'host')}
      ${textField(eid, '服务端口 Port', 'port', { type: 'number' })}
      ${textField(eid, '上下文长度 ctx', 'ctx', { hint: '推荐 8192 / 16384（auto 自动按 8192 保护）' })}
      ${selectField(eid, 'KV Cache 量化', 'kvQuant', [['', '跟随模型默认'], ...kvOpts.map(k => [k, k])])}
      ${textField(eid, '显存预算 vramBudget', 'vramBudget', { hint: '推荐 auto（也可填 12gb）' })}
      ${selectField(eid, '视觉编码 Vision', 'vision', [['auto', 'auto'], ['on', 'on'], ['off', 'off'], ['resident', 'resident'], ['dynamic', 'dynamic']])}
      ${textField(eid, '视觉投影路径 --vision-path（可选）', 'visionPathOverride', { browse: 'mmproj', placeholder: '留空自动关联模型目录的 mmproj' })}
      ${selectField(eid, '投机解码 drafter', 'drafter', [['auto', 'auto'], ['none', 'none（禁用投机省显存）'], ['dspark', 'dspark（DSpark 投机）'], ['dflash2', 'dflash2'], ['mtp', 'mtp'], ['hybrid', 'hybrid'], ['suffix', 'suffix']])}
      ${selectField(eid, '嵌入表位置 --embed-host', 'embedHost', [['auto', 'auto'], ['on', 'on（放主机内存）'], ['off', 'off']])}
      ${textField(eid, '预填块大小 --prefill-chunk（可选）', 'prefillChunk', { type: 'number', hint: '留空用引擎默认（本机实测最快）；手动调小至 1024/2048 反降速' })}
      ${textField(eid, '内存 KV 驻留预算 --kv-host-budget', 'kvHostBudget', { hint: 'auto（默认）/ off（关闭）/ 如 16gb' })}
      ${textField(eid, 'NVMe KV 冷驻留 --kv-disk', 'kvDisk', { hint: 'off（默认关闭）/ auto（默认目录）/ 具体目录路径' })}
      ${textField(eid, 'NVMe KV 驻留上限 --kv-disk-budget', 'kvDiskBudget', { hint: '默认 16gb（启用 kvDisk 时生效）' })}
      ${selectField(eid, '专家溢出模式 --spill-mode', 'spillMode', [['auto', 'auto（默认）'], ['hybrid', 'hybrid（CPU 计算 miss + GPU LRU）'], ['gpu', 'gpu（纯 GPU 流式）']])}
      ${commonSamplingFields(eid)}
    </div>`;
  }
  if (eid === 'llamacpp') {
    const kvQ = [['f16', 'f16 (默认精度)'], ['q8_0', 'q8_0 (省显存推荐)'], ['q4_0', 'q4_0 (极致压缩)'], ['bf16', 'bf16']];
    return `<div class="field-grid">
      ${textField(eid, '监听地址 Host', 'host')}
      ${textField(eid, '服务端口 Port', 'port', { type: 'number' })}
      ${textField(eid, '上下文长度 -c', 'ctx', { hint: '支持整数或 k/m 后缀，如 131072、128k（测试）、256k（日常）、1m（最大 1M）' })}
      ${textField(eid, 'GPU 卸载层数 -ngl', 'gpuLayers', { hint: '99 全卸载 / 0 纯 CPU' })}
      ${selectField(eid, 'Flash Attention -fa', 'flashAttn', [['auto', 'auto'], ['on', 'on'], ['off', 'off']])}
      ${selectField(eid, 'K Cache 类型 (-ctk)', 'kvK', kvQ)}
      ${selectField(eid, 'V Cache 类型 (-ctv)', 'kvV', kvQ)}
      ${textField(eid, 'CPU 线程数 -t (0 自动)', 'threads', { type: 'number' })}
      ${textField(eid, '物理预填块 -ub (ubatchSize)', 'ubatchSize', { type: 'number', hint: '留空用引擎默认 512；16GB MoE 实测 2048 预填提速 58~70%' })}
      ${textField(eid, '逻辑批大小 -b (batchSize)', 'batchSize', { type: 'number', hint: '默认 2048；配合 -ub 2048 建议设 4096' })}
      ${textField(eid, '并发槽位 -np (-1 自动)', 'parallel', { type: 'number' })}
      ${textField(eid, '视觉投影 mmproj（留空自动关联模型目录）', 'mmprojPath', { browse: 'mmproj', placeholder: 'mmproj-*.gguf 路径；显式置空且 vision=off 关闭视觉' })}
      ${selectField(eid, '视觉开关 --mmproj', 'vision', [['auto', 'auto / 启用（有 mmproj 时）'], ['off', 'off（关闭视觉纯文本）']])}
      ${boolField(eid, '视觉投影放 GPU (--mmproj-offload)', 'mmprojOffload', '开启时视觉编码器占显存但读图最快；显存紧张可关闭改在 CPU 编码')}
      ${textField(eid, 'API Key（留空无鉴权）', 'apiKey', { placeholder: '可选' })}
      ${textField(eid, 'Temperature', 'temperature', { placeholder: '默认' })}
      ${textField(eid, 'Top P', 'topP', { placeholder: '默认' })}
      ${textField(eid, 'Top K', 'topK', { placeholder: '可选' })}
      ${boolField(eid, '启用 Jinja 模板 (--jinja)', 'jinja')}
      ${boolField(eid, '开启 Metrics 指标接口 (--metrics)', 'metrics')}
      ${textField(eid, '附加参数 (Extra Args)', 'extraArgs', { full: true, placeholder: '追加自定义 CLI 参数，以空格分隔' })}
    </div>`;
  }
  if (eid === 'strata') {
    const famList = state.strataFamilies.length ? state.strataFamilies : STRATA_FAMILY_META;
    const d = getLaunchDraft(eid);
    const ctxCur = String(d.context || '256k');
    const ctxOpts = [['16k', '16k'], ['32k', '32k'], ['64k', '64k'], ['128k', '128k（测试基准）'], ['256k', '256k（日常常用）'], ['512k', '512k'], ['1m', '1m（最大 1M，自动 RoPE 外推）'], ['auto', 'auto（Strata 按模型推荐）']];
    if (!ctxOpts.some(o => o[0] === ctxCur)) ctxOpts.push([ctxCur, ctxCur]);
    return `<div class="field-grid">
      ${selectField(eid, 'Strata 引擎路由 --family（可手动切换）', 'strataFamily', [['auto', 'auto — 按模型文件自动选择引擎'], ...famList.map(f => [f.id, f.label])])}
      <div class="field" id="strataModelSizeFieldBox">${renderStrataModelSizeInner()}</div>
      <div class="field" id="strataEngineBuildFieldBox">${renderStrataEngineBuildInner()}</div>
      ${selectField(eid, '引擎组件后端构建（cuda/cpu 等，用于 components use）', 'strataBackendBuild', strataBackendBuildOptions())}
      ${boolField(eid, '启动时自动安装缺失的引擎组件', 'strataAutoInstallEngine', '按模型文件匹配到专用引擎（如 dsv41 / nemochonk / glimmer）而本机未安装时，先自动从官方签名源下载安装再启动')}
      ${textField(eid, '监听地址 Host', 'host')}
      ${textField(eid, '服务端口 Port', 'port', { type: 'number' })}
      ${selectField(eid, '上下文长度 --context', 'context', ctxOpts)}
      ${selectField(eid, 'KV 精度 --kv', 'kv', String(d.strataFamily || '').startsWith('inkling') ? [['fp8', 'fp8'], ['fp16', 'fp16'], ['k8v4', 'k8v4'], ['k8v8', 'k8v8']] : [['int8', 'int8'], ['q4_0', 'q4_0'], ['k8v4', 'k8v4'], ['fp16', 'fp16'], ['fp8', 'fp8'], ['q8_0', 'q8_0'], ['nvfp4', 'nvfp4（当前版本不支持会退回 int8）']])}
      ${selectField(eid, '视觉 Vision', 'vision', [['auto', 'auto (默认省略)'], ['off', 'off'], ['on', 'on'], ['gpu', 'gpu'], ['cpu', 'cpu']])}
      ${selectField(eid, '调优 --tune', 'tune', [['skip', 'skip (快速启动)'], ['quick', 'quick'], ['thorough', 'thorough']])}
      ${selectField(eid, 'MTP 投机 --mtp', 'mtp', [['off', 'off (推荐，不下载草稿层)'], ['auto', 'auto'], ['on', 'on']])}
      ${selectField(eid, '草稿策略 --drafting', 'drafting', [['auto', 'auto'], ['mtp', 'mtp'], ['dflash2', 'dflash2'], ['dfly', 'dfly'], ['off', 'off']])}
      ${selectField(eid, '多卡切分 --split-engine', 'splitEngine', [['auto', 'auto'], ['on', 'on'], ['off', 'off']])}
      ${selectField(eid, '计算后端 --backend', 'backend', [['auto', 'auto'], ['nvidia', 'nvidia'], ['amd', 'amd'], ['intel', 'intel']])}
      ${selectField(eid, 'PLE 表精度 --ple（仅 Qwen4）', 'ple', [['auto', 'auto'], ['q4', 'q4'], ['q8', 'q8'], ['default', 'default'], ['bf16', 'bf16']])}
      ${selectField(eid, '思考强度 --effort（Qwen4/Glimmer）', 'effort', [['auto', 'auto'], ['off', 'off'], ['low', 'low'], ['high', 'high'], ['xhigh', 'xhigh']])}
      ${textField(eid, '并发数 --parallel (1-16)', 'parallel', { type: 'number', hint: '范围 1-16' })}
      ${textField(eid, '预留显存 MiB --vram-reserve-mib', 'vramReserveMib', { type: 'number', placeholder: '如 1024' })}
      ${textField(eid, '本地编译引擎 --engine-path（仅 hy4-flash）', 'enginePath', { placeholder: '可留空使用已安装组件引擎' })}
      ${textField(eid, 'Strata 数据/缓存目录 --data-dir', 'dataDir', { full: true, browse: 'dir', hint: '模型与组件缓存目录（可选）' })}
      ${boolField(eid, '启动时替换已有 Strata 服务 (--restart)', 'restartExisting', '避免 --no-tui 模式因已有托管配置而拒绝启动（推荐开启）')}
      ${commonSamplingFields(eid)}
    </div>
    <div class="field-hint mt12">${icon('bolt')} Strata 按模型拆分了多个引擎版本：UDMAX 会在启动前自动匹配并预装所需引擎组件（绕过其内置下载器的网络故障），随后以托管模式启动并轮询 /health 直至就绪。</div>`;
  }
  // basalt
  const basaltDraft = getLaunchDraft(eid);
  const basaltCtxCur = String(basaltDraft.maxContext || 262144);
  const basaltCtxOpts = [
    ['8192', '8192 · 8K'],
    ['16384', '16384 · 16K（16G 实测最优）'],
    ['32768', '32768 · 32K'],
    ['131072', '131072 · 128K（测试基准）'],
    ['262144', '262144 · 256K（日常常用）'],
    ['524288', '524288 · 512K'],
    ['1048576', '1048576 · 1M（最大）']
  ];
  if (!basaltCtxOpts.some(o => o[0] === basaltCtxCur)) basaltCtxOpts.push([basaltCtxCur, basaltCtxCur + '（自定义）']);
  return `<div class="field-grid">
    ${textField(eid, '监听地址 Host', 'host')}
    ${textField(eid, '服务端口 Port', 'port', { type: 'number' })}
    ${selectField(eid, 'KV 量化', 'kv', [['nvfp4', 'nvfp4 (Blackwell/30系推荐，4-bit；20系较慢)'], ['int8', 'int8 (20系 sm_75 实测最快推荐，精度稳)'], ['zha', 'zha (实验：KV 叶子驻留内存，可开 1M，需 spec=0)'], ['k8v4', 'k8v4 (Ada 低显存混合)'], ['fp8', 'fp8'], ['fp16', 'fp16']])}
    ${selectField(eid, '最大上下文 --max-context（20系实测 16K~32K 最优，最高已验证 256K）', 'maxContext', basaltCtxOpts)}
    ${textField(eid, '并发槽位 max-running', 'maxRunning', { type: 'number', placeholder: '默认 1，多并发如 4' })}
    ${selectField(eid, 'GPU 模式 gpu-mode（多卡时生效）', 'gpuMode', [['', '自动（多卡默认 split）'], ['split', 'split（层切分）'], ['peer', 'peer'], ['tensor', 'tensor']])}
    ${textField(eid, '预留显存 MiB（20系建议留空走引擎默认 0）', 'vramReserveMib', { type: 'number', placeholder: '留空 = 引擎默认，20系实测最佳' })}
    ${textField(eid, 'KV 常驻显存 kv-resident（可选）', 'kvResident', { type: 'number', placeholder: '留空=KV全显存；256K建议 32768（部分 KV 放内存）' })}
    ${selectField(eid, '视觉模式 --vision', 'vision', [['off', 'off（纯文本）'], ['dynamic', 'dynamic（推荐：STQ 包实测可用，图像编码内建于引擎）'], ['cpu', 'cpu（仅外部编码模型支持，STQ 包会拒绝）'], ['0', 'GPU 0 编码（仅部分模型支持，STQ 包请用 dynamic）']])}
    ${textField(eid, '投机参数 spec', 'spec', { placeholder: '20系 2080S 实测 spec=4 最佳（8K~256K 均验证可用）' })}
    ${boolField(eid, '常驻专家 resident-experts', 'residentExperts', '将活跃专家保留在显存中以提升 MoE 推理速度（30/40 系大显存占用，按需关闭）')}
    ${commonSamplingFields(eid)}
  </div>
  <div class="field-hint mt12">Basalt 使用 .basalt 模型包：RTX 50 系选官方 Blackwell，RTX 40 系选 Ada 原生 sm_89 或 Ampere 通用，RTX 30 系选 Ampere 通用或 3060 整合包（已内置 cuBLAS DLL）。上下文建议：<b>RTX 20 系 (2080S 8GB 实测)</b>：变体选 <code>local-sm75</code> 并用「导入本地引擎」导入编译的 <code>bin/basalt</code>；推荐参数 <code>kv=int8</code>、<code>spec=4</code>、显存预留<b>留空</b>，16K/32K 实测 <b>76~81 t/s</b>（模型上下文原生 1M）；128K/256K 同样 <b>int8 + spec=4</b>（实测三暗号全中、57~65 t/s），256K 建议填 <code>kv-resident=32768</code>；<b>切勿用 fp16 KV</b>。视觉可设 <code>dynamic</code>（支持图像理解）。<br>其他显卡：16G 显存开 128K 可用 kv=nvfp4 + spec=16；开 256K 建议 spec=0；开 1M 建议 kv=zha + spec=0。</div>`;
}

function renderRunStatusPanel(eid) {
  const srv = getServerFor(eid);
  const st = getServerFor(eid);
  const stt = st.state || 'stopped';
  const badgeCls = stt === 'running' ? 'badge-green' : stt === 'starting' ? 'badge-yellow' : stt === 'error' ? 'badge-red' : '';
  const label = stt === 'running' ? (srv.ready ? '运行中 (就绪)' : '运行中') : stt === 'starting' ? '正在加载模型...' : stt === 'error' ? '启动失败' : '已停止';
  const baseUrl = srv.baseUrl || ('http://' + (getLaunchDraft(eid).host || '127.0.0.1') + ':' + (getLaunchDraft(eid).port || 8080));
  return `<div class="card">
    <div class="card-head flex between">
      <div class="card-title">${icon('server')} 服务状态</div>
      <span class="badge ${badgeCls}">${esc(label)}</span>
    </div>
    <div class="meta-grid mt12">
      <div class="meta-box"><div class="meta-box-label">进程 PID</div><div class="meta-box-val">${srv.pid || '—'}</div></div>
      <div class="meta-box"><div class="meta-box-label">运行模型</div><div class="meta-box-val" style="font-size:12px;word-break:break-all">${esc(srv.modelName || '—')}</div></div>
    </div>
    <div class="field-hint mt8 mono">接口地址: ${esc(baseUrl)}/v1 ${srv.baseUrl ? `<button class="btn btn-sm btn-ghost" data-action="copy-text" data-text="${esc(baseUrl)}">${icon('copy')}复制</button>` : ''}</div>
    ${srv.lastError ? `<div class="banner banner-err mt8">${esc(srv.lastError)}</div>` : ''}
    <div class="flex mt12">
      ${stt === 'running' || stt === 'starting'
        ? `<button class="btn btn-danger" style="flex:1" data-action="stop-server" data-engine="${eid}">${icon('stop')} 停止服务</button>`
        : `<button class="btn btn-primary" style="flex:1" data-action="start-server" data-engine="${eid}">${icon('play')} 一键启动 ${esc((getStatusFor(eid).meta || {}).shortName || eid)}</button>`}
      <button class="btn" data-action="open-webui" data-engine="${eid}" title="在浏览器打开接口文档 / Chat UI">${icon('globe')} Web UI</button>
    </div>
    ${stt === 'error' || (stt !== 'running' && srv.lastError) ? `<div class="mt8"><button class="btn btn-primary" style="width:100%" data-action="run-auto-repair" data-engine="${eid}" ${(state.doctorByEngine[eid] || {}).repairing ? 'disabled' : ''}>${icon('bolt')} ${(state.doctorByEngine[eid] || {}).repairing ? '正在自动修复并重启...' : '一键自动修复并重启（智能处理错误参数/端口/显存/路由）'}</button></div>` : ''}
  </div>`;
}

function renderPreviewWarnings() {
  const w = (state.preview && state.preview.warnings) || [];
  if (!w.length) return '';
  return w.map(x => `<div class="banner banner-warn mt8 small">${icon('shield')} ${esc(x)}</div>`).join('');
}

function renderTestChatCard(eid) {
  const srv = getServerFor(eid);
  const c = state.chatByEngine[eid] || { message: '你好，请用一句话介绍你自己。', maxTokens: 128 };
  return `<div class="card">
    <div class="card-head flex between">
      <div class="card-title">${icon('bolt')} 推理连通测试</div>
      <span class="badge ${srv.ready ? 'badge-green' : ''}">${srv.ready ? '可对话' : '需先启动服务'}</span>
    </div>
    <textarea class="input mt12" rows="2" data-chat-msg="${eid}" placeholder="输入测试消息...">${esc(c.message)}</textarea>
    <div class="flex mt8">
      <input class="input" style="width:110px" type="number" min="16" max="4096" value="${esc(c.maxTokens || 128)}" data-chat-max="${eid}" title="最大生成 token 数"/>
      <button class="btn btn-primary btn-sm grow" data-action="test-chat" data-engine="${eid}" ${srv.ready && !c.loading ? '' : 'disabled'}>${c.loading ? '生成中...' : '发送测试'}</button>
    </div>
    ${c.output ? `<div class="chat-out mt12">${esc(c.output)}</div>` : ''}
    ${c.stats ? `<div class="field-hint mt8">TTFT: ${esc(c.stats.ttftMs ?? c.stats.ttft ?? '—')} ms · 速度: ${esc(c.stats.tokensPerSec ?? '—')} tok/s</div>` : ''}
  </div>`;
}

async function refreshPreview() {
  const eid = state.activeEngineId;
  try {
    const mid = selectedRunModelId(eid);
    const res = await bridge.invoke('launch.preview', { engineId: eid, modelId: mid || undefined, activeModelId: mid, launch: getLaunchDraft(eid), hw: state.hardware });
    state.preview = res || { ok: false, error: '无返回' };
  } catch (e) {
    state.preview = { ok: false, error: e.message, warnings: [] };
  }
  const box = document.getElementById('cmdPreviewBox');
  if (box && state.page === 'run') {
    box.textContent = state.preview.error || state.preview.command || '';
    const wb = document.getElementById('previewWarnings');
    if (wb) wb.innerHTML = renderPreviewWarnings();
  }
}
let previewTimer = null;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(refreshPreview, 220);
}

/* ================= Strata 引擎族与组件面板 ================= */

function effectiveStrataFamily() {
  const d = getLaunchDraft('strata');
  if (d.strataFamily && d.strataFamily !== 'auto') return d.strataFamily;
  const mid = selectedRunModelId('strata');
  const last = mid && state.strataLastMatchByModel[mid];
  if (last && last.family) return last.family;
  for (const k of Object.keys(state.strataMatchCache)) {
    if (mid && k.startsWith(mid + '|')) {
      const dat = state.strataMatchCache[k].data;
      if (dat && dat.family) return dat.family;
    }
  }
  return 'qwen';
}

function currentStrataRouteGroup(family) {
  const mid = selectedRunModelId('strata');
  const last = mid && state.strataLastMatchByModel[mid];
  if (last && last.route && (!family || last.family === family)) {
    if (last.route.engineKind === 'shape' && last.route.shape) return { key: last.route.shape, label: last.route.shortLabel || last.route.shape, shape: last.route.shape };
  }
  const fams = state.strataFamilies.length ? state.strataFamilies : STRATA_FAMILY_META;
  const info = fams.find(f => f.id === family) || STRATA_FAMILY_META.find(f => f.id === family);
  if (info && info.engineKind === 'shape') return { key: info.shape, label: info.shortLabel || info.shape, shape: info.shape };
  return { key: 'generic', label: '通用主引擎 (strata-engine)', shape: '' };
}

function strataBackendBuildOptions() {
  const list = (state.strataEngineBuilds && Array.isArray(state.strataEngineBuilds.backends) && state.strataEngineBuilds.backends.length)
    ? state.strataEngineBuilds.backends
    : ['cuda', 'cpu', 'hip', 'sycl'];
  return [['auto', 'auto — 自动检测本机后端'], ...list.filter(b => b !== 'metal').map(b => [b, b])];
}

function renderStrataModelSizeInner() {
  const d = getLaunchDraft('strata');
  const fam = effectiveStrataFamily();
  const sizes = (state.strataModelSizes && state.strataModelSizes[fam]) || [];
  const modelId = selectedRunModelId('strata');
  const last = modelId && state.strataLastMatchByModel[modelId];
  const effSizes = sizes.length ? sizes : ((last && last.sizes) || []);
  let cur = String(d.modelSize || 'auto');
  if (!cur) cur = 'auto';
  const opts = [['auto', 'auto — 按模型文件自动识别构建']];
  for (const s of effSizes) opts.push([s, s]);
  if (cur !== 'auto' && !effSizes.includes(cur)) {
    opts.push([cur, `${cur}（非官方尺寸，将自动替换）`]);
  }
  const autoText = last && last.modelSize
    ? `当前 family ${esc(fam)} 可用构建共 ${effSizes.length} 个；自动识别将使用 <b>${esc(last.modelSize)}</b>${last.recommendedSize && last.recommendedSize !== last.modelSize ? '（族推荐 ' + esc(last.recommendedSize) + '）' : ''}`
    : `当前 family ${esc(fam)} 可用构建共 ${effSizes.length} 个；选 auto 时启动前自动按模型识别并借用合法 build 配置`;
  return `<label class="field-label"><span>模型构建版本 --model（build 预设）</span></label>
    <select class="input" id="strataModelSizeSelect" data-launch-field="modelSize" data-launch-engine="strata">
      ${opts.map(o => `<option value="${esc(o[0])}" ${o[0] === cur ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}
    </select>
    <div class="field-hint mt8">${autoText}</div>`;
}

function renderStrataEngineBuildInner() {
  const d = getLaunchDraft('strata');
  const fam = effectiveStrataFamily();
  const grpInfo = currentStrataRouteGroup(fam);
  const bInfo = state.strataEngineBuilds;
  const grp = bInfo && bInfo.groups ? bInfo.groups.find(g => g.group === grpInfo.key) : null;
  const list = grp ? grp.engines : [];
  let cur = String(d.strataEngineBuild || 'auto');
  if (!cur) cur = 'auto';
  const opts = [
    ['auto', 'auto — 保持当前已激活引擎（形状引擎按族自动匹配）'],
    ['newest', 'newest — 跟随最新正式版（启动前自动切到最新）']
  ];
  for (const e of list) {
    const tags = [`${e.version}`, e.backendTag || e.backend].filter(Boolean).join(' · ');
    const flags = [e.active ? '当前在用' : '', e.newest && !e.local ? '最新' : '', e.local ? '本地编译' : '', e.fits === false ? '不适配本机' : ''].filter(Boolean);
    opts.push([e.folder, `${tags}${flags.length ? '（' + flags.join('，') + '）' : ''}`]);
  }
  if (cur !== 'auto' && cur !== 'newest' && !list.some(e => e.folder === cur || e.version === cur)) {
    opts.push([cur, `${cur}（未在当前列表中，启动前校验）`]);
  }
  const activeDesc = bInfo && bInfo.activeBuilds && bInfo.activeBuilds[grpInfo.key]
    ? bInfo.activeBuilds[grpInfo.key].version
    : '';
  return `<label class="field-label"><span>引擎二进制构建版本（作用于 ${esc(grpInfo.label)}）</span></label>
    <select class="input" id="strataEngineBuildSelect" data-launch-field="strataEngineBuild" data-launch-engine="strata">
      ${opts.map(o => `<option value="${esc(o[0])}" ${o[0] === cur ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}
    </select>
    <div class="field-hint mt8">${state.strataBuildsLoading ? '正在读取已安装引擎构建...' : (activeDesc ? `该组件当前实际使用 v${esc(activeDesc)}；选具体构建后每次启动前会自动切换过去` : '加载组件状态后显示已安装构建；也可在下方组件卡片导入本地编译构建')}</div>`;
}

function refreshStrataBuildFieldsDom() {
  const b1 = document.getElementById('strataModelSizeFieldBox');
  if (b1) b1.innerHTML = renderStrataModelSizeInner();
  const b2 = document.getElementById('strataEngineBuildFieldBox');
  if (b2) b2.innerHTML = renderStrataEngineBuildInner();
  const bb = document.querySelector('[data-launch-field="strataBackendBuild"][data-launch-engine="strata"]');
  if (bb) {
    const curVal = String(getLaunchDraft('strata').strataBackendBuild || 'auto');
    const opts = strataBackendBuildOptions();
    if (!opts.some(o => o[0] === curVal)) opts.push([curVal, curVal]);
    bb.innerHTML = opts.map(o => `<option value="${esc(o[0])}" ${o[0] === curVal ? 'selected' : ''}>${esc(o[1])}</option>`).join('');
  }
}

function strataMatchKey(modelId, d) {
  return `${modelId || ''}|${(d && d.strataFamily) || 'auto'}|${(d && d.modelSize) || ''}`;
}

function renderStrataMatchBox() {
  const modelId = selectedRunModelId('strata');
  const d = getLaunchDraft('strata');
  const key = strataMatchKey(modelId, d);
  const entry = state.strataMatchCache[key];
  const model = state.models.find(m => m.id === modelId);
  if (!model) {
    return `<div class="banner banner-info mt12 small">未选择模型。选择 GGUF / .strata 模型后，这里会自动识别适用的 Strata 引擎族、组件与 --model 尺寸。</div>`;
  }
  let body = '';
  if (entry && entry.data) {
    const m = entry.data;
    const instBadge = m.installed === true
      ? `<span class="badge badge-green">组件已就绪</span>`
      : m.installed === false
        ? `<span class="badge badge-yellow">缺 ${esc(m.component)}（启动时自动下载）</span>`
        : `<span class="badge">组件状态未知</span>`;
    body = `<div class="flex flex-wrap mt8" style="gap:6px;align-items:center">
      <span class="badge badge-cyan">${esc(m.shortLabel || m.family)}</span>
      <span class="badge">--family ${esc(m.family)}</span>
      ${m.modelSize ? `<span class="badge badge-cyan">--model 构建 ${esc(m.modelSize)}</span>` : ''}
      ${m.quantSize ? `<span class="badge">文件量化 ${esc(m.quantSize)}</span>` : ''}
      <span class="badge ${m.engineKind === 'shape' ? 'badge-cyan' : ''}">${m.engineKind === 'shape' ? '形状专用引擎' : '通用主引擎'}</span>
      ${instBadge}
    </div>
    ${m.modelSizeAdjusted
      ? `<div class="field-hint mt8">构建调整说明：${esc(m.modelSizeReason || `本地量化 ${m.quantSize || m.requestedModelSize || ''} 非官方构建名，将自动借用同族构建 ${m.modelSize} 的配置`)}（custom-label 独立配置，不修改官方预设、不下载替换模型权重；也可在下方「模型构建版本 --model」手动改选）。</div>`
      : `<div class="field-hint mt8">启动将使用构建 build <b>${esc(m.modelSize || 'auto')}</b> 的运行配置（${(d.modelSize && d.modelSize !== 'auto') ? '手动指定' : '自动识别'}）。</div>`}
    <div class="field-hint mt8">组件包 <span class="mono">${esc(m.component)}</span></div>`;
  } else if (entry && entry.error && !entry.loading) {
    body = `<div class="field-hint mt8" style="color:var(--yellow)">引擎匹配查询失败：${esc(entry.error)}（仍可手动指定引擎族）</div>`;
  } else {
    body = `<div class="field-hint mt8">${entry && entry.loading ? '正在扫描模型元数据并匹配引擎族...' : '自动匹配引擎族中...'}</div>`;
  }
  return `<div class="mt8" style="border:1px solid rgba(52,211,153,.2);border-radius:10px;padding:10px 12px;background:rgba(52,211,153,.04)">
    <div class="flex between" style="gap:8px;flex-wrap:wrap">
      <div style="font-size:12px;font-weight:600;color:#a7f3d0">Strata 引擎路由 ${entry && entry.loading && entry.data ? '· 刷新中...' : ''}</div>
      <div class="flex" style="gap:6px">
        <button class="btn btn-sm btn-ghost" data-action="strata-refresh-match" title="重新扫描模型元数据并匹配引擎族">${icon('refresh')} 重识别</button>
        ${entry && entry.data && entry.data.installed === false ? `<button class="btn btn-sm btn-primary" data-action="strata-install-comp" data-family="${esc(entry.data.family)}" ${state.strataCompBusy ? 'disabled' : ''}>立即安装该组件</button>` : ''}
      </div>
    </div>
    ${body}
  </div>`;
}

let strataMatchTimer = null;
let strataCompLoadPromise = null;
function scheduleStrataMatchRefresh() {
  clearTimeout(strataMatchTimer);
  strataMatchTimer = setTimeout(() => refreshStrataMatch(), 320);
}
function refreshStrataMatchDom() {
  const box = document.getElementById('strataMatchBox');
  if (box) box.innerHTML = renderStrataMatchBox();
}
async function refreshStrataMatch({ force = false } = {}) {
  if (state.activeEngineId !== 'strata') return null;
  const modelId = selectedRunModelId('strata');
  const d = getLaunchDraft('strata');
  const key = strataMatchKey(modelId, d);
  const prev = state.strataMatchCache[key];
  if (!force && prev && (prev.loading || prev.data)) {
    if (prev.data && modelId) state.strataLastMatchByModel[modelId] = prev.data;
    refreshStrataBuildFieldsDom();
    return prev.data || null;
  }
  state.strataMatchCache[key] = { loading: true, data: prev ? prev.data : null };
  refreshStrataMatchDom();
  try {
    const r = await bridge.invoke('strata.matchModel', {
      modelId: modelId || undefined,
      launch: { strataFamily: d.strataFamily || 'auto', modelSize: d.modelSize || '' }
    });
    state.strataMatchCache[key] = { loading: false, data: r };
    if (r && modelId) state.strataLastMatchByModel[modelId] = r;
  } catch (e) {
    state.strataMatchCache[key] = { loading: false, error: e.message || String(e), data: prev ? prev.data : null };
  }
  refreshStrataMatchDom();
  refreshStrataBuildFieldsDom();
  return state.strataMatchCache[key].data || null;
}

function refreshStrataProgressDom() {
  const box = document.getElementById('strataCompProgress');
  if (box) box.innerHTML = renderStrataProgressHtml();
}
function refreshStrataCardDom() {
  const box = document.getElementById('strataEngineCardBox');
  if (box) box.innerHTML = renderStrataEngineCard();
  refreshStrataProgressDom();
}
function renderStrataProgressHtml() {
  const p = state.strataCompProgress;
  if (!p) return '';
  const isErr = p.stage === 'error' || p.status === 'error';
  const isPartial = p.stage === 'done-with-errors';
  const isCancel = p.stage === 'cancelled';
  const pct = Math.max(0, Math.min(100, Number(p.batch ? (p.overallPercent !== undefined ? p.overallPercent : p.percent) : p.percent) || 0));
  const barColor = isErr || isPartial ? 'background:var(--red)' : (isCancel ? 'background:#eab308' : '');
  const barStyle = isErr ? `width:100%;${barColor}` : `width:${pct}%;${barColor}`;
  const prefix = isErr ? '✕ ' : (p.stage === 'done' ? '✓ ' : (isPartial ? '⚠ ' : (isCancel ? '⊘ ' : '')));
  const textColor = isErr || isPartial ? 'color:var(--red)' : '';
  const subInfo = p.batch && p.batchIndex && p.stage !== 'done' && !isPartial && !isCancel
    ? ` <span class="mono">[包 ${p.batchIndex}/${p.batchTotal} · 当前包 ${Math.round(Number(p.percent) || 0)}% · 总进度 ${pct.toFixed(1)}%]</span>`
    : (!isErr && p.stage === 'download' ? `（${pct.toFixed(1)}%）` : '');
  return `<div class="mt12">
    <div class="progress-track"><div class="progress-bar" style="${barStyle}"></div></div>
    <div class="field-hint mt8" style="${textColor}">${prefix}${esc(p.message || '正在处理 Strata 引擎组件...')}${subInfo}</div>
  </div>`;
}

function strataUniquePackageStatus(ov) {
  const feedMap = new Map((ov && Array.isArray(ov.feedPlan) ? ov.feedPlan : []).map(f => [f.component, f]));
  const rows = [];
  const genericFeed = feedMap.get('strata-engine') || {};
  rows.push({
    component: 'strata-engine', shape: '', family: 'qwen', engineKind: 'generic',
    label: '通用主引擎（Qwen / Swift / Coder / Flash-Next）',
    ready: Boolean(ov && ov.genericUsable), activeVersion: (ov && ov.activeGenericVersion) || '',
    feedVersion: genericFeed.version || '', sizeLabel: genericFeed.sizeLabel || '', size: Number(genericFeed.size) || 0, available: genericFeed.available !== false
  });
  for (const s of (ov && Array.isArray(ov.shapes) ? ov.shapes : [])) {
    const fp = feedMap.get(s.component) || {};
    rows.push({
      component: s.component, shape: s.shape, family: s.family, engineKind: 'shape',
      label: s.label || s.family, ready: Boolean(s.usable && s.installedCount > 0), activeVersion: s.activeVersion || '', installedCount: s.installedCount || 0,
      feedVersion: fp.version || '', sizeLabel: fp.sizeLabel || '', size: Number(fp.size) || 0, available: fp.available !== false
    });
  }
  const readyCount = rows.filter(r => r.ready).length;
  const missing = rows.filter(r => !r.ready);
  const missingBytes = missing.reduce((sum, r) => sum + (r.size || 0), 0);
  const missingGB = (missingBytes / (1024 ** 3)).toFixed(2);
  return { rows, readyCount, totalCount: rows.length, missing, missingGB };
}

function renderStrataEngineCard() {
  const ov = state.strataComponents;
  const st = getStatusFor('strata');
  const famRows = (ov && Array.isArray(ov.shapes)) ? ov.shapes : [];
  const gens = (ov && Array.isArray(ov.genericEngines)) ? ov.genericEngines : [];
  const pkgInfo = strataUniquePackageStatus(ov);
  const fpOf = (comp) => (ov && Array.isArray(ov.feedPlan) ? ov.feedPlan.find(f => f.component === comp) : null) || null;
  const genFp = fpOf('strata-engine');
  const batchBusy = Boolean(state.strataBatchBusy || state.strataCompBusy);
  return `<div class="card mt16">
    <div class="card-head flex between" style="flex-wrap:wrap;gap:8px">
      <div>
        <div class="card-title">${icon('layers')} Strata 引擎族与版本组件 <span class="badge badge-cyan">手动切换 / 按模型自动判断</span></div>
        <div class="card-sub">不同模型族对应不同引擎包：通用 strata-engine 或专用形状引擎（q4-lite / glimmer / dsv41 / nemochonk / hy4 / inkling / ling32）。只需下载本机显卡对应的 cuda 后端包，不必下载其他平台/后端包；启动时会按模型文件自动匹配，缺失时自动补齐。</div>
      </div>
      <div class="flex flex-wrap" style="gap:6px">
        <button class="btn btn-sm" data-action="strata-import-pkg-file" ${batchBusy || state.strataCompLoading ? 'disabled' : ''} title="导入你自己下载的 Strata 引擎包（.tar.gz / .zip），离线校验包签名并安装；支持通用引擎和 dsv41 / glimmer / nemochonk 等各形状引擎包">${icon('folder')} 导入本地引擎包 (.tar.gz/.zip)</button>
        <button class="btn btn-sm btn-ghost" data-action="strata-refresh-components" ${state.strataCompLoading ? 'disabled' : ''}>${icon('refresh')} ${state.strataCompLoading ? '读取中...' : '刷新组件状态'}</button>
      </div>
    </div>
    <div class="field-hint mt8">本地编译的引擎目录可在下方「引擎二进制构建」区点「导入本地编译构建」导入（strata.exe + BUILD.json）。</div>
    <div id="strataCompProgress">${renderStrataProgressHtml()}</div>
    ${ov ? `<div class="mt12" style="border:1px solid rgba(148,163,184,.16);border-radius:10px;padding:12px 14px">
      <div class="flex flex-wrap" style="gap:16px;font-size:12.5px;align-items:center">
        <span><span class="field-hint">当前版本：</span><b>${esc(st.version || st.engineVersion || '-')}</b></span>
        <span><span class="field-hint">控制程序：</span><span class="mono">strata.cmd (Control)</span></span>
        <span style="word-break:break-all"><span class="field-hint">组件目录：</span><span class="mono">${esc(ov.componentsDir || '-')}</span></span>
      </div>
      <div class="mt12 flex flex-wrap" style="gap:8px;align-items:center">
        <span class="field-hint">已安装模型引擎：</span>
        ${pkgInfo.rows.filter(r => r.ready).map(r => `<span class="badge badge-green mono" style="font-size:12px;padding:4px 10px" title="${esc(r.label)} · 当前版本 v${esc(r.activeVersion || '-')}" data-comp-pill="${esc(r.component)}">${esc(r.component)}${r.activeVersion ? ` <span style="opacity:.75;font-size:11px">v${esc(r.activeVersion)}</span>` : ''}</span>`).join('') || '<span class="field-hint">暂未检测到已安装引擎组件</span>'}
      </div>
      ${pkgInfo.missing.length ? `<div class="mt8 flex flex-wrap" style="gap:8px;align-items:center">
        <span class="field-hint">未安装（点击标签直接在线下载）：</span>
        ${pkgInfo.missing.map(m => `<button class="btn btn-sm btn-ghost mono" style="font-size:12px;padding:3px 10px;height:26px;border-style:dashed" data-action="strata-install-comp" data-family="${esc(m.family)}" ${batchBusy ? 'disabled' : ''} title="在线下载安装 ${esc(m.component)}${m.feedVersion ? '（feed 最新 v' + esc(m.feedVersion) + '）' : ''}">+ ${esc(m.component)}</button>`).join('')}
      </div>` : ''}
    </div>` : ''}
    ${ov ? `<div class="mt12 flex between flex-wrap" style="gap:8px;border:1px solid rgba(52,211,153,.22);background:rgba(52,211,153,.05);border-radius:10px;padding:10px 12px">
      <div>
        <div style="font-size:12.5px;font-weight:600">本机引擎包就绪度：${pkgInfo.readyCount} / ${pkgInfo.totalCount} 已就绪
          ${pkgInfo.missing.length ? `<span class="badge badge-yellow">还缺 ${pkgInfo.missing.length} 个</span>` : `<span class="badge badge-green">全部就绪</span>`}
        </div>
        <div class="field-hint mt8">${pkgInfo.missing.length
          ? '未安装：' + pkgInfo.missing.map(m => m.component).join('、') + (pkgInfo.missingGB !== '0.00' ? `（补齐预计下载约 ${pkgInfo.missingGB} GB）` : '')
          : '所有模型族的专用引擎与通用引擎均已就绪，切换不同模型时会自动选用对应组件。'}</div>
      </div>
      <div class="flex flex-wrap" style="gap:6px">
        ${state.strataBatchBusy ? `<button class="btn btn-sm btn-danger" data-action="strata-cancel-install-all">取消批量下载</button>` : ''}
        <button class="btn btn-sm btn-primary" data-action="strata-install-missing-all" ${batchBusy || !pkgInfo.missing.length ? 'disabled' : ''}>${icon('download')} ${pkgInfo.missing.length ? `一键补齐缺失引擎（${pkgInfo.missing.length} 个${pkgInfo.missingGB !== '0.00' ? ' · 约 ' + pkgInfo.missingGB + ' GB' : ''}）` : '全部引擎已就绪'}</button>
        <button class="btn btn-sm" data-action="strata-install-update-all" ${batchBusy ? 'disabled' : ''} title="安装缺失项并将已装组件更新到官方源最新版本（已是正版最新版本号会自动跳过，不重复下载）">安装/检查更新全部 8 个组件</button>
      </div>
    </div>` : ''}
    ${ov && ov.feedPlanError ? `<div class="field-hint mt8">提示：暂未获取到在线 feed 包大小/版本信息（${esc(ov.feedPlanError)}），本地组件状态不受影响；下载安装时会自动重试并走代理/镜像。</div>` : ''}
    ${!ov
      ? (state.strataCompLoading
        ? `<div class="field-hint mt12">正在查询 Strata 引擎组件列表...</div>`
        : `<div class="banner ${st.installed ? 'banner-warn' : 'banner-info'} mt12">${st.installed ? esc('组件信息读取失败' + (state.strataComponentsError ? '：' + state.strataComponentsError : '')) : '当前尚未部署 Strata 引擎。部署 Strata 后即可在此管理各版本引擎组件，或点击右上角刷新重试。'}${!st.installed ? `<button class="btn btn-sm btn-primary" style="margin-left:10px" data-action="goto-env" data-engine="strata">去部署 / 导入 Strata</button>` : ''}</div>`)
      : `
      <div class="mt12" style="border:1px solid rgba(148,163,184,.14);border-radius:10px;padding:12px">
        <div class="flex between flex-wrap" style="gap:8px">
          <div>
            <div style="font-weight:600;font-size:13px">通用主引擎 <span class="mono field-hint">strata-engine</span></div>
            <div class="field-hint mt8">适用：Qwen3.8 / Flash-Next、Swift、Coder 等 Qwen 通用路由${genFp && genFp.version ? ` · feed 最新 v${esc(genFp.version)}${genFp.sizeLabel ? '（包 ' + esc(genFp.sizeLabel) + '）' : ''}` : ''}</div>
          </div>
          <div class="flex flex-wrap" style="gap:6px;align-items:center">
            ${ov.genericUsable ? `<span class="badge badge-green">可用 · 当前 v${esc(ov.activeGenericVersion || '-')}</span>` : `<span class="badge badge-yellow">未就绪</span>`}
            <button class="btn btn-sm" data-action="strata-use-engine" data-version="newest" ${state.strataCompBusy ? 'disabled' : ''} title="切换到通用主引擎最新版本（若 Strata 正在推理会先等待释放）">切换最新版</button>
            <button class="btn btn-sm btn-primary" data-action="strata-install-comp" data-family="qwen" ${state.strataCompBusy ? 'disabled' : ''}>${icon('download')} 下载/更新通用引擎</button>
          </div>
        </div>
        ${gens.length ? `<div class="flex flex-wrap mt8" style="gap:6px;align-items:center">
          <span class="field-hint">已安装版本：</span>
          ${gens.map(g => `<span class="flex" style="gap:4px;align-items:center;border:1px solid rgba(148,163,184,.18);border-radius:8px;padding:3px 8px">
            <span class="mono" style="font-size:12px">${esc(g.version)}${g.active ? ' ★' : ''}</span>
            ${g.variant ? `<span class="field-hint">${esc(g.variant)}</span>` : ''}
            ${!g.active ? `<button class="btn btn-sm btn-ghost" style="padding:0 6px;height:22px" data-action="strata-use-engine" data-version="${esc(g.version)}" ${state.strataCompBusy ? 'disabled' : ''}>切换</button>` : ''}
          </span>`).join('')}
        </div>` : '<div class="field-hint mt8">尚未检测到已安装的通用主引擎版本</div>'}
        <div class="field-hint mt8">提示：切换通用主引擎版本会触发引擎自检；若有 Strata 服务正在运行请先停止。</div>
      </div>
      <div class="mt12" style="font-weight:600;font-size:13px;margin-bottom:8px">形状专用引擎组件（按模型架构专用优化）</div>
      <div class="field-grid" style="gap:10px">
        ${famRows.map(s => `<div class="flex between" style="border:1px solid rgba(148,163,184,.14);border-radius:10px;padding:10px 12px;gap:8px">
          <div style="min-width:0">
            <div style="font-size:12.5px;font-weight:600">${esc(s.label || s.family)}</div>
            <div class="field-hint mono mt8">${esc(s.component)}${s.activeVersion ? ' · 当前 v' + esc(s.activeVersion) : ''}</div>
            ${fpOf(s.component) && fpOf(s.component).version ? `<div class="field-hint mt8">feed 最新 v${esc(fpOf(s.component).version)}${fpOf(s.component).sizeLabel ? ' · 包大小 ' + esc(fpOf(s.component).sizeLabel) : ''}${fpOf(s.component).variant ? ' · ' + esc(fpOf(s.component).variant) : ''}</div>` : ''}
            <div class="mt8">${s.usable && s.installedCount > 0 ? `<span class="badge badge-green">已就绪 (${s.installedCount})</span>` : s.installedCount > 0 ? `<span class="badge badge-yellow">已装但当前不可用</span>` : `<span class="badge">未安装</span>`}</div>
          </div>
          <div style="align-self:center">
            <button class="btn btn-sm ${s.usable && s.installedCount > 0 ? '' : 'btn-primary'}" data-action="strata-install-comp" data-family="${esc(s.family)}" ${state.strataCompBusy ? 'disabled' : ''}>${s.usable && s.installedCount > 0 ? '更新' : '下载安装'}</button>
          </div>
        </div>`).join('')}
      </div>`}
      ${renderStrataBuildsManageSection()}
  </div>`;
}

function renderStrataBuildsManageSection() {
  const bInfo = state.strataEngineBuilds;
  const groups = bInfo && Array.isArray(bInfo.groups) ? bInfo.groups : [];
  return `<div class="mt16" style="border-top:1px solid rgba(148,163,184,.16);padding-top:12px" id="strataBuildsManageBox">
    <div class="flex between flex-wrap" style="gap:8px">
      <div>
        <div style="font-weight:600;font-size:13px">引擎二进制构建（版本 / 后端 / 本地编译导入）</div>
        <div class="field-hint mt8">切换已安装构建或在启动参数里选定「引擎二进制构建版本」实现每次启动自动切换；也可导入自己编译的引擎目录（需含 strata.exe 与 BUILD.json，或在上方选定后端构建）${bInfo && bInfo.serving ? '<span class="badge badge-yellow">当前 Strata serving 中</span>' : ''}</div>
      </div>
      <div class="flex flex-wrap" style="gap:6px">
        <button class="btn btn-sm btn-ghost" data-action="strata-refresh-engine-builds" ${state.strataBuildsLoading ? 'disabled' : ''}>${icon('refresh')} ${state.strataBuildsLoading ? '读取中...' : '刷新构建列表'}</button>
        <button class="btn btn-sm btn-primary" data-action="strata-add-local-build" ${state.strataCompBusy ? 'disabled' : ''}>${icon('folder')} 导入本地编译构建</button>
      </div>
    </div>
    ${bInfo
      ? groups.map(g => `<div class="mt12" style="border:1px solid rgba(148,163,184,.14);border-radius:10px;padding:10px 12px">
          <div class="flex between flex-wrap" style="gap:6px">
            <div style="font-size:12.5px;font-weight:600">${esc(g.label || g.group)} <span class="mono field-hint">${esc(g.group)}</span></div>
            <div class="field-hint">当前解析构建：<span class="mono">${esc((bInfo.activeBuilds && bInfo.activeBuilds[g.group] && bInfo.activeBuilds[g.group].version) || '-')}</span></div>
          </div>
          <div class="flex flex-wrap mt8" style="gap:8px">
            ${g.engines.map(e => `<div class="flex flex-wrap" style="gap:6px;align-items:center;border:1px solid rgba(148,163,184,.18);border-radius:8px;padding:5px 8px">
              <div>
                <div class="mono" style="font-size:12px">${esc(e.version)}${e.active ? ' ★' : ''}</div>
                <div class="field-hint" style="font-size:11px">${esc(e.backendTag || e.backend)}${e.local ? ' · 本地编译' : ''}${!e.fits ? ' · 不适配' : ''}</div>
              </div>
              ${!e.active ? `<button class="btn btn-sm btn-ghost" style="height:26px;padding:0 8px" data-action="strata-use-build" data-group="${esc(g.group)}" data-shape="${esc(g.shape || '')}" data-folder="${esc(e.folder)}" data-backend="${esc(e.backend || '')}" ${state.strataCompBusy ? 'disabled' : ''}>立即切换</button>` : ''}
              <button class="btn btn-sm ${e.active ? 'btn-primary' : ''}" style="height:26px;padding:0 8px" data-action="strata-set-launch-build" data-group="${esc(g.group)}" data-shape="${esc(g.shape || '')}" data-folder="${esc(e.folder)}" data-backend="${esc(e.backend || '')}" title="写入启动参数：启动该引擎组模型时自动切到此构建">${e.active ? '启动用此构建' : '设为启动构建'}</button>
            </div>`).join('') || '<span class="field-hint">该组暂无已安装构建</span>'}
            ${g.group !== 'generic' ? `<button class="btn btn-sm btn-ghost" style="height:36px" data-action="strata-set-launch-build" data-group="${esc(g.group)}" data-shape="${esc(g.shape || '')}" data-folder="newest" data-backend="" title="启动该形状模型时跟随最新版（清除 pin）">恢复 newest</button>` : ''}
          </div>
        </div>`).join('')
      : `<div class="field-hint mt12">${state.strataBuildsLoading ? '正在读取引擎二进制构建列表...' : '点击右上角「刷新构建列表」查看所有已安装的二进制构建与后端类型'}</div>`}
  </div>`;
}

function ensureStrataPageData() {
  if (state.activeEngineId !== 'strata') return;
  if (!state.strataComponents && !state.strataCompLoading) loadStrataComponents(false);
  if (!state.strataEngineBuilds && !state.strataBuildsLoading) loadStrataEngineBuilds(false);
  refreshStrataMatch();
  refreshStrataBuildFieldsDom();
}

async function loadStrataEngineBuilds(force = false) {
  if (state.strataBuildsLoading && !force) return;
  state.strataBuildsLoading = true;
  refreshStrataBuildFieldsDom();
  try {
    const r = await bridge.invoke('strata.engineBuilds', { force: Boolean(force) });
    if (r) state.strataEngineBuilds = r;
  } catch (_) {
    // Strata may not be deployed yet; keep launch dropdowns usable via static sizes.
  } finally {
    state.strataBuildsLoading = false;
    if (state.page === 'run' && state.activeEngineId === 'strata') refreshStrataCardDom();
    refreshStrataBuildFieldsDom();
  }
}

async function loadStrataComponents(force = false) {
  if (strataCompLoadPromise) {
    if (!force) return strataCompLoadPromise;
    await strataCompLoadPromise.catch(() => {});
  }
  state.strataCompLoading = true;
  state.strataComponentsError = '';
  refreshStrataCardDom();
  strataCompLoadPromise = bridge.invoke('strata.components', { force })
    .then(r => { state.strataComponents = r; state.strataComponentsError = ''; return r; })
    .catch(e => {
      state.strataComponentsError = e.message || String(e);
      if (force) toast('读取 Strata 组件失败: ' + e.message, 'error');
      return null;
    })
    .finally(() => {
      state.strataCompLoading = false;
      strataCompLoadPromise = null;
      refreshStrataCardDom();
      if (state.strataComponents) {
        state.strataMatchCache = {};
        refreshStrataMatch();
      }
      refreshStrataBuildFieldsDom();
    });
  return strataCompLoadPromise;
}

/* ================= 模型雷达 ================= */

const RADAR_ENGINE_LABELS = { llamacpp: 'llama.cpp', strata: 'Strata', seppia: 'Seppia', basalt: 'Basalt' };
function radarEngLabel(eid) {
  return RADAR_ENGINE_LABELS[eid] || engineLabel(eid);
}
function markRadarLibraryFlags() {
  const lib = new Map(state.models.map(m => [String(m.path || '').toLowerCase(), m.id]));
  for (const it of state.radar.items) {
    const id = lib.get(String(it.path || '').toLowerCase());
    it.alreadyInLibrary = Boolean(id);
    it.existingModelId = id || '';
  }
}
function radarFilteredItems() {
  const r = state.radar;
  const q = (r.filterText || '').trim().toLowerCase();
  return r.items.filter(it => {
    if (r.hideAdded && it.alreadyInLibrary) return false;
    if (r.filterEngine !== 'all' && it.recommendedEngine !== r.filterEngine) return false;
    if (q && !(`${it.name} ${it.path}`.toLowerCase().includes(q))) return false;
    return true;
  });
}
function radarSelectedPaths() {
  const r = state.radar;
  return r.items.filter(it => r.selected[it.id]).map(it => it.path);
}
function renderRadarStatsHtml() {
  const r = state.radar;
  const running = r.status === 'running';
  const badgeCls = running ? 'badge-yellow' : r.status === 'done' ? 'badge-green' : r.status === 'error' ? 'badge-red' : r.status === 'cancelled' ? 'badge-cyan' : '';
  const statusText = { idle: '待扫描', running: '扫描中...', done: '扫描完成', error: '扫描异常', cancelled: '已取消' }[r.status] || r.status;
  const sec = r.elapsedMs ? Math.max(0, (r.elapsedMs / 1000)).toFixed(1) : '0';
  return `<div class="mt12">
    <div class="flex flex-wrap between" style="gap:8px;align-items:center">
      <div class="flex flex-wrap" style="gap:8px;align-items:center">
        <span class="badge ${badgeCls}">${statusText}</span>
        <span class="field-hint">已扫描目录 <b>${r.scannedDirs}</b> · 文件 <b>${r.scannedFiles}</b> · 发现模型 <b>${r.items.length}</b>${r.skippedDirs ? ` · 跳过无权限目录 ${r.skippedDirs}` : ''} · 用时 ${sec}s</span>
      </div>
      <div class="flex flex-wrap" style="gap:10px;font-size:12px">
        ${['llamacpp', 'strata', 'seppia', 'basalt'].map(eid => {
          const cnt = r.items.filter(i => i.recommendedEngine === eid).length;
          return cnt ? `<span>${radarEngLabel(eid)} 推荐 <b>${cnt}</b></span>` : '';
        }).join('')}
      </div>
    </div>
    ${running ? `<div class="progress-track mt8" style="height:5px"><div class="progress-bar" style="width:35%;animation:none"></div></div>
      <div class="field-hint mt8 mono" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">正在扫描: ${esc(r.currentDir || r.path)}</div>` : ''}
    ${!running && r.message && r.status !== 'idle' ? `<div class="field-hint mt8">${esc(r.message)}${r.status === 'done' && !r.items.length ? '（未发现 .gguf / .basalt / .strata / Safetensors 主模型，可尝试换更深的目录或检查路径）' : ''}</div>` : ''}
  </div>`;
}

function renderRadarToolbarHtml() {
  const r = state.radar;
  const running = r.status === 'running';
  const storeDir = (state.config && state.config.modelStoreDir) || '';
  return `<div class="card">
    <div class="card-head flex between" style="flex-wrap:wrap;gap:8px">
      <div>
        <div class="card-title">${icon('search')} 模型雷达扫描</div>
        <div class="card-sub">递归扫描指定文件夹或整个硬盘分区，自动识别主模型（合并分片、跳过 mmproj/草稿伴随文件），并匹配 llama.cpp / Strata / Seppia / Basalt 适用引擎</div>
      </div>
    </div>
    <div class="field mt12">
      <label class="field-label"><span>扫描路径（文件夹或硬盘根目录）</span><span class="field-hint">例如 D:\\ 或 D:\\AI\\Models</span></label>
      <div class="input-row">
        <input class="input mono" id="radarPathInput" value="${esc(r.path)}" placeholder="输入要扫描的文件夹路径或硬盘分区，如 D:\\" />
        <button class="btn" data-action="radar-pick-dir">${icon('folder')} 浏览</button>
        <button class="btn btn-primary" id="radarStartBtn" data-action="radar-start" ${running ? 'disabled' : ''}>${icon('search')} ${running ? '扫描中...' : '开始扫描'}</button>
        <button class="btn btn-danger" id="radarCancelBtn" data-action="radar-cancel" ${running ? '' : 'disabled'}>${icon('stop')} 取消</button>
      </div>
    </div>
    <div class="flex flex-wrap mt12" style="gap:8px;align-items:center">
      <span class="field-hint">快捷选择：</span>
      ${r.drives.map(d => `<button class="btn btn-sm" data-action="radar-start-path" data-path="${esc(d)}" ${running ? 'disabled' : ''}>${icon('cpu')} 扫描 ${esc(d)}</button>`).join('')}
      ${storeDir ? `<button class="btn btn-sm btn-ghost" data-action="radar-start-path" data-path="${esc(storeDir)}" ${running ? 'disabled' : ''}>默认模型目录</button>` : ''}
      <span class="field-hint" style="margin-left:8px">扫描深度</span>
      <select class="input" style="width:auto;padding:4px 8px" data-change="radar-max-depth" ${running ? 'disabled' : ''}>
        ${[['8', '8 层（快）'], ['20', '20 层（推荐）'], ['40', '40 层（深层）']].map(([v, l]) => `<option value="${v}" ${String(r.maxDepth) === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div id="radarStatsBox">${renderRadarStatsHtml()}</div>
  </div>`;
}

function renderRadarResultsHeaderHtml() {
  const r = state.radar;
  const filtered = radarFilteredItems();
  const selCount = r.items.filter(i => r.selected[i.id]).length;
  return `<div class="card-head flex between" style="flex-wrap:wrap;gap:10px">
    <div>
      <div class="card-title">扫描结果 <span class="badge badge-cyan">${filtered.length} / ${r.items.length}</span></div>
      <div class="card-sub">「去启动」会自动入库（如未添加）、切换适用引擎、填入本机硬件推荐参数并启动模型；也可以先「仅添加」到模型中心</div>
    </div>
    <div class="flex flex-wrap" style="gap:6px">
      <button class="btn btn-sm" data-action="radar-select-all" ${filtered.length ? '' : 'disabled'}>全选当前结果</button>
      <button class="btn btn-sm btn-ghost" data-action="radar-clear-select" ${selCount ? '' : 'disabled'}>清空选择</button>
      <button class="btn btn-sm btn-primary" data-action="radar-add-selected" ${selCount && !r.adding ? '' : 'disabled'}>${icon('plus')} 添加所选到模型库 (${selCount})</button>
    </div>
  </div>
  <div class="flex flex-wrap mt12" style="gap:10px;align-items:center">
    <select class="input" style="width:auto" data-change="radar-filter-engine">
      ${[['all', '全部推荐引擎'], ['llamacpp', '推荐 llama.cpp'], ['strata', '推荐 Strata'], ['seppia', '推荐 Seppia'], ['basalt', '推荐 Basalt']].map(([v, l]) => `<option value="${v}" ${r.filterEngine === v ? 'selected' : ''}>${l}</option>`).join('')}
    </select>
    <input class="input" style="flex:1;min-width:180px" id="radarFilterText" data-input="radar-filter-text" value="${esc(r.filterText)}" placeholder="按模型名称或路径关键词筛选..." />
    <label class="flex" style="gap:6px;font-size:12px;cursor:pointer;align-items:center">
      <input type="checkbox" data-change="radar-hide-added" ${r.hideAdded ? 'checked' : ''} style="accent-color:#22d3ee"/> 隐藏已在模型库的模型
    </label>
  </div>`;
}

function renderRadarTableHtml() {
  const r = state.radar;
  const list = radarFilteredItems();
  if (!list.length) {
    return `<div class="empty-state" style="padding:36px 16px">${r.items.length ? '当前筛选条件下没有匹配的模型' : (r.status === 'running' ? '正在扫描，发现的模型将实时显示在这里...' : '还没有扫描结果。请在上方输入文件夹或点击硬盘分区开始扫描。')}</div>`;
  }
  const badgeForLevel = lv => lv === 'ok' ? 'badge-green' : lv === 'warn' ? 'badge-yellow' : 'badge-red';
  return `<div class="file-table-wrap mt12" style="max-height:560px">
    <table class="file-table" style="font-family:inherit">
      <thead><tr>
        <th style="width:36px"></th>
        <th>模型与路径</th>
        <th>Strata 匹配</th>
        <th>适用引擎</th>
        <th>启动引擎</th>
        <th style="width:175px">操作</th>
      </tr></thead>
      <tbody>
        ${list.map(it => {
          const selEng = r.engineByItem[it.id] || it.recommendedEngine;
          const validEngs = it.engines.filter(e => e.level !== 'bad');
          const selList = validEngs.length ? validEngs : it.engines;
          return `<tr>
            <td><input type="checkbox" data-radar-check="${esc(it.id)}" ${r.selected[it.id] ? 'checked' : ''}/></td>
            <td style="font-family:inherit;max-width:330px">
              <div style="font-weight:600;font-size:12.5px;word-break:break-all">${esc(it.name)}</div>
              <div class="mono field-hint" style="font-size:11px;word-break:break-all">${esc(it.dir)}</div>
              <div class="flex flex-wrap mt8" style="gap:4px">
                <span class="badge">${FORMAT_LABEL[it.format] || it.format}</span>
                <span class="badge">${it.sizeGiB >= 1 ? it.sizeGiB.toFixed(1) + ' GiB' : fmtBytes(it.sizeBytes)}</span>
                ${it.shardInfo ? `<span class="badge">${esc(it.shardInfo)}</span>` : ''}
                ${it.missingCount ? `<span class="badge badge-red" title="${esc(it.missingSample.join(', '))}">缺 ${it.missingCount} 分片</span>` : ''}
                ${it.hasVision ? '<span class="badge badge-cyan" title="同目录存在 mmproj 视觉投影，可自动关联">视觉</span>' : ''}
                ${it.hasDrafter ? '<span class="badge badge-cyan" title="同目录存在草稿模型">草稿</span>' : ''}
                ${it.alreadyInLibrary ? '<span class="badge badge-green">已在模型库</span>' : ''}
              </div>
            </td>
            <td style="font-family:inherit;max-width:210px">
              ${it.strataMatch
                ? `<div style="font-size:12px">${esc(it.strataMatch.shortLabel)}</div>
                   <div class="flex flex-wrap mt8" style="gap:4px">
                     <span class="badge" title="Strata --family">${esc(it.strataMatch.family)}</span>
                     ${it.strataMatch.modelSize ? `<span class="badge" title="Strata --model">${esc(it.strataMatch.modelSize)}</span>` : ''}
                     ${it.strataMatch.installed === true ? '<span class="badge badge-green">组件已装</span>' : it.strataMatch.installed === false ? '<span class="badge badge-yellow" title="启动 Strata 时自动下载安装该组件">需装组件</span>' : ''}
                   </div>`
                : `<span class="field-hint">${it.format === 'gguf' ? '—' : '非 GGUF（不适用 Strata 模型族路由）'}</span>`}
            </td>
            <td style="font-family:inherit;min-width:190px">
              <div class="flex flex-wrap" style="gap:4px">
                ${it.engines.map(e => `<span class="badge ${badgeForLevel(e.level)}" title="${esc(e.reason)}">${radarEngLabel(e.engineId)}</span>`).join('')}
              </div>
              <div class="field-hint mt8" style="font-size:11px;line-height:1.4">${esc((it.engines.find(e => e.engineId === it.recommendedEngine) || {}).reason || '')}</div>
            </td>
            <td style="font-family:inherit">
              <select class="input" style="min-width:120px;padding:5px 8px" data-radar-engine="${esc(it.id)}">
                ${selList.map(e => `<option value="${e.engineId}" ${e.engineId === selEng ? 'selected' : ''}>${radarEngLabel(e.engineId)}</option>`).join('')}
              </select>
            </td>
            <td style="font-family:inherit">
              <div class="flex" style="gap:5px;flex-wrap:wrap">
                ${!it.alreadyInLibrary ? `<button class="btn btn-sm" data-action="radar-add-one" data-id="${esc(it.id)}" ${r.adding ? 'disabled' : ''}>仅添加</button>` : ''}
                <button class="btn btn-sm btn-primary" data-action="radar-go-start" data-id="${esc(it.id)}" ${it.missingCount || r.adding ? 'disabled' : ''} title="${it.missingCount ? '模型缺少分片，无法启动' : '自动添加并切换引擎启动'}">去启动</button>
              </div>
            </td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  </div>`;
}

function renderRadarDynamicHtml() {
  const r = state.radar;
  if (!r.items.length && r.status === 'idle') {
    return `<div class="card mt16"><div class="empty-state" style="padding:40px 16px">
      <div style="font-size:15px;font-weight:600;margin-bottom:8px">模型雷达待命中</div>
      <div class="field-hint">支持扫描指定模型文件夹或整个硬盘分区（如 C:\\、D:\\），自动合并多卷 GGUF 分片并过滤视觉投影/草稿伴随文件</div>
    </div></div>`;
  }
  return `<div class="card mt16">
    <div id="radarResultsHead">${renderRadarResultsHeaderHtml()}</div>
    <div id="radarTableWrap">${renderRadarTableHtml()}</div>
  </div>`;
}

function renderRadarPage() {
  return renderRadarToolbarHtml() + `<div id="radarDynamicWrap">${renderRadarDynamicHtml()}</div>`;
}
function refreshRadarResultsDom({ head = true } = {}) {
  const box = document.getElementById('radarDynamicWrap');
  if (box) { box.innerHTML = renderRadarDynamicHtml(); return; }
}
function refreshRadarScanButtonsDom() {
  const sb = document.getElementById('radarStartBtn');
  if (sb) { sb.disabled = state.radar.status === 'running'; sb.innerHTML = `${icon('search')} ${state.radar.status === 'running' ? '扫描中...' : '开始扫描'}`; }
  const cb = document.getElementById('radarCancelBtn');
  if (cb) cb.disabled = state.radar.status !== 'running';
  const stats = document.getElementById('radarStatsBox');
  if (stats) stats.innerHTML = renderRadarStatsHtml();
}

let radarTableTimer = null;
function scheduleRadarTableRefresh() {
  clearTimeout(radarTableTimer);
  radarTableTimer = setTimeout(() => { if (state.page === 'radar') refreshRadarResultsDom(); }, 500);
}

function applyRadarStatusSnapshot(s, { appendNew = false, newItems } = {}) {
  if (!s) return;
  const r = state.radar;
  r.scanId = s.scanId || r.scanId;
  r.status = s.status || 'idle';
  if (s.path) r.path = s.path;
  r.scannedDirs = s.scannedDirs || 0;
  r.scannedFiles = s.scannedFiles || 0;
  r.skippedDirs = s.skippedDirs || 0;
  r.currentDir = s.currentDir || '';
  r.message = s.message || '';
  r.startedAt = s.startedAt || 0;
  r.elapsedMs = s.elapsedMs || (r.startedAt ? Date.now() - r.startedAt : 0);
  if (!appendNew) {
    if (Array.isArray(s.items)) r.items = s.items;
  } else if (Array.isArray(newItems) && newItems.length) {
    const ids = new Set(r.items.map(i => i.id));
    for (const it of newItems) if (!ids.has(it.id)) r.items.push(it);
  }
  for (const it of r.items) {
    if (!r.engineByItem[it.id]) r.engineByItem[it.id] = it.recommendedEngine;
  }
  markRadarLibraryFlags();
}

async function ensureRadarPageData() {
  const r = state.radar;
  if (!r.drivesLoaded) {
    try {
      const res = await bridge.invoke('radar.drives');
      r.drives = res.drives || [];
      r.drivesLoaded = true;
      if (state.page === 'radar' && !document.getElementById('radarPathInput')) renderPage();
    } catch (_) {}
  }
  try {
    const s = await bridge.invoke('radar.getStatus');
    if (s && s.status !== 'idle') applyRadarStatusSnapshot(s);
    if (state.page === 'radar') { refreshRadarScanButtonsDom(); refreshRadarResultsDom(); }
  } catch (_) {}
}

async function startRadarScan(pathValue) {
  const r = state.radar;
  const p = String(pathValue !== undefined ? pathValue : r.path || '').trim();
  if (!p) { toast('请输入要扫描的文件夹路径或硬盘分区', 'error'); return; }
  r.path = p;
  const inp = document.getElementById('radarPathInput');
  if (inp) inp.value = p;
  try {
    const res = await bridge.invoke('radar.startScan', { path: p, maxDepth: parseInt(r.maxDepth, 10) || 20 });
    r.scanId = res.scanId;
    r.status = 'running';
    r.items = [];
    r.selected = {};
    r.message = '';
    r.currentDir = p;
    r.scannedDirs = 0; r.scannedFiles = 0;
    r.startedAt = Date.now(); r.elapsedMs = 0;

    refreshRadarScanButtonsDom();
    if (state.page === 'radar') refreshRadarResultsDom();
  } catch (e) {
    toast('启动扫描失败: ' + e.message, 'error');
  }
}

async function addRadarPathsToLibrary(paths) {
  if (!paths.length) { toast('请先勾选要添加的模型', 'error'); return null; }
  const r = state.radar;
  r.adding = true;
  if (state.page === 'radar') refreshRadarResultsDom();
  try {
    const res = await bridge.invoke('radar.addModels', { paths });
    state.models = res.models || state.models;
    for (const p of paths) {
      const it = r.items.find(x => x.path === p);
      if (it) r.selected[it.id] = false;
    }
    markRadarLibraryFlags();
    if (res.errors && res.errors.length) {
      toast(`已添加 ${res.addedCount} 个模型，${res.errors.length} 个失败（${res.errors[0].error}）`, 'error');
    } else {
      toast(`已添加 ${res.addedCount} 个模型到模型库`, 'ok');
    }
    return res;
  } catch (e) {
    toast('添加模型失败: ' + e.message, 'error');
    return null;
  } finally {
    r.adding = false;
    if (state.page === 'radar') { refreshRadarScanButtonsDom(); refreshRadarResultsDom(); }
    updateTopbar();
  }
}

async function switchEngineAndLaunch(target, mid, { recommend = true, autoStart = true } = {}) {
  if (!ENGINE_IDS.includes(target)) throw new Error('未知引擎: ' + target);
  state.activeEngineId = target;
  state.config.activeEngineId = target;
  await bridge.invoke('config.setActiveEngine', { engineId: target }).catch(() => {});
  bridge.invoke('engines.setActive', { engineId: target }).catch(() => {});
  if (mid) {
    state.runModelByEngine[target] = mid;
    state.config.activeModelId = mid;
    await bridge.invoke('models.selectActive', { id: mid }).catch(() => {});
  }
  if (recommend) {
    try { await bridge.invoke('launch.recommendHardware', { engineId: target, modelId: mid || undefined, forceHardware: true }); } catch (_) {}
  }
  state.config = await bridge.invoke('config.get');
  delete state.launchDrafts[target];
  refreshEngineStatuses().catch(() => {});
  if (state.page !== 'run') navigate('run'); else { renderPage(); refreshPreview(); }
  if (target === 'strata') ensureStrataPageData();
  if (autoStart) await startServerFor(target);
}

async function loadServerLogs(eid) {
  try {
    const txt = await bridge.invoke('server.logs', { engineId: eid });
    state.logsByEngine[eid] = String(txt || '').split(/\r?\n/).filter(Boolean).slice(-300);
    const term = document.getElementById('runLogTerm');
    if (term && term.dataset.engine === eid) { term.textContent = state.logsByEngine[eid].join('\n'); term.scrollTop = term.scrollHeight; }
  } catch (_) {}
}

async function startServerFor(eid) {
  try {
    const mid = selectedRunModelId(eid);
    if (!mid) throw new Error('请先选择一个与该引擎兼容的本地模型');
    toast('正在启动 ' + eid + ' 推理服务...');
    await bridge.invoke('server.start', { engineId: eid, activeModelId: mid, launchOverrides: getLaunchDraft(eid) });
  } catch (e) {
    toast('启动失败: ' + e.message, 'error');
    await syncServers();
    runDiagnoseFor(eid, { silent: true, minIntervalMs: 0 });
    return;
  }
  await syncServers();
}
async function stopServerFor(eid) {
  try {
    await bridge.invoke('server.stop', { engineId: eid });
    toast('已发送停止指令', 'ok');
  } catch (e) { toast('停止失败: ' + e.message, 'error'); }
  await syncServers();
}
async function syncServers() {
  try {
    const all = {};
    for (const id of ENGINE_IDS) {
      all[id] = await bridge.invoke('server.status', { engineId: id });
      state.logsByEngine[id] = String(all[id].logs || '').split(/\r?\n/).filter(Boolean).slice(-300);
    }
    state.servers = all;
  } catch (_) {}
  updateTopbar(); updateSidebar();
  if (state.page === 'run') {
    const p = document.getElementById('runStatusPanel');
    if (p) p.innerHTML = renderRunStatusPanel(state.activeEngineId);
  }
}

async function openWebUi(eid) {
  const srv = getServerFor(eid);
  const host = srv.baseUrl || `http://${getLaunchDraft(eid).host === '0.0.0.0' ? '127.0.0.1' : (getLaunchDraft(eid).host || '127.0.0.1')}:${getLaunchDraft(eid).port || 8080}`;
  // Strata 与 llama.cpp 的聊天网页都在根路径 /；Strata 没有 /docs（会 404）。
  const target = (eid === 'seppia' || eid === 'strata' || eid === 'llamacpp' || eid === 'basalt') ? host : (host.replace(/\/$/, '') + '/docs');
  try {
    if (eid === 'llamacpp' && !srv.ready) { await bridge.invoke('app.openExternal', { url: host }); return; }
    await bridge.invoke('app.openExternal', { url: target });
  } catch (e) { toast(e.message, 'error'); }
}

/* ================= 模型中心 ================= */

function renderModelStoreBar() {
  const dir = state.config.modelStoreDir || '';
  return `<div class="card mb16">
    <div class="flex between flex-wrap" style="gap:12px">
      <div style="flex:1;min-width:320px">
        <div class="field-label mb8"><span>${icon('folder')} 模型默认保存目录</span><span class="field-hint">所有在线下载默认保存到该目录，也可在单次下载时单独指定目录</span></div>
        <div class="input-row">
          <input class="input mono" id="modelStoreDirInput" value="${esc(dir)}" placeholder="选择或输入模型库目录"/>
          <button class="btn" data-action="pick-store-dir">${icon('folder')} 浏览</button>
          <button class="btn btn-primary" data-action="save-store-dir">保存</button>
        </div>
      </div>
      <div class="flex flex-wrap" style="align-self:flex-end">
        <button class="btn" data-action="add-local-model">${icon('plus')} 添加本地模型</button>
        <button class="btn" data-action="scan-model-dir">${icon('search')} 扫描目录</button>
        <button class="btn" data-action="open-direct-modal">${icon('link')} 直链下载</button>
        <button class="btn btn-primary" data-action="open-repo-modal-empty">${icon('globe')} 在线下载模型</button>
      </div>
    </div>
  </div>`;
}

function renderModelsPage() {
  return `
    ${renderModelStoreBar()}
    <div class="tabs-bar">
      <div class="tabs" style="margin-bottom:0">
        <button class="tab-btn ${state.modelTab === 'local' ? 'active' : ''}" data-action="model-tab" data-tab="local">本地模型库 (${state.models.length})</button>
        <button class="tab-btn ${state.modelTab === 'catalog' ? 'active' : ''}" data-action="model-tab" data-tab="catalog">按引擎推荐下载</button>
      </div>
      ${state.modelTab === 'local' ? `<div class="flex flex-wrap">
        <select class="input" style="width:auto" data-change="model-filter-format">
          <option value="all">全部格式</option>
          ${Object.keys(FORMAT_LABEL).map(f => `<option value="${f}" ${state.modelFilterFormat === f ? 'selected' : ''}>${FORMAT_LABEL[f]}</option>`).join('')}
        </select>
        <select class="input" style="width:auto" data-change="model-filter-engine">
          <option value="all">全部兼容引擎</option>
          ${ENGINE_IDS.map(e => `<option value="${e}" ${state.modelFilterEngine === e ? 'selected' : ''}>仅看兼容 ${e}</option>`).join('')}
        </select>
      </div>` : ''}
    </div>
    ${state.modelTab === 'local' ? renderLocalModelsList() : renderCatalogTab()}
    <div class="card mt16">
      <div class="card-head flex between">
        <div>
          <div class="card-title">${icon('download')} 下载任务管理 (${state.downloads.length})</div>
          <div class="card-sub">支持断点续传、运行中随时取消（可自动清理 .part 残留）、完成后删除记录或彻底删除文件</div>
        </div>
        <button class="btn btn-sm" data-action="refresh-downloads">${icon('refresh')} 刷新</button>
      </div>
      <div id="downloadsPanel" class="mt12">${renderDownloadsHtml()}</div>
    </div>`;
}

function renderLocalModelsList() {
  const list = state.models.filter(m => {
    if (state.modelFilterFormat !== 'all' && m.format !== state.modelFilterFormat) return false;
    if (state.modelFilterEngine !== 'all') {
      const comp = Array.isArray(m.compatibleEngines) ? m.compatibleEngines : [];
      if (!comp.includes(state.modelFilterEngine)) return false;
    }
    return true;
  });
  if (!list.length) {
    return `<div class="card"><div class="empty-state">暂无符合条件的本地模型。点击右上角「添加本地模型」「扫描目录」或「在线下载模型」开始。<br/>支持 GGUF、.strata、.basalt、Safetensors 目录。</div></div>`;
  }
  return `<div class="grid grid-2">${list.map(m => {
    const active = state.config.activeModelId === m.id;
    const compEngines = m.compatibleEngines || [];
    return `<div class="model-card ${active ? 'active' : ''}" style="padding:14px">
      <div class="flex between">
        <div class="model-name">${esc(m.name)}</div>
        <span class="badge ${m.missing ? 'badge-red' : active ? 'badge-green' : ''}">${m.missing ? '文件已丢失' : active ? '默认模型' : (m.sizeGiB || 0) + ' GiB'}</span>
      </div>
      <div class="model-path mt8">${esc(m.path)}</div>
      <div class="mt8">
        <span class="fmt-tag ${esc(m.format)}">${FORMAT_LABEL[m.format] || m.format}</span>
        ${m.family ? `<span class="badge">${esc(m.family)}</span> ` : ''}
        ${compEngines.map(e => `<span class="fmt-tag eng" title="兼容引擎">适配 ${esc(e)}</span>`).join('')}
      </div>
      <div class="field-hint mt8">${esc(m.shardInfo || '')}${m.visionPath ? ' · 含视觉伴随模型' : ''}</div>
      <div class="model-card-foot">
        ${!active ? `<button class="btn btn-sm" data-action="select-default-model" data-id="${esc(m.id)}">${icon('check')} 设为默认</button>` : ''}
        ${m.missing ? '' : `<button class="btn btn-sm btn-ghost" data-action="goto-run-with-model" data-id="${esc(m.id)}" data-engine="${esc(compEngines[0] || state.activeEngineId)}">${icon('play')} 去运行</button>`}
        <button class="btn btn-sm btn-ghost" data-action="remove-model-record" data-id="${esc(m.id)}">仅从列表移除</button>
        <button class="btn btn-sm btn-danger" data-action="open-delete-model" data-id="${esc(m.id)}">${icon('trash')} 删除磁盘文件</button>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function renderCatalogTab() {
  const eid = state.activeEngineId;
  const cat = state.catalogs[eid] || [];
  return `<div>
    <div class="engine-switch-grid mb16">${state.engines.map(x => engineCardHtml(getStatusFor(x.id), x.id === eid, 'select-catalog-engine')).join('')}</div>
    <div class="grid grid-2">
      ${cat.map(group => `<div class="card">
        <div class="card-head">
          <div class="card-title">${esc(group.family)}</div>
          <div class="card-sub mt8">${esc(group.desc || '')}</div>
          <div class="flex flex-wrap mt8">${(group.tags || []).map(t => `<span class="badge badge-cyan">${esc(t)}</span>`).join('')}</div>
        </div>
        <div class="col-stack mt12">
          ${(group.options || []).map(opt => `<button class="btn btn-sm" style="justify-content:space-between;width:100%" data-action="open-catalog-repo" data-repo="${esc(opt.repo)}" data-subdir="${esc(opt.subdir || '')}" data-mproj="${esc(opt.mmproj || '')}" data-group-match="${esc(opt.groupMatch || '')}" data-quant="${esc(opt.quantHint || '')}">
            <span>${icon('download')} ${esc(opt.label)}</span><span class="mono small" style="opacity:.75">${esc(opt.repo)}</span>
          </button>`).join('')}
        </div>
      </div>`).join('')}
    </div>
  </div>`;
}

const DL_STATUS_LABEL = {
  running: ['下载中', 'badge-cyan'], cancelling: ['正在取消...', 'badge-yellow'],
  cancelled: ['已取消', 'badge-yellow'], done: ['已完成', 'badge-green'], error: ['出错', 'badge-red']
};

function renderDownloadsHtml() {
  if (!state.downloads.length) return '<div class="empty-state">暂无下载任务记录</div>';
  return state.downloads.slice().reverse().map(t => {
    const [lbl, cls] = DL_STATUS_LABEL[t.status] || [t.status, ''];
    const pct = Math.max(0, Math.min(100, Number(t.overallPercent) || 0));
    const title = t.direct ? ('直链下载 (' + (t.totalFiles || 1) + ' 个文件)') : t.repo;
    const running = t.status === 'running' || t.status === 'cancelling';
    const cleanedInfo = (t.cleanedUp && typeof t.cleanedUp === 'object' && t.cleanedUp.removed) ? ` · 已清理 ${t.cleanedUp.removed} 个残留文件 (${fmtBytes(t.cleanedUp.freedBytes)})` : '';
    return `<div class="dl-task">
      <div class="dl-head">
        <div class="grow">
          <div class="dl-name">${esc(title)} <span class="badge ${cls}" style="margin-left:6px">${lbl}</span> <span class="ver-pill" style="margin-left:4px">${fmtBytes(t.completedFilesBytes || 0)} / ${fmtBytes(t.totalBytes || 0)}</span></div>
          <div class="dl-path">保存位置: ${esc(t.targetDir || '')}${t.currentFile ? ' · 当前: ' + esc(t.currentFile) : ''}</div>
        </div>
        <div class="mono small">${t.speedMBs && t.status === 'running' ? esc((t.speedMBs > 0 && t.speedMBs < 1 ? t.speedMBs.toFixed(2) : t.speedMBs.toFixed(1))) + ' MB/s · ' : ''}${pct.toFixed(1)}% (${t.completedFiles || 0}/${t.totalFiles || 0})</div>
      </div>
      <div class="progress-track mt8"><div class="progress-bar" style="width:${pct}%"></div></div>
      ${t.status === 'running' && (t.activeSource || t.statusMessage) ? `<div class="field-hint mt8">${t.activeSource ? '当前源: ' + esc(t.activeSource) : ''}${t.statusMessage ? (t.activeSource ? ' · ' : '') + esc(t.statusMessage) : ''}</div>` : ''}
      ${t.error ? `<div class="small" style="color:#f87171;margin-top:6px">${esc(t.error)}${cleanedInfo}</div>` : (cleanedInfo ? `<div class="field-hint mt8">${cleanedInfo}</div>` : '')}
      <div class="dl-actions">
        ${t.status === 'running' ? `
          <button class="btn btn-sm btn-danger" data-action="dl-cancel" data-id="${esc(t.id)}" data-clean="0">${icon('stop')} 取消下载</button>
          <button class="btn btn-sm btn-danger" data-action="dl-cancel" data-id="${esc(t.id)}" data-clean="1">${icon('trash')} 取消并清理残留</button>` : ''}
        ${t.status === 'cancelling' ? `<button class="btn btn-sm" disabled>正在中止并收尾...</button>` : ''}
        ${!running ? `
          <button class="btn btn-sm" data-action="dl-clean" data-id="${esc(t.id)}">清理残留文件</button>
          <button class="btn btn-sm" data-action="dl-delete" data-id="${esc(t.id)}" data-del="0">删除任务记录</button>
          <button class="btn btn-sm btn-danger" data-action="dl-delete" data-id="${esc(t.id)}" data-del="1">${icon('trash')} 删除记录并清除文件</button>` : ''}
      </div>
    </div>`;
  }).join('');
}
function refreshDownloadsPanel() {
  const p = document.getElementById('downloadsPanel');
  if (p) p.innerHTML = renderDownloadsHtml();
  else if (state.page === 'models') {
    const idx = document.querySelectorAll('#pageContent .card');
    if (!idx.length) renderPage();
  }
}

function openDeleteModelModal(id) {
  const m = state.models.find(x => x.id === id);
  if (!m) return;
  openModal(`<div class="modal-head"><div class="modal-title">删除模型文件确认</div><button class="btn btn-sm btn-ghost" data-action="close-modal">✕</button></div>
    <div class="modal-body">
      <div class="banner banner-err">${icon('shield')} 此操作会真实删除磁盘上的模型文件，删除后不可恢复！</div>
      <div class="card" style="background:rgba(15,23,42,.6)">
        <div class="model-name">${esc(m.name)}</div>
        <div class="model-path">${esc(m.path)}</div>
      </div>
      <label class="check-line" style="display:flex;padding:8px;border:1px solid rgba(148,163,184,.2);border-radius:8px">
        <input type="radio" name="delMode" value="files" checked/>
        <span><b>仅删除模型权重文件</b>（安全推荐，保留目录及其他配置/非权重文件，移除模型库记录）</span>
      </label>
      <label class="check-line" style="display:flex;padding:8px;border:1px solid rgba(148,163,184,.2);border-radius:8px">
        <input type="radio" name="delMode" value="folder"/>
        <span><b>删除整个模型所在目录</b>（仅限纯模型目录或模型库内目录；系统安全保护禁止删除模型库根目录）</span>
      </label>
      <label class="check-line"><input type="checkbox" id="delIncludeSidecars"/> 同时删除关联的视觉投影伴随文件 (mmproj GGUF)</label>
    </div>
    <div class="modal-foot">
      <button class="btn" data-action="close-modal">取消</button>
      <button class="btn btn-danger" data-action="confirm-delete-model" data-id="${esc(m.id)}">${icon('trash')} 确认删除</button>
    </div>`);
}

/* ================= 在线仓库下载弹窗 ================= */

function openRepoModal(repo, subdir, mmproj, opts = {}) {
  if (typeof repo === 'object' && repo !== null) {
    opts = repo; repo = opts.repo || ''; subdir = opts.subdir || ''; mmproj = opts.mmproj || opts.mproj || '';
  }
  state.repoModal = {
    repo: repo || '',
    source: opts.source || (state.config.network && state.config.network.modelSource) || 'auto',
    loading: false, error: '', data: null,
    selected: new Set(),
    activeGroup: '', textFilter: '', formatFilter: 'all',
    subdirLabel: subdir || '', targetDir: '', flat: false,
    includeMmproj: Boolean(mmproj), mmprojPath: mmproj || '',
    groupMatch: opts.groupMatch || '', quantHint: opts.quantHint || opts.quant || '',
    searchQuery: '', searching: false, searchResults: []
  };
  renderRepoModal();
  if (repo) browseRepoModal();
}
window.openRepoModal = openRepoModal;

function renderRepoModal() {
  const r = state.repoModal;
  if (!r) return;
  const srcs = [['auto', '自动多源回退'], ['modelscope', 'ModelScope 魔搭'], ['huggingface', 'HuggingFace'], ['hf-mirror', 'HF-Mirror 镜像']];
  openModal(`<div class="modal-head">
      <div class="modal-title">${icon('globe')} 在线浏览与选择下载模型文件</div>
      <button class="btn btn-sm btn-ghost" data-action="close-modal">✕</button>
    </div>
    <div class="modal-body">
      <div class="card" style="background:rgba(15,23,42,.45)">
        <div class="flex flex-wrap">
          <input class="input grow" id="repoInput" style="min-width:260px" value="${esc(r.repo)}" placeholder="输入 org/repo 或粘贴 HuggingFace / ModelScope 完整链接"/>
          <select class="input" id="repoSourceSel" style="width:180px">${srcs.map(([v, l]) => `<option value="${v}" ${r.source === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <button class="btn btn-primary" data-action="repo-browse" ${r.loading ? 'disabled' : ''}>${r.loading ? '查询中...' : icon('search') + ' 查询仓库'}</button>
        </div>
        <div class="flex mt12" style="gap:8px">
          <input class="input" id="repoSearchInput" placeholder="不知道仓库名？输入模型名关键词搜索 HuggingFace（如 Qwen3.5 GGUF）" value="${esc(r.searchQuery)}"/>
          <button class="btn" data-action="repo-search" ${r.searching ? 'disabled' : ''}>${r.searching ? '搜索中...' : '搜索仓库'}</button>
        </div>
        ${r.searchResults.length ? `<div class="mt8" style="max-height:150px;overflow:auto;border:1px solid rgba(148,163,184,.14);border-radius:8px;padding:4px">
          ${r.searchResults.map(s => `<div class="flex between" style="padding:5px 8px;border-bottom:1px solid rgba(148,163,184,.06)">
            <button class="btn btn-sm btn-ghost" style="text-align:left" data-action="repo-pick-search" data-repo="${esc(s.id)}">${icon('cube')} ${esc(s.id)}</button>
            <span class="field-hint">↓ ${Number(s.downloads || 0).toLocaleString()} · ♥ ${s.likes || 0}</span>
          </div>`).join('')}
        </div>` : ''}
      </div>
      <div id="repoModalBody">${renderRepoBodyHtml()}</div>
    </div>
    <div class="modal-foot" id="repoModalFoot">${renderRepoFootHtml()}</div>`, 'modal-xl');
}

function filteredRepoFiles(r) {
  if (!r.data || !r.data.files) return [];
  const q = r.textFilter.trim().toLowerCase();
  const fm = r.formatFilter;
  return r.data.files.filter(f => {
    const p = f.path.toLowerCase();
    if (fm !== 'all' && !p.endsWith('.' + fm)) return false;
    if (q && !p.includes(q)) return false;
    return true;
  });
}

function renderRepoBodyHtml() {
  const r = state.repoModal;
  if (r.error) return `<div class="banner banner-err">${esc(r.error)}</div>`;
  if (!r.data) return `<div class="empty-state">${r.loading ? '正在连接源站获取仓库文件列表（多源自动回退）...' : '输入仓库名后点击「查询仓库」。支持 GGUF 量化、.basalt 包、.strata 原生包、Safetensors 以及仓库内任意文件自由勾选。'}</div>`;
  const d = r.data;
  const groups = d.dirs || [];
  const flist = filteredRepoFiles(r);
  return `
    <div class="flex between flex-wrap">
      <div class="small muted">数据源：<b class="mono">${esc(d.source)}</b> · 共 ${d.files.length} 个文件 · 检测格式：${(d.formats || []).map(f => `<span class="fmt-tag ${esc(f)}">${FORMAT_LABEL[f] || f}</span>`).join(' ')}</div>
    </div>
    ${groups.length ? `<div class="mt12">
      <div class="field-label mb8"><span>快速选择量化档位 / 原生模型包（点击自动勾选整组文件）</span></div>
      <div class="quant-grid" style="max-height:190px;overflow:auto">
        ${groups.map(g => `<button class="quant-card ${r.activeGroup === g.key ? 'active' : ''}" data-action="repo-pick-group" data-key="${esc(g.key)}">
          <div class="quant-card-title">${esc(g.label || g.key)}</div>
          <div class="quant-card-sub"><span class="fmt-tag ${esc(g.kind || 'gguf')}">${FORMAT_LABEL[g.kind || 'gguf'] || g.kind}</span> ${fmtBytes(g.size)} · ${g.files.length} 个文件</div>
        </button>`).join('')}
      </div>
    </div>` : ''}
    <div class="mt12">
      <div class="flex between flex-wrap mb8">
        <div class="field-label">文件列表（可自由勾选单个文件）</div>
        <div class="flex flex-wrap">
          <input class="input" style="width:220px" id="repoFileFilter" placeholder="按文件名 / 量化关键字过滤" value="${esc(r.textFilter)}"/>
          <select class="input" style="width:130px" id="repoFormatFilter">
            <option value="all" ${r.formatFilter === 'all' ? 'selected' : ''}>全部格式</option>
            ${['gguf', 'basalt', 'strata', 'safetensors', 'json'].map(f => `<option value="${f}" ${r.formatFilter === f ? 'selected' : ''}>.${f}</option>`).join('')}
          </select>
          <button class="btn btn-sm" data-action="repo-select-filtered">勾选当前筛选</button>
          <button class="btn btn-sm" data-action="repo-unselect-filtered">取消当前筛选</button>
          <button class="btn btn-sm btn-ghost" data-action="repo-clear-all">清空勾选</button>
        </div>
      </div>
      <div class="file-table-wrap">
        <table class="file-table">
          <thead><tr><th style="width:36px"></th><th>文件路径</th><th style="width:110px">大小</th></tr></thead>
          <tbody id="repoFileTbody">${renderRepoRowsHtml(r)}</tbody>
        </table>
      </div>
    </div>
    <div class="card mt12" style="background:rgba(15,23,42,.45)">
      <div class="field-grid">
        <div class="field">
          <label class="field-label"><span>子目录名称（可选）</span><span class="field-hint">不填则直接放在仓库目录下</span></label>
          <input class="input" id="repoSubdirInput" value="${esc(r.subdirLabel)}" placeholder="例如 Q4_K_M"/>
        </div>
        <div class="field">
          <label class="field-label"><span>自定义本次目标目录</span><span class="field-hint">留空则使用全局模型保存目录</span></label>
          <div class="input-row">
            <input class="input mono" id="repoTargetDirInput" value="${esc(r.targetDir)}" placeholder="${esc(defaultDownloadPreviewPath(r))}"/>
            <button class="btn" data-action="repo-pick-target">${icon('folder')}</button>
          </div>
        </div>
      </div>
      <div class="flex flex-wrap mt12" style="gap:18px">
        <label class="check-line"><input type="checkbox" id="repoFlatChk" ${r.flat ? 'checked' : ''}/> 扁平保存（不自动带子目录名）</label>
        ${(d.mmprojFiles || []).length ? `<label class="check-line"><input type="checkbox" id="repoMmprojChk" ${r.includeMmproj ? 'checked' : ''}/> 附带下载视觉投影 mmproj（${esc(d.mmprojFiles[0].path.split('/').pop())}）</label>` : ''}
      </div>
      <div class="field-hint mt8">保存规则：默认保存至 <span class="mono">${esc(defaultDownloadPreviewPath(r))}</span>；填写「自定义本次目标目录」时，文件直接下载到该目录（勾选扁平保存可避免嵌套子目录）。</div>
    </div>`;
}
function defaultDownloadPreviewPath(r) {
  const base = state.config.modelStoreDir || '~/.udmax/models';
  const folder = (String(r.repo || 'repo').split('/').pop() || 'models').replace(/[^\w.-]/g, '_');
  return (r.targetDir && r.targetDir.trim()) ? r.targetDir : (r.subdirLabel && !r.flat ? `${base}\\${folder}\\${r.subdirLabel}` : `${base}\\${folder}`);
}
function renderRepoRowsHtml(r) {
  return filteredRepoFiles(r).slice(0, 1500).map(f => `<tr>
    <td><input type="checkbox" data-file-check="${esc(f.path)}" ${r.selected.has(f.path) ? 'checked' : ''}/></td>
    <td title="${esc(f.path)}">${esc(f.path)}</td>
    <td>${fmtBytes(f.size)}</td>
  </tr>`).join('') || '<tr><td colspan="3" class="muted" style="padding:16px">无匹配文件</td></tr>';
}
function renderRepoFootHtml() {
  const r = state.repoModal;
  if (!r) return '';
  const files = r.data ? r.data.files.filter(f => r.selected.has(f.path)) : [];
  const bytes = files.reduce((a, f) => a + (f.size || 0), 0);
  return `<div class="grow small">已选 <b>${files.length}</b> 个文件，共 <b>${fmtBytes(bytes)}</b></div>
    <button class="btn" data-action="close-modal">关闭</button>
    <button class="btn btn-primary btn-lg" data-action="repo-start-download" ${files.length && !r.loading ? '' : 'disabled'}>${icon('download')} 开始下载 (${files.length})</button>`;
}
function syncRepoInputs() {
  const r = state.repoModal;
  if (!r) return;
  const el = (id) => document.getElementById(id);
  if (el('repoInput')) r.repo = el('repoInput').value.trim();
  if (el('repoSourceSel')) r.source = el('repoSourceSel').value;
  if (el('repoSubdirInput')) r.subdirLabel = el('repoSubdirInput').value.trim();
  if (el('repoTargetDirInput')) r.targetDir = el('repoTargetDirInput').value.trim();
  if (el('repoFlatChk')) r.flat = el('repoFlatChk').checked;
  if (el('repoMmprojChk')) r.includeMmproj = el('repoMmprojChk').checked;
}
function refreshRepoBody() {
  const b = document.getElementById('repoModalBody');
  const f = document.getElementById('repoModalFoot');
  if (b) b.innerHTML = renderRepoBodyHtml();
  if (f) f.innerHTML = renderRepoFootHtml();
}

async function browseRepoModal() {
  const r = state.repoModal;
  if (!r) return;
  syncRepoInputs();
  if (!r.repo) { toast('请输入仓库名或链接', 'error'); return; }
  r.loading = true; r.error = '';
  renderRepoModal();
  try {
    const res = await bridge.invoke('models.browseRepo', { repo: r.repo, source: r.source });
    if (!state.repoModal || state.repoModal !== r) return;
    r.data = res;
    r.selected.clear();
    let g = null;
    if (r.groupMatch) g = (res.dirs || []).find(x => (x.label || '').toLowerCase().includes(r.groupMatch.toLowerCase()) || x.key.toLowerCase().includes(r.groupMatch.toLowerCase()));
    if (!g && r.quantHint) g = (res.dirs || []).find(x => (x.label || '').toLowerCase().includes(r.quantHint.toLowerCase()) || x.key.toLowerCase().includes(r.quantHint.toLowerCase()));
    if (g) {
      g.files.forEach(p => r.selected.add(p));
      r.activeGroup = g.key;
      if (!r.subdirLabel) r.subdirLabel = g.subdirLabel || '';
    } else if ((res.dirs || []).length === 1) {
      res.dirs[0].files.forEach(p => r.selected.add(p));
      r.activeGroup = res.dirs[0].key;
    }
    r.loading = false;
  } catch (e) {
    r.loading = false; r.error = '获取仓库文件失败：' + e.message;
  }
  renderRepoModal();
}

function openDirectUrlModal() {
  openModal(`<div class="modal-head"><div class="modal-title">${icon('link')} 模型直链下载（不限仓库）</div><button class="btn btn-sm btn-ghost" data-action="close-modal">✕</button></div>
    <div class="modal-body">
      <div class="field"><label class="field-label"><span>文件直链 URL（每行一个，支持 http/https）</span></label>
      <textarea class="input mono" id="directUrlsText" rows="5" placeholder="https://modelscope.cn/models/org/repo/resolve/master/model-Q4_K_M.gguf"></textarea></div>
      <div class="field full"><label class="field-label"><span>目标保存目录（可选，默认模型库/direct-downloads）</span></label>
        <div class="input-row"><input class="input mono" id="directTargetDir" value="" placeholder="留空使用默认直链目录"/><button class="btn" data-action="direct-pick-dir">${icon('folder')} 浏览</button></div>
      </div>
      <div class="field-hint">直链下载同样支持断点续传、随时取消与残留清理，下载完成后会自动扫描加入模型库（支持的模型格式）。</div>
    </div>
    <div class="modal-foot"><button class="btn" data-action="close-modal">取消</button><button class="btn btn-primary" data-action="direct-start">${icon('download')} 开始下载</button></div>`);
}

/* 通用弹窗与确认框 */
function openModal(innerHtml, cls = '') {
  document.getElementById('modalRoot').innerHTML = `<div class="modal-mask" data-action="mask-close"><div class="modal ${cls}">${innerHtml}</div></div>`;
}
function closeModal() {
  hideCtxHoverTip();
  document.getElementById('modalRoot').innerHTML = '';
  state.repoModal = null;
  state.ctxRecModal = null;
  state._confirmOk = null;
}
window.closeModal = closeModal;
function openConfirm(title, bodyHtml, okText, fn, danger = true) {
  state._confirmOk = fn;
  openModal(`<div class="modal-head"><div class="modal-title">${esc(title)}</div><button class="btn btn-sm btn-ghost" data-action="close-modal">✕</button></div>
    <div class="modal-body">${bodyHtml}</div>
    <div class="modal-foot"><button class="btn" data-action="close-modal">取消</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm-ok">${esc(okText || '确认')}</button></div>`);
}

/* ================= 引擎管理页 ================= */

function getEngineCfg(eid) {
  return eid === 'seppia' ? (state.config.engine || {}) : ((state.config.engines && state.config.engines[eid]) || {});
}
function currentVariantFor(eid) {
  const ecfg = getEngineCfg(eid);
  const meta = (getStatusFor(eid).meta) || {};
  return ecfg.variant || ecfg.cudaVariant || meta.defaultVariant || 'auto';
}

function renderEnvPage() {
  const sel = state.envSelectedEngine;
  return `
    <div class="engine-switch-grid mb16">${state.engines.map(x => engineCardHtml(getStatusFor(x.id), x.id === sel, 'env-select-card')).join('')}</div>
    ${renderEnvDetail(sel)}`;
}

function renderEnvDetail(eid) {
  const st = getStatusFor(eid);
  const meta = st.meta || {};
  const ecfg = getEngineCfg(eid);
  const comp = st.compatibility || {};
  const curVar = currentVariantFor(eid);
  const installDir = ecfg.installDir || '';
  const binPath = st.exe || ecfg.binaryPath || '';
  const rels = state.releasesByEngine[eid] || [];
  const deploy = state.deployByEngine[eid];
  const uc = state.updateCheckByEngine[eid];

  const variants = meta.variants || [];
  const isBasalt = eid === 'basalt';
  const activeRepo = st.activeRepo || meta.repo || '';
  const curVarHint = (variants.find(v => v.id === curVar) || {}).hint || '';
  const resolvedVarHint = curVar === 'auto' ? ((variants.find(v => v.id === st.resolvedVariant) || {}).label || '') : '';

  return `
    <div class="col-stack">
      ${comp.level === 'bad' || comp.level === 'warn' ? `<div class="banner banner-warn flex between flex-wrap" style="gap:10px"><span>${icon('shield')} <b>${esc(comp.label)}</b>：${esc(comp.reason)}</span>${comp.suggestedVariant ? `<button class="btn btn-sm btn-primary" data-action="apply-suggested-variant" data-engine="${eid}" data-variant="${esc(comp.suggestedVariant)}">一键切换推荐变体 (${esc(comp.suggestedVariant)})</button>` : ''}</div>` : ''}
      ${isBasalt ? `<div class="banner ${comp.level === 'ok' ? 'banner-info' : 'banner-warn'}">当前部署源：<b>${esc(activeRepo)}</b>${resolvedVarHint ? `（自动匹配为 ${esc(resolvedVarHint)}）` : ''}。${esc(curVarHint || '切换变体后点「在线一键部署」即可安装对应显卡分支。')} ${comp.level === 'ok' && comp.reason ? `<br><span class="small">${esc(comp.reason)}</span>` : ''}</div>` : ''}

      <div class="grid grid-2">
        <div class="card">
          <div class="card-head flex between">
            <div>
              <div class="card-title">${icon('server')} ${esc(meta.name || eid)} · 安装与路径</div>
              <div class="card-sub">受管版本安装于 安装目录/versions/&lt;版本号&gt; 下，支持多版本共存</div>
            </div>
            <a class="btn btn-sm" href="#" data-action="open-repo-site" data-repo="${esc(activeRepo)}">${icon('globe')} GitHub</a>
          </div>
          <div class="field mt12 full">
            <label class="field-label"><span>引擎安装根目录 (installDir)</span></label>
            <div class="input-row">
              <input class="input mono" id="ecfgInstallDir" value="${esc(installDir)}"/>
              <button class="btn" data-action="env-pick-install-dir" data-engine="${eid}">${icon('folder')} 浏览</button>
              <button class="btn btn-primary" data-action="env-save-install-dir" data-engine="${eid}">保存</button>
            </div>
          </div>
          <div class="field full mt12">
            <label class="field-label"><span>当前引擎可执行文件 (binaryPath)</span><span class="field-hint">当前版本：${esc(st.version || st.installedVersion || '未安装')}</span></label>
            <div class="input-row">
              <input class="input mono" id="ecfgBinaryPath" value="${esc(ecfg.binaryPath || st.exe || '')}" placeholder="留空自动查找，或手动指定 exe/cmd"/>
              <button class="btn" data-action="env-pick-binary" data-engine="${eid}">选择</button>
              <button class="btn btn-primary" data-action="env-save-binary" data-engine="${eid}">应用</button>
            </div>
          </div>
          <div class="kv-list mt12">
            <div class="kv-item"><span class="kv-key">可执行入口</span><span class="kv-val mono small" style="word-break:break-all">${esc(st.exe || '未找到')}</span></div>
            <div class="kv-item"><span class="kv-key">运行探测版本</span><span class="kv-val">${esc(st.version || '—')} (登记版本 ${esc(st.installedVersion || '—')})</span></div>
            <div class="kv-item"><span class="kv-key">当前构建变体</span><span class="kv-val">${esc(curVar)}${resolvedVarHint ? ` → ${esc(st.resolvedVariant)}` : ''}</span></div>
            <div class="kv-item"><span class="kv-key">支持模型格式</span><span class="kv-val">${(meta.modelFormats || []).map(f => `<span class="fmt-tag ${esc(f)}">${FORMAT_LABEL[f] || f}</span>`).join('')}</span></div>
          </div>
        </div>

        ${eid === 'basalt' && curVar === 'local-sm75' ? `
        <div class="card">
          <div class="card-head flex between">
            <div>
              <div class="card-title">${icon('terminal')} 本地编译变体 local-sm75（sm_75 / 20 系专用）</div>
              <div class="card-sub">使用开源包 install.sh 一键编译（自动安装 CUDA 13 工具链与依赖），不走 GitHub 在线预编译包</div>
            </div>
          </div>
          <div class="field full mt12">
            <label class="field-label"><span>切换 Basalt 构建变体</span></label>
            <div class="pill-group" style="flex-wrap:wrap">${variants.map(v => `<button class="choice-pill ${curVar === v.id ? 'active' : ''}" title="${esc(v.hint || '')}" data-action="env-set-variant" data-engine="${eid}" data-variant="${esc(v.id)}">${esc(v.label || v.id)}</button>`).join('')}</div>
          </div>
          <div class="field-hint mt12">已编译好引擎？点击下方按钮直接选择本地 <b>bin/basalt</b>（Linux 无后缀可执行文件），导入后会自动登记为 local-sm75 变体并切换激活二进制路径。也可在下方手动粘贴路径导入。</div>
          <div class="flex flex-wrap mt12" style="gap:8px">
            <button class="btn btn-primary" data-action="env-import" data-engine="${eid}" data-kind="exe">${icon('folder')} 选择 bin/basalt 导入</button>
          </div>
          <div class="flex flex-wrap mt12" style="gap:8px">
            <input class="input mono" id="importManualPath" placeholder="/path/to/basalt-turing/bin/basalt" value=""/>
            <input type="hidden" id="importManualKindHolder" value="exe"/>
          </div>
          <div class="flex flex-wrap mt8" style="gap:8px">
            <button class="btn btn-sm" data-action="env-import-local-sm75-manual" data-engine="${eid}">${icon('plus')} 按路径导入 bin/basalt</button>
          </div>
        </div>` : `
        <div class="card">
          <div class="card-head flex between">
            <div>
              <div class="card-title">${icon('refresh')} 在线检测更新与部署</div>
              <div class="card-sub">仓库：<span class="mono">${esc(activeRepo)}</span> · 支持 latest 或指定版本标签</div>
            </div>
            <button class="btn btn-sm" data-action="env-load-releases" data-engine="${eid}" ${state.releasesLoading[eid] ? 'disabled' : ''}>${icon('refresh')} ${state.releasesLoading[eid] ? '加载中...' : (rels.length ? '刷新版本列表' : '拉取版本列表')}</button>
          </div>
          <div class="field-grid mt12">
            <div class="field">
              <label class="field-label"><span>目标版本标签</span><span class="field-hint">latest 或版本号</span></label>
              <input class="input mono" id="deployVersionInput" list="relDatalist" value="${esc(ecfg.version || 'latest')}" placeholder="latest"/>
              <datalist id="relDatalist">${rels.map(r => `<option value="${esc(r.tag || r.name)}">${esc(r.publishedAt || '')}</option>`).join('')}</datalist>
            </div>
            <div class="field full">
              <label class="field-label"><span>后端 / 构建变体（决定下载的引擎分支）</span></label>
              <div class="pill-group" style="flex-wrap:wrap">${variants.map(v => `<button class="choice-pill ${curVar === v.id ? 'active' : ''}" title="${esc(v.hint || '')}" data-action="env-set-variant" data-engine="${eid}" data-variant="${esc(v.id)}">${esc(v.label || v.id)}</button>`).join('')}</div>
            </div>
          </div>
          ${rels.length ? `<div class="field-hint mt8">最新可选：${rels.slice(0, 4).map(r => `<button class="btn btn-sm btn-ghost" style="padding:0 4px" data-action="env-pick-release-tag" data-tag="${esc(r.tag || r.name)}">${esc(r.tag || r.name)}</button>`).join(' ')}</div>` : ''}
          <div class="flex flex-wrap mt12">
            <button class="btn" data-action="env-check-update" data-engine="${eid}" ${uc && uc.loading ? 'disabled' : ''}>${uc && uc.loading ? '检测中...' : icon('search') + ' 在线检测更新'}</button>
            <button class="btn btn-primary" data-action="env-deploy-online" data-engine="${eid}" ${deploy && deploy.running ? 'disabled' : ''}>${icon('download')} ${st.installed ? '在线部署 / 升级到新版本' : '在线一键部署'}</button>
          </div>
          ${renderUpdateCheckHtml(uc)}
          <div id="deployProgressBox" class="mt12">${renderDeployProgressHtml(eid)}</div>
        </div>`}
      </div>

      <div class="card">
        <div class="card-head"><div class="card-title">${icon('folder')} 本地导入引擎</div><div class="card-sub">支持官方 zip / tar.gz 压缩包、可执行文件（.exe / .cmd / Linux 无后缀程序如 bin/basalt）、本地已解压目录</div></div>
        <div class="import-grid mt12">
          <div class="import-box">
            <div class="import-box-title">${icon('cube')} 导入压缩包</div>
            <div class="field-hint mb12">解压后自动查找引擎程序并注册为受管版本</div>
            <button class="btn btn-primary btn-sm" data-action="env-import" data-engine="${eid}" data-kind="zip">选择 .zip / .tar.gz</button>
          </div>
          <div class="import-box">
            <div class="import-box-title">${icon('terminal')} 导入可执行文件</div>
            <div class="field-hint mb12">原地关联已有可执行文件（exe / cmd / bin/basalt，不复制文件），可随时取消注册</div>
            <button class="btn btn-primary btn-sm" data-action="env-import" data-engine="${eid}" data-kind="exe">选择可执行文件</button>
          </div>
          <div class="import-box">
            <div class="field-hint mb8" style="font-weight:700;color:var(--text);font-size:13.5px">${icon('folder')} 导入本地目录</div>
            <label class="check-line mb8"><input type="checkbox" id="importInPlaceChk" data-change="import-inplace" ${state.importInPlace ? 'checked' : ''}/> 原地关联（卸载时不删除原文件，推荐）</label>
            <button class="btn btn-primary btn-sm" data-action="env-import" data-engine="${eid}" data-kind="dir">选择引擎目录</button>
          </div>
        </div>
        <div class="flex mt12 flex-wrap">
          <input class="input" id="importVersionInput" style="width:190px" placeholder="版本备注(可选)" value="${esc(state.importVersion)}" data-input="import-version"/>
          <input class="input mono grow" id="importManualPath" placeholder="或手动粘贴路径（非桌面模式或免弹窗导入时可用）"/>
          <button class="btn" data-action="env-import-manual" data-engine="${eid}" data-kind="zip">按压缩包导入</button>
          <button class="btn" data-action="env-import-manual" data-engine="${eid}" data-kind="dir">按目录导入</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head flex between">
          <div>
            <div class="card-title">${icon('layers')} 已安装版本 (${(st.versions || []).length})</div>
            <div class="card-sub">受管版本卸载会删除其 versions 子目录；外部导入仅取消注册，绝不删除磁盘原文件</div>
          </div>
          ${(st.versions || []).length ? `<button class="btn btn-sm btn-danger" data-action="env-uninstall-all" data-engine="${eid}">${icon('trash')} 卸载全部</button>` : ''}
        </div>
        <div class="mt12">
          ${(st.versions || []).length ? st.versions.map(v => {
            const isCur = st.exe && v.binaryPath && st.exe.toLowerCase() === v.binaryPath.toLowerCase();
            return `<div class="ver-row">
              <div class="ver-main">
                <div class="flex flex-wrap">
                  <span class="ver-ver">${esc(v.version || v.runtimeVersion || '未知版本')}</span>
                  <span class="badge ${v.external ? 'badge-yellow' : 'badge-cyan'}">${v.external ? '外部关联' : '受管版本'}</span>
                  ${isCur ? '<span class="badge badge-green">当前使用</span>' : ''}
                  ${!v.exists ? '<span class="badge badge-red">路径不存在</span>' : ''}
                  ${v.variant ? `<span class="ver-pill">${esc(v.variant)}</span>` : ''}
                </div>
                <div class="ver-path">${esc(v.versionDir || v.binaryPath || '')}</div>
              </div>
              <div class="flex">
                ${!isCur ? `<button class="btn btn-sm" data-action="env-switch-ver" data-engine="${eid}" data-id="${esc(v.id || '')}">设为当前</button>` : ''}
                <button class="btn btn-sm btn-danger" data-action="env-uninstall-ver" data-engine="${eid}" data-id="${esc(v.id || '')}" data-ext="${v.external ? 1 : 0}" data-ver="${esc(v.version || '')}">${icon('trash')} 卸载</button>
              </div>
            </div>`;
          }).join('') : '<div class="empty-state">尚未登记任何版本。可通过上方「在线部署」或「本地导入」添加。</div>'}
        </div>
      </div>

      <div class="card">
        <div class="card-head flex between">
          <div>
            <div class="card-title">${icon('terminal')} 环境自检与依赖修复</div>
            <div class="card-sub">运行引擎自带 doctor / 版本自检命令，快速定位驱动、CUDA 或依赖缺失问题</div>
          </div>
          <div class="flex flex-wrap">
            <button class="btn" data-action="env-doctor" data-engine="${eid}" ${state.doctorByEngine[eid] && state.doctorByEngine[eid].loading ? 'disabled' : ''}>${icon('bolt')} ${state.doctorByEngine[eid] && state.doctorByEngine[eid].loading ? '自检中...' : '运行自检 Doctor'}</button>
            ${isBasalt ? `<button class="btn" data-action="env-fetch-cublas" data-engine="${eid}">${icon('download')} 一键下载 cuBLAS 13 DLL</button>
            <button class="btn" data-action="env-basalt-env" data-engine="${eid}">${icon('cpu')} 初始化 Python 环境 (uv)</button>` : ''}
          </div>
        </div>
        <div id="cublasProgressWrap">${isBasalt ? renderCublasHtml() : ''}</div>
        ${state.doctorByEngine[eid] && state.doctorByEngine[eid].output !== undefined ? `<pre class="term tall mt12">${esc(state.doctorByEngine[eid].output || '(无输出)')}</pre>` : ''}
      </div>

      ${eid === 'seppia' ? renderSeppiaOsCard() : ''}
    </div>`;
}

function renderUpdateCheckHtml(uc) {
  if (!uc) return '';
  if (uc.error) return `<div class="banner banner-warn mt12">${icon('shield')} 检测更新：${esc(uc.error)}</div>`;
  const cls = uc.hasUpdate ? 'banner-info' : 'banner-ok';
  const msg = !uc.installed
    ? `当前未安装该引擎，可部署最新版本 ${uc.latestTag}`
    : uc.hasUpdate
      ? `发现新版本：当前 ${uc.currentVersion || '未知'} → 最新 ${uc.latestTag}（点击下方部署按钮即可升级）`
      : `当前已是最新版本（${uc.currentVersion || uc.runtimeVersion || '已安装'} / 最新 ${uc.latestTag}）`;
  return `<div class="banner ${cls} mt12 flex between flex-wrap">
    <span>${icon(uc.hasUpdate ? 'download' : 'check')} ${esc(msg)}</span>
    ${uc.releaseUrl ? `<button class="btn btn-sm btn-ghost" data-action="open-url" data-url="${esc(uc.releaseUrl)}">${icon('link')} 发布说明</button>` : ''}
  </div>`;
}

function renderDeployProgressHtml(eid) {
  const d = state.deployByEngine[eid];
  if (!d || (!d.running && !d.stepTitle && !d.error && !d.message)) return '';
  const steps = ['解析发行版本', '下载安装包', '解压安装与依赖', '注册并启用版本'];
  const pct = Math.max(0, Math.min(100, d.percent || 0));
  return `<div class="mt8">
    <div class="steps-row">${steps.map((s, i) => `<div class="step-pill ${d.running && d.stepIndex === i + 1 ? 'active' : (d.stepIndex > i + 1 || (!d.running && !d.error && d.message) ? 'done' : '')}">${i + 1}. ${s}</div>`).join('')}</div>
    <div class="flex between mt12 small"><span>${esc(d.stepTitle || '')} ${d.detail ? '· ' + esc(d.detail) : ''}</span><span class="mono">${pct.toFixed(1)}%</span></div>
    <div class="progress-track mt8"><div class="progress-bar" style="width:${pct}%"></div></div>
    ${d.error ? `<div class="banner ${d.cancelled ? 'banner-warn' : 'banner-err'} mt8">${esc(d.error)}</div>` : ''}
    ${d.message && !d.running ? `<div class="banner banner-ok mt8">${icon('check')} ${esc(d.message)}</div>` : ''}
    ${d.logs && d.logs.length ? `<pre class="term small mt8" style="max-height:150px">${esc(d.logs.slice(-80).join('\n'))}</pre>` : ''}
    ${d.running ? `<div class="mt8"><button class="btn btn-sm btn-danger" data-action="env-cancel-deploy" data-engine="${eid}">取消部署</button></div>` : ''}
  </div>`;
}

function renderSeppiaOsCard() {
  const cfg = state.config;
  const sv = cfg.systemVersion || {};
  const isWin = cfg.targetOs !== 'ubuntu';
  return `<div class="card">
    <div class="card-head flex between">
      <div>
        <div class="card-title">${icon('cpu')} Seppia 目标系统与版本配置 (Windows / Ubuntu)</div>
        <div class="card-sub">Seppia 支持 Windows 原生与 Ubuntu（含 WSL）环境配置脚本生成</div>
      </div>
      <div class="os-switch">
        <button class="os-btn ${isWin ? 'active' : ''}" data-action="set-target-os" data-os="windows">Windows</button>
        <button class="os-btn ${!isWin ? 'active' : ''}" data-action="set-target-os" data-os="ubuntu">Ubuntu</button>
      </div>
    </div>
    <div class="field-grid mt12">
      <div class="field">
        <label class="field-label"><span>Windows 版本配置档</span></label>
        <select class="input" data-sysver="windowsProfile">
          <option value="auto" ${sv.windowsProfile === 'auto' ? 'selected' : ''}>auto (自动检测 Windows 10/11)</option>
          <option value="win11" ${sv.windowsProfile === 'win11' ? 'selected' : ''}>Windows 11</option>
          <option value="win10" ${sv.windowsProfile === 'win10' ? 'selected' : ''}>Windows 10</option>
        </select>
      </div>
      <div class="field">
        <label class="field-label"><span>Ubuntu 版本</span></label>
        <select class="input" data-sysver="ubuntuVersion">
          ${['24.04', '22.04'].map(v => `<option value="${v}" ${(sv.ubuntuVersion || '24.04') === v ? 'selected' : ''}>Ubuntu ${v} LTS</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field-label"><span>Ubuntu 运行模式</span></label>
        <select class="input" data-sysver="ubuntuMode">
          <option value="native" ${sv.ubuntuMode !== 'wsl' ? 'selected' : ''}>原生 Ubuntu</option>
          <option value="wsl" ${sv.ubuntuMode === 'wsl' ? 'selected' : ''}>WSL2</option>
        </select>
      </div>
      <div class="field" style="align-content:end">
        <div class="flex">
          <button class="btn btn-sm" data-action="seppia-ubuntu-script">${icon('copy')} 生成 Ubuntu 一键部署脚本</button>
          <button class="btn btn-sm" data-action="seppia-install-wsl">${icon('download')} 安装 WSL Ubuntu</button>
        </div>
      </div>
    </div>
  </div>`;
}

async function refreshEngineStatuses() {
  try {
    const list = await bridge.invoke('engines.list');
    state.engines = list || [];
    state.engineById = {};
    for (const e of state.engines) state.engineById[e.id] = e;
  } catch (e) { toast('刷新引擎状态失败: ' + e.message, 'error'); }
}
async function autoLoadReleases(eid) {
  if (eid === 'basalt' && currentVariantFor(eid) === 'local-sm75') return;
  if (state.releasesByEngine[eid] || state.releasesLoading[eid]) return;
  await loadReleasesFor(eid, true);
}
async function loadReleasesFor(eid, silent = false) {
  if (eid === 'basalt' && currentVariantFor(eid) === 'local-sm75') {
    state.releasesByEngine[eid] = [];
    state.releasesLoading[eid] = false;
    return;
  }
  state.releasesLoading[eid] = true;
  if (state.page === 'env' && state.envSelectedEngine === eid) renderPage();
  try {
    const r = await bridge.invoke('engines.releases', { engineId: eid, variant: currentVariantFor(eid) });
    state.releasesByEngine[eid] = (r && r.releases) || [];
  } catch (e) {
    if (!silent) toast('获取版本列表失败（可在 GitHub 受限时设置 Token/代理）: ' + e.message, 'error');
  }
  state.releasesLoading[eid] = false;
  if (state.page === 'env' && state.envSelectedEngine === eid) renderPage();
}

async function envImport(engineId, kind, explicitPath) {
  try {
    toast('开始导入引擎，若是压缩包或目录复制可能需要数十秒...');
    const res = await bridge.invoke('engines.importLocal', {
      engineId, kind, path: explicitPath || undefined,
      version: state.importVersion || undefined,
      inPlace: kind === 'dir' ? state.importInPlace : (kind === 'exe' ? true : false)
    });
    if (res && res.cancelled) { toast('已取消导入'); return; }
    toast('引擎导入成功：' + (res.version || res.binaryPath || ''), 'ok');
    delete state.recByEngine[engineId];
    state.config = await bridge.invoke('config.get');
    await refreshEngineStatuses();
    renderPage();
  } catch (e) {
    toast('导入失败: ' + e.message, 'error');
  }
}

/* ================= 监控与设置 ================= */

function renderMonitorPage() {
  const hw = state.hardware || {};
  const gpus = hw.gpus || [];
  const runningList = ENGINE_IDS.filter(id => {
    const s = getServerFor(id); return s.state === 'running' || s.state === 'starting';
  });
  const firstRunning = runningList[0] || state.activeEngineId;
  const srv = getServerFor(firstRunning);
  const baseUrl = srv.baseUrl || `http://127.0.0.1:${getLaunchDraft(firstRunning).port || 8080}`;
  const curlCmd = `curl ${baseUrl}/v1/chat/completions -H "Content-Type: application/json" -d "{\\"model\\":\\"${srv.modelName || 'model'}\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"你好\\"}],\\"stream\\":true}"`;

  return `
    <div class="grid grid-3 mb16">
      ${gpus.map((g, i) => {
        const live = (state.liveGpu || []).find(x => x.index === g.index) || {};
        const used = live.vramUsedMiB !== undefined ? live.vramUsedMiB : g.vramUsedMiB;
        const pct = g.vramTotalMiB ? Math.min(100, (used || 0) / g.vramTotalMiB * 100) : 0;
        return `<div class="card">
          <div class="card-head flex between"><div class="card-title">${icon('cpu')} GPU ${g.index}</div><span class="badge badge-cyan">${esc(g.smCode || g.computeCap || '')}</span></div>
          <div class="mt8" style="font-weight:600">${esc(g.name)}</div>
          <div class="field-hint mt8">驱动 ${esc(g.driverVersion || '')} · 温度 ${live.tempC !== undefined ? live.tempC : (g.tempC || '—')}°C · 利用率 ${live.utilPct !== undefined ? live.utilPct : '—'}%</div>
          <div class="flex between small mt12"><span>显存占用</span><span class="mono">${((used || 0) / 1024).toFixed(1)} / ${(g.vramTotalGiB || (g.vramTotalMiB / 1024).toFixed(1))} GiB (${pct.toFixed(0)}%)</span></div>
          <div class="progress-track mt8"><div class="progress-bar" style="width:${pct}%"></div></div>
        </div>`;
      }).join('') || '<div class="card">未检测到 NVIDIA GPU</div>'}
    </div>
    <div class="grid grid-2">
      <div class="card">
        <div class="card-head flex between">
          <div class="card-title">${icon('server')} 运行中的引擎实例 (${runningList.length})</div>
          <button class="btn btn-sm" data-action="monitor-refresh">${icon('refresh')} 刷新硬件</button>
        </div>
        <div class="mt12">
          ${ENGINE_IDS.map(id => {
            const s = getServerFor(id);
            if (s.state !== 'running' && s.state !== 'starting') return '';
            return `<div class="ver-row"><div class="ver-main">
              <div class="ver-ver">${esc((getStatusFor(id).meta || {}).name || id)} · ${esc(s.modelName || '')} <span class="badge badge-green">${s.state}</span></div>
              <div class="ver-path">${esc(s.baseUrl || '')} · PID ${esc(s.pid || '')}</div>
            </div><button class="btn btn-sm btn-danger" data-action="stop-server" data-engine="${id}">停止</button></div>`;
          }).join('') || '<div class="empty-state">当前没有运行中的推理实例。可前往运行页启动。</div>'}
        </div>
        <div class="field-label mt16">CPU / 内存 / 系统</div>
        <div class="field-hint mt8">${esc((hw.cpu && hw.cpu.model) || '—')} · ${(hw.cpu && hw.cpu.cores) || ''} 核 · 内存 ${(hw.ram && hw.ram.freeGiB) || '?'}/${(hw.ram && hw.ram.totalGiB) || '?'} GiB 可用</div>
      </div>
      <div class="card">
        <div class="card-head flex between"><div class="card-title">${icon('globe')} OpenAI 兼容接口调用</div><span class="badge">/v1/chat/completions</span></div>
        <div class="field-hint mt8">启动任一引擎后，即可通过标准 OpenAI SDK 或以下 curl 命令调用：</div>
        <pre class="term mt12" style="white-space:pre-wrap;word-break:break-all">${esc(curlCmd)}</pre>
        <button class="btn btn-sm mt8" data-action="copy-text" data-text="${esc(curlCmd)}">${icon('copy')} 复制 curl 命令</button>
      </div>
    </div>`;
}
async function refreshLiveGpu() {
  try {
    state.liveGpu = await bridge.invoke('hardware.liveGpu');
    if (state.page === 'monitor') renderPage();
  } catch (_) {}
}

function renderSettingsPage() {
  const cfg = state.config;
  const net = cfg.network || {};
  const dir = cfg.modelStoreDir || '';
  return `
    <div class="col-stack">
      <div class="card">
        <div class="card-title">${icon('folder')} 模型保存目录（全局默认）</div>
        <div class="card-sub mb12">在线下载模型默认写入此目录。也可在运行/模型页设置单次下载目标目录。</div>
        <div class="input-row"><input class="input mono" id="settingsStoreDir" value="${esc(dir)}"/><button class="btn" data-action="settings-pick-store">${icon('folder')} 浏览</button><button class="btn btn-primary" data-action="settings-save-store">保存目录</button></div>
      </div>

      <div class="card">
        <div class="card-head flex between"><div class="card-title">${icon('globe')} 网络与下载加速设置</div><span class="badge badge-cyan">自动保存</span></div>
        <div class="field-grid mt12">
          <div class="field">
            <label class="field-label"><span>默认模型源站</span></label>
            <select class="input" data-net="modelSource">
              ${[['modelscope', 'ModelScope (国内速度快，推荐)'], ['huggingface', 'HuggingFace 官方'], ['hf-mirror', 'hf-mirror.com 镜像']].map(([v, l]) => `<option value="${v}" ${net.modelSource === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label class="field-label"><span>自定义代理地址 (可选)</span></label>
            <input class="input mono" data-net="proxyUrl" value="${esc(net.proxyUrl || '')}" placeholder="http://127.0.0.1:7897"/>
          </div>
          <div class="field">
            <label class="field-label"><span>GitHub Token (避免 API 限流 403)</span></label>
            <input class="input mono" type="password" data-net="githubToken" value="${esc(net.githubToken || '')}" placeholder="ghp_..."/>
          </div>
          <div class="field">
            <label class="field-label"><span>HuggingFace Token (可选)</span></label>
            <input class="input mono" type="password" data-net="hfToken" value="${esc(net.hfToken || '')}" placeholder="hf_..."/>
          </div>
          <div class="field">
            <label class="field-label"><span>GitHub 首选镜像前缀 (可选)</span></label>
            <input class="input mono" data-net="githubMirror" value="${esc(net.githubMirror || '')}" placeholder="留空自动择优（内置镜像池 + GitHub 官方原地址）"/>
          </div>
          <div class="field">
            <label class="field-label"><span>停滞切换超时 (秒)</span></label>
            <input class="input mono" data-net="stallTimeoutSec" value="${esc(net.stallTimeoutSec || 20)}" placeholder="20"/>
          </div>
          <div class="field full">
            <label class="field-label"><span>自定义 GitHub 备用镜像池 (多个用逗号分隔)</span><span class="field-hint">会与内置镜像池一起自动测速择优</span></label>
            <input class="input mono" data-net="githubMirrors" value="${esc(net.githubMirrors || '')}" placeholder="如 https://ghproxy.net/, https://ghproxy.vip/"/>
          </div>
          <div class="flex" style="grid-column:1/-1;gap:10px;align-items:center">
            <button class="btn btn-primary btn-sm" type="button" data-action="test-mirrors">一键测速并优选镜像</button>
            <span class="field-hint">自动对比 GitHub 官方原地址（经代理 / 直连）与全部内置及自定义镜像的真实速度，谁快用谁（官方最快时优先走官方源）</span>
          </div>
          <div id="mirrorTestResults" style="grid-column:1/-1"></div>
          <div class="field">
            <label class="field-label"><span>PyPI 镜像源（Basalt uv sync 加速）</span></label>
            <input class="input mono" data-net="pypiMirror" value="${esc(net.pypiMirror || '')}" placeholder="https://pypi.tuna.tsinghua.edu.cn/simple"/>
          </div>
          <div class="toggle-row" style="grid-column:1/-1">
            <div class="flex between" style="width:100%">
              <div><div class="toggle-label">自动切换镜像 / 直连下载（推荐开启）</div><div class="toggle-desc">GitHub 官方原地址始终保留参与测速，支持挂 VPN（HTTP 代理或 TUN 全局直连加速）；自动过滤假可用镜像并拉黑失败线路，断点续传。关闭此项则只走 GitHub 官方原地址</div></div>
              <label class="switch"><input type="checkbox" data-net-bool="autoMirrorSwitch" ${net.autoMirrorSwitch !== false ? 'checked' : ''}/><span class="slider"></span></label>
            </div>
          </div>
          <div class="toggle-row" style="grid-column:1/-1">
            <div class="flex between" style="width:100%">
              <div><div class="toggle-label">自动使用系统代理</div><div class="toggle-desc">自动读取 HTTP_PROXY / HTTPS_PROXY 环境变量与系统桌面代理（Windows / GNOME），也可填上方自定义代理；挂 TUN 全局 VPN 时无需设置，官方原地址直连自动走 VPN</div></div>
              <label class="switch"><input type="checkbox" data-net-bool="useSystemProxy" ${net.useSystemProxy !== false ? 'checked' : ''}/><span class="slider"></span></label>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">${icon('server')} 各引擎安装根目录管理</div>
        <div class="card-sub mb12">受管引擎版本将下载安装到 &lt;安装目录&gt;/versions/ 下（修改后请点击对应保存按钮）</div>
        ${ENGINE_IDS.map(id => {
          const ecfg = getEngineCfg(id);
          return `<div class="field full mt12">
            <label class="field-label"><span>${esc((getStatusFor(id).meta || {}).name || id)} 安装目录</span><span class="field-hint">当前版本 ${esc(getStatusFor(id).installedVersion || '未安装')}</span></label>
            <div class="input-row">
              <input class="input mono" id="setEngineDir_${id}" value="${esc(ecfg.installDir || '')}"/>
              <button class="btn" data-action="settings-pick-engdir" data-engine="${id}">${icon('folder')}</button>
              <button class="btn btn-primary" data-action="settings-save-engdir" data-engine="${id}">保存</button>
            </div>
          </div>`;
        }).join('')}
      </div>

      <div class="card">
        <div class="card-title">关于 UDMAX</div>
        <div class="field-hint mt8">UDMAX 2.0 · 本地聚合推理引擎桌面（聚合 Seppia / llama.cpp / Strata / Basalt）<br/>配置与运行数据存储于系统用户目录 %APPDATA%\\UDMAX 下，引擎受管文件默认存储于 %LOCALAPPDATA%\\UDMAX\\engines。</div>
      </div>
    </div>`;
}

function renderCublasHtml() {
  if (!state.cublasProgress) return '';
  return `<div class="mt12"><div class="flex between small"><span>${esc(state.cublasProgress.message || '')}</span><span>${Math.round(state.cublasProgress.percent || 0)}%</span></div><div class="progress-track mt8"><div class="progress-bar" style="width:${state.cublasProgress.percent || 0}%"></div></div></div>`;
}
function updateCublasBox() {
  const el = document.getElementById('cublasProgressWrap');
  if (el) el.innerHTML = renderCublasHtml();
}

/* ================= 事件委托 ================= */

document.addEventListener('click', async (e) => {
  const nav = e.target.closest('[data-nav]');
  if (nav) { navigate(nav.dataset.nav); return; }
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const action = el.dataset.action;
  if (action === 'mask-close') { if (e.target === el) closeModal(); return; }
  if (el.tagName === 'A') e.preventDefault();

  try {
    switch (action) {
      case 'close-modal': closeModal(); break;
      case 'test-mirrors': {
        el.disabled = true;
        const oldText = el.textContent;
        el.textContent = '正在并行测速（约10秒）...';
        const box = document.getElementById('mirrorTestResults');
        if (box) box.innerHTML = '<div class="field-hint mt8">正在对各镜像与直连线路进行真实下载测速（自动排除返回网页的假可用镜像）...</div>';
        try {
          const results = await bridge.invoke('network.testMirrors', { timeoutMs: 10000 });
          const best = results.find(r => r.ok && r.mirror) || results.find(r => r.ok);
          if (box) {
            box.innerHTML = `<div class="card mt12" style="background:rgba(255,255,255,.03);padding:10px 12px">
              <div class="small mono">${results.map(r => `<div style="padding:2px 0;color:${r.ok ? '#4ade80' : '#f87171'}">${r.ok ? '✓' : '✕'} ${esc(r.label)} — ${r.ok ? (r.speedMBs >= 0.1 ? r.speedMBs.toFixed(2) + ' MB/s' : Math.round(r.speedBps / 1024) + ' KB/s') : esc('不可用 ' + (r.error || '').slice(0, 30))}</div>`).join('')}</div>
            </div>`;
          }
          if (best && best.mirror) {
            state.config.network = state.config.network || {};
            state.config.network.githubMirror = best.mirror;
            await bridge.invoke('config.update', { network: { githubMirror: best.mirror } });
            toast(`测速完成，已将最快镜像 ${new URL(best.mirror).hostname} 设为首选`, 'ok');
            const inp = document.querySelector('input[data-net="githubMirror"]');
            if (inp) inp.value = best.mirror;
          } else if (best) {
            toast('测速完成：直连最快，自动模式会在下载时择优使用直连或镜像', 'ok');
          } else {
            toast('所有线路测速均未通过，请检查网络或配置代理地址', 'error');
          }
        } catch (err) {
          toast('测速失败: ' + (err.message || err), 'error');
          if (box) box.innerHTML = '';
        } finally {
          el.disabled = false;
          el.textContent = oldText;
        }
        break;
      }
      case 'confirm-ok': {
        const fn = state._confirmOk;
        closeModal();
        if (fn) await fn();
        break;
      }
      case 'select-run-engine': {
        const eid = el.dataset.engine;
        state.activeEngineId = eid;
        state.config.activeEngineId = eid;
        renderPage();
        refreshPreview();
        loadServerLogs(eid);
        if (eid === 'strata') ensureStrataPageData();
        bridge.invoke('engines.setActive', { engineId: eid }).catch(() => {});
        bridge.invoke('config.setActiveEngine', { engineId: eid }).catch(() => {});
        break;
      }
      case 'strata-refresh-components':
        await loadStrataComponents(true);
        if (state.strataComponents) toast('Strata 引擎组件状态已刷新', 'ok');
        break;
      case 'strata-refresh-match':
        state.strataMatchCache = {};
        await refreshStrataMatch({ force: true });
        break;
      case 'strata-refresh-engine-builds':
        await loadStrataEngineBuilds(true);
        if (state.strataEngineBuilds) toast('引擎二进制构建列表已刷新', 'ok');
        break;
      case 'strata-use-build': {
        if (state.strataCompBusy) { toast('已有 Strata 组件任务进行中，请稍候', 'error'); break; }
        const target = el.dataset.folder || 'newest';
        state.strataCompBusy = true;
        state.strataCompProgress = { stage: 'switch', percent: 30, message: `正在切换引擎构建到 ${target}...` };
        refreshStrataCardDom();
        try {
          const doSwitch = (stopFirst) => bridge.invoke('strata.switchEngineBuild', {
            target, group: el.dataset.group || 'generic', shape: el.dataset.shape || '',
            backend: el.dataset.backend || '', stopFirst
          });
          let r;
          try { r = await doSwitch(false); }
          catch (err) {
            if (/正在运行|serving|stopFirst|停止服务/i.test(err.message || '')) {
              r = await new Promise((resolve) => {
                openConfirm('停止 Strata 服务并切换构建', `<p>${esc(err.message)}</p><p class="field-hint mt8">是否先停止正在运行的 Strata 服务，然后切换到构建 ${esc(target)}？</p>`, '停止并切换', async () => {
                  resolve(await doSwitch(true));
                });
              });
              if (r === undefined) { state.strataCompProgress = null; break; }
            } else throw err;
          }
          if (r && r.overview) state.strataComponents = r.overview;
          if (r && r.builds) state.strataEngineBuilds = r.builds;
          state.strataMatchCache = {};
          refreshStrataMatch();
          state.strataCompProgress = { stage: 'done', percent: 100, message: '引擎构建切换成功' };
          toast('引擎构建切换成功', 'ok');
        } catch (e) {
          state.strataCompProgress = { stage: 'error', status: 'error', percent: 100, message: '切换失败: ' + (e.message || String(e)) };
          toast('切换引擎构建失败: ' + e.message, 'error');
        } finally {
          state.strataCompBusy = false;
          refreshStrataCardDom();
          refreshStrataBuildFieldsDom();
        }
        break;
      }
      case 'strata-set-launch-build': {
        const d = getLaunchDraft('strata');
        d.strataEngineBuild = el.dataset.folder || 'auto';
        if (el.dataset.backend && el.dataset.folder !== 'newest') d.strataBackendBuild = el.dataset.backend;
        else if (el.dataset.folder === 'newest') d.strataBackendBuild = 'auto';
        bridge.invoke('engines.updateLaunch', { engineId: 'strata', launch: getLaunchDraft('strata') }).catch(() => {});
        refreshStrataBuildFieldsDom();
        schedulePreview();
        renderPage();
        toast('已设为启动时自动使用的引擎构建（作用于对应引擎组）', 'ok');
        break;
      }
      case 'strata-add-local-build': {
        if (state.strataCompBusy) { toast('已有 Strata 组件任务进行中，请稍候', 'error'); break; }
        const { path: dir } = await bridge.invoke('dialog.pick', { kind: 'dir' });
        if (!dir) break;
        state.strataCompBusy = true;
        state.strataCompProgress = { stage: 'install', percent: 10, message: `正在导入本地编译构建 ${dir}（将执行 --version 自检）...` };
        refreshStrataCardDom();
        try {
          const bb = String(getLaunchDraft('strata').strataBackendBuild || 'auto');
          const r = await bridge.invoke('strata.addLocalBuild', { folder: dir, backend: bb === 'auto' ? '' : bb });
          if (r && r.overview) state.strataComponents = r.overview;
          if (r && r.builds) state.strataEngineBuilds = r.builds;
          state.strataMatchCache = {};
          refreshStrataMatch();
          state.strataCompProgress = { stage: 'done', percent: 100, message: '本地编译引擎已导入并激活' };
          toast('本地编译引擎导入成功并已设为当前引擎', 'ok');
          setTimeout(() => { state.strataCompProgress = null; refreshStrataProgressDom(); }, 6000);
        } catch (e) {
          state.strataCompProgress = { stage: 'error', status: 'error', percent: 100, message: '导入失败: ' + (e.message || String(e)) };
          toast('导入本地编译构建失败: ' + e.message, 'error');
        } finally {
          state.strataCompBusy = false;
          refreshStrataCardDom();
          refreshStrataBuildFieldsDom();
        }
        break;
      }
      case 'strata-use-engine': {
        if (state.strataCompBusy) { toast('已有 Strata 组件任务进行中，请稍候', 'error'); break; }
        const version = el.dataset.version || 'newest';
        state.strataCompBusy = true;
        state.strataCompProgress = { stage: 'switch', percent: 20, message: `正在切换 Strata 通用主引擎到 ${version === 'newest' ? '最新版本' : 'v' + version}（含组件自检）...` };
        refreshStrataCardDom();
        try {
          const r = await bridge.invoke('strata.selectEngine', { version });
          if (r && r.overview) state.strataComponents = r.overview;
          state.strataMatchCache = {};
          refreshStrataMatch();
          loadStrataEngineBuilds(true);
          toast('Strata 通用主引擎版本切换成功', 'ok');
          state.strataCompProgress = { stage: 'done', percent: 100, message: '通用主引擎切换完成' };
          setTimeout(() => { state.strataCompProgress = null; refreshStrataProgressDom(); }, 5000);
        } catch (e) {
          state.strataCompProgress = { stage: 'error', status: 'error', percent: 100, message: e.message || String(e) };
          toast('切换失败: ' + e.message, 'error');
        } finally {
          state.strataCompBusy = false;
          refreshStrataCardDom();
        }
        break;
      }
      case 'strata-install-comp': {
        if (state.strataCompBusy) { toast('已有 Strata 组件下载/安装任务进行中，请稍候', 'error'); break; }
        const family = el.dataset.family || '';
        if (!family) break;
        state.strataCompBusy = true;
        state.strataCompProgress = { stage: 'start', percent: 0, family, message: `开始准备 Strata 引擎组件 (${family})...` };
        refreshStrataCardDom();
        try {
          const r = await bridge.invoke('strata.installComponent', { family });
          if (r && r.overview) state.strataComponents = r.overview;
          state.strataMatchCache = {};
          refreshStrataMatch();
          loadStrataEngineBuilds(true);
          toast('Strata 引擎组件已就绪', 'ok');
          state.strataCompProgress = { stage: 'done', percent: 100, message: '引擎组件已就绪（离线签名验证通过）' };
          setTimeout(() => { state.strataCompProgress = null; refreshStrataProgressDom(); }, 6000);
        } catch (e) {
          state.strataCompProgress = { stage: 'error', status: 'error', percent: 100, message: '组件安装失败: ' + (e.message || String(e)) };
          toast('Strata 组件安装失败: ' + e.message, 'error');
        } finally {
          state.strataCompBusy = false;
          refreshStrataCardDom();
        }
        break;
      }
      case 'strata-install-missing-all':
      case 'strata-install-update-all': {
        if (state.strataBatchBusy || state.strataCompBusy) { toast('已有 Strata 组件下载/安装任务进行中', 'error'); break; }
        const onlyMissing = action === 'strata-install-missing-all';
        const runBatch = async () => {
          state.strataBatchBusy = true;
          state.strataCompProgress = { batch: true, batchIndex: 0, batchTotal: 0, percent: 0, overallPercent: 0, stage: 'start', message: onlyMissing ? '正在准备补齐缺失的 Strata 引擎组件...' : '正在准备检查并更新全部 Strata 引擎组件...' };
          refreshStrataCardDom();
          try {
            const r = await bridge.invoke('strata.installAllComponents', { onlyMissing });
            if (r && r.overview) state.strataComponents = r.overview;
            else loadStrataComponents(true);
            state.strataMatchCache = {};
            refreshStrataMatch();
            loadStrataEngineBuilds(true);
            if (r.cancelled) {
              toast('Strata 批量组件安装已取消', '');
            } else if (r.failed && r.failed.length) {
              toast(`部分引擎组件安装失败（成功 ${r.installed.length} 个，失败 ${r.failed.length} 个），可单独点「下载安装」重试`, 'error');
              state.strataCompProgress = { batch: true, stage: 'done-with-errors', batchIndex: r.total, batchTotal: r.total, percent: 100, overallPercent: 100, message: `部分组件安装失败（成功 ${r.installed.length}，失败 ${r.failed.length}）：` + r.failed.map(f => f.component).join('、') };
            } else {
              toast(`Strata 引擎组件已就绪（处理 ${r.installed.length} 个组件）`, 'ok');
              state.strataCompProgress = { batch: true, stage: 'done', batchIndex: r.total, batchTotal: r.total, percent: 100, overallPercent: 100, message: `全部 ${r.total} 个目标组件已就绪（签名验证通过）` };
              setTimeout(() => { if (state.strataCompProgress && state.strataCompProgress.stage === 'done') { state.strataCompProgress = null; refreshStrataProgressDom(); } }, 6000);
            }
          } catch (e) {
            state.strataCompProgress = { stage: 'error', status: 'error', percent: 100, message: '批量安装引擎组件失败: ' + (e.message || String(e)) };
            toast('批量安装失败: ' + e.message, 'error');
          } finally {
            state.strataBatchBusy = false;
            loadStrataComponents(false);
            refreshStrataCardDom();
          }
        };
        if (!onlyMissing) {
          openConfirm('安装 / 更新全部 Strata 引擎组件', '<p>将检查官方签名源并处理全部 <b>8 个</b>引擎组件包（1 个通用引擎 + 7 个形状专用引擎）的本机显卡后端版本。</p><p class="field-hint mt8">已安装且版本号等于官方最新的组件会自动跳过、不重复下载；缺失或有新版本的组件才会下载。整个过程可随时点「取消批量下载」中止。</p>', '开始处理', runBatch);
        } else {
          await runBatch();
        }
        break;
      }
      case 'strata-import-pkg-file': {
        if (state.strataCompBusy || state.strataBatchBusy) { toast('已有 Strata 组件下载/安装任务进行中，请稍候', 'error'); break; }
        const { path: pkgPath } = await bridge.invoke('dialog.pick', { kind: 'zip' });
        if (!pkgPath) break;
        state.strataCompBusy = true;
        state.strataCompProgress = { stage: 'install', percent: 15, message: `正在导入本地引擎包 ${pkgPath}（离线签名验证中）...` };
        refreshStrataCardDom();
        try {
          const r = await bridge.invoke('strata.importPackageFile', { path: pkgPath });
          if (r && r.overview) state.strataComponents = r.overview;
          else await loadStrataComponents(true);
          state.strataMatchCache = {};
          refreshStrataMatch();
          loadStrataEngineBuilds(true);
          toast('本地引擎包已导入并通过签名验证', 'ok');
          state.strataCompProgress = { stage: 'done', percent: 100, message: `本地引擎包安装完成：${pkgPath}` };
          setTimeout(() => { if (state.strataCompProgress && state.strataCompProgress.stage === 'done') { state.strataCompProgress = null; refreshStrataProgressDom(); } }, 8000);
        } catch (e) {
          state.strataCompProgress = { stage: 'error', status: 'error', percent: 100, message: '本地引擎包导入失败: ' + (e.message || String(e)) };
          toast('导入引擎包失败: ' + e.message, 'error');
        } finally {
          state.strataCompBusy = false;
          refreshStrataCardDom();
        }
        break;
      }
      case 'strata-cancel-install-all': {
        try {
          await bridge.invoke('strata.cancelInstallAll', {});
          toast('已请求取消批量下载，正在中止当前下载任务...', '');
          if (state.strataCompProgress) {
            state.strataCompProgress = Object.assign({}, state.strataCompProgress, { message: (state.strataCompProgress.message || '') + '（正在取消...）' });
            refreshStrataProgressDom();
          }
        } catch (e) {
          toast('取消请求失败: ' + e.message, 'error');
        }
        break;
      }
      case 'doctor-switch-engine': {
        const target = el.dataset.engine;
        if (!target || target === state.activeEngineId) break;
        const curMid = selectedRunModelId(state.activeEngineId) || state.config.activeModelId || '';
        const compList = compatibleModels(target);
        const nextMid = curMid && compList.some(m => m.id === curMid) ? curMid : (compList[0] ? compList[0].id : '');
        toast(`正在切换到 ${engineLabel(target)} 并填入推荐参数...`);
        await switchEngineAndLaunch(target, nextMid, { recommend: true, autoStart: true });
        break;
      }
      case 'radar-pick-dir': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'dir', defaultPath: state.radar.path || undefined });
        if (p) {
          state.radar.path = p;
          const inp = document.getElementById('radarPathInput');
          if (inp) inp.value = p;
        }
        break;
      }
      case 'radar-start':
        await startRadarScan();
        break;
      case 'radar-start-path':
        await startRadarScan(el.dataset.path || '');
        break;
      case 'radar-cancel':
        await bridge.invoke('radar.cancelScan');
        break;
      case 'radar-select-all': {
        for (const it of radarFilteredItems()) state.radar.selected[it.id] = true;
        refreshRadarResultsDom();
        break;
      }
      case 'radar-clear-select':
        state.radar.selected = {};
        refreshRadarResultsDom();
        break;
      case 'radar-add-selected':
        await addRadarPathsToLibrary(radarSelectedPaths());
        break;
      case 'radar-add-one': {
        const it = state.radar.items.find(x => x.id === el.dataset.id);
        if (it) await addRadarPathsToLibrary([it.path]);
        break;
      }
      case 'radar-go-start': {
        const r = state.radar;
        const it = r.items.find(x => x.id === el.dataset.id);
        if (!it) break;
        if (it.missingCount) { toast('该模型缺少分片文件，请先补齐后再启动', 'error'); break; }
        const target = r.engineByItem[it.id] || it.recommendedEngine;
        r.adding = true;
        refreshRadarResultsDom();
        try {
          let mid = '';
          const existing = state.models.find(m => String(m.path).toLowerCase() === String(it.path).toLowerCase());
          if (existing) mid = existing.id;
          else {
            const res = await bridge.invoke('radar.addModels', { paths: [it.path] });
            state.models = res.models || state.models;
            if (res.errors && res.errors.length) throw new Error(res.errors[0].error);
            mid = res.added && res.added[0] ? res.added[0].id : '';
            markRadarLibraryFlags();
          }
          if (!mid) throw new Error('未能获取模型记录');
          toast(`已切换到 ${radarEngLabel(target)} 并应用硬件推荐参数，开始启动模型...`, 'ok');
          await switchEngineAndLaunch(target, mid, { recommend: true, autoStart: true });
        } catch (e) {
          toast('模型雷达启动失败: ' + (e.message || e), 'error');
        } finally {
          r.adding = false;
          if (state.page === 'radar') refreshRadarResultsDom();
        }
        break;
      }
      case 'select-catalog-engine':
        state.activeEngineId = el.dataset.engine;
        renderPage();
        bridge.invoke('config.setActiveEngine', { engineId: state.activeEngineId }).catch(() => {});
        break;
      case 'goto-env':
        state.envSelectedEngine = el.dataset.engine || state.activeEngineId;
        navigate('env');
        break;
      case 'goto-models': navigate('models'); break;
      case 'open-webui': await openWebUi(el.dataset.engine || state.activeEngineId); break;
      case 'start-server': await startServerFor(el.dataset.engine || state.activeEngineId); break;
      case 'stop-server': await stopServerFor(el.dataset.engine || state.activeEngineId); break;
      case 'toggle-gpu': toggleGpuFor(el.dataset.engine || state.activeEngineId, Number(el.dataset.index)); break;
      case 'select-auto-gpu': {
        const eid = el.dataset.engine || state.activeEngineId;
        applyGpuSelection(eid, []);
        break;
      }
      case 'refresh-hardware': {
        try {
          state.hardware = await bridge.invoke('hardware.get', { force: true });
          refreshHardwareCardBox();
          toast('已刷新本机显卡与显存状态', 'ok');
        } catch (err) { toast('刷新硬件失败: ' + err.message, 'error'); }
        break;
      }
      case 'recommend-launch': openContextRecommendModal(el.dataset.engine || state.activeEngineId); break;
      case 'ctx-select-card': await selectCtxOption(el.dataset.key); break;
      case 'ctx-custom-focus-input': break;
      case 'ctx-custom-quick': {
        const m = state.ctxRecModal;
        if (m) {
          m.customTokens = Number(el.dataset.val) || 98304;
          const inp = document.getElementById('ctxCustomInput');
          if (inp) inp.value = String(m.customTokens);
          await loadCtxPlansForModal({ forceHardware: false, selectCustom: true });
        }
        break;
      }
      case 'ctx-retry-load': await loadCtxPlansForModal({ forceHardware: true, resetDefault: true }); break;
      case 'ctx-apply': await applySelectedContextPlan(false); break;
      case 'ctx-apply-start': await applySelectedContextPlan(true); break;
      case 'ctx-legacy-auto': {
        const m = state.ctxRecModal;
        const eid = (m && m.engineId) || el.dataset.engine || state.activeEngineId;
        closeModal();
        await recommendLaunchFor(eid);
        break;
      }
      case 'run-diagnose': await runDiagnoseFor(el.dataset.engine || state.activeEngineId, { minIntervalMs: 0 }); break;
      case 'run-auto-repair': await runAutoRepairFor(el.dataset.engine || state.activeEngineId); break;
      case 'copy-cmd': await copyText(state.preview.command || ''); break;
      case 'copy-text': await copyText(el.dataset.text || ''); break;
      case 'open-url': await bridge.invoke('app.openExternal', { url: el.dataset.url }); break;
      case 'open-repo-site': await bridge.invoke('app.openExternal', { url: 'https://github.com/' + el.dataset.repo }); break;
      case 'refresh-logs': await loadServerLogs(state.activeEngineId); break;
      case 'clear-logs':
        state.logsByEngine[state.activeEngineId] = [];
        { const t = document.getElementById('runLogTerm'); if (t) t.textContent = ''; }
        break;
      case 'reset-launch':
        delete state.launchDrafts[state.activeEngineId];
        await bridge.invoke('config.resetLaunch', { engineId: state.activeEngineId });
        state.config = await bridge.invoke('config.get');
        renderPage(); refreshPreview();
        if (state.activeEngineId === 'strata') { ensureStrataPageData(); refreshStrataMatch({ force: true }); }
        toast('已恢复默认启动参数', 'ok');
        break;
      case 'browse-launch': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: el.dataset.kind || 'dir' });
        if (p) {
          getLaunchDraft(el.dataset.engine)[el.dataset.field] = p;
          renderPage(); refreshPreview();
        }
        break;
      }
      case 'test-chat': {
        const eid = el.dataset.engine;
        const c = state.chatByEngine[eid] || { message: '你好，请用一句话介绍你自己。', maxTokens: 128 };
        c.loading = true; state.chatByEngine[eid] = c;
        renderPage();
        try {
          const r = await bridge.invoke('server.testChat', { engineId: eid, message: c.message, maxTokens: Number(c.maxTokens) || 128 });
          c.output = r.text || r.content || JSON.stringify(r);
          c.stats = r.ttftMs !== undefined ? { ttftMs: r.ttftMs, tokensPerSec: r.tokensPerSec } : null;
        } catch (err) { c.output = '请求出错: ' + err.message; c.stats = null; }
        c.loading = false;
        if (state.page === 'run') renderPage();
        break;
      }
      case 'add-local-model': {
        const r = await bridge.invoke('models.addPath', {});
        if (r && r.cancelled) break;
        state.models = await bridge.invoke('models.list');
        toast(r.strataMatch ? `模型已添加，Strata 适用引擎：${r.strataMatch.shortLabel}` : '模型已添加', 'ok');
        if (state.page !== 'models') navigate('models'); else renderPage();
        break;
      }
      case 'scan-model-dir': {
        const r = await bridge.invoke('models.scanDir', {});
        if (r && r.cancelled) break;
        state.models = await bridge.invoke('models.list');
        toast(`扫描完成，新发现/更新 ${r.count || 0} 个模型`, 'ok');
        renderPage();
        break;
      }
      case 'pick-store-dir':
      case 'settings-pick-store': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'dir' });
        if (p) {
          const inp = document.getElementById(action === 'pick-store-dir' ? 'modelStoreDirInput' : 'settingsStoreDir');
          if (inp) inp.value = p;
        }
        break;
      }
      case 'save-store-dir':
      case 'settings-save-store': {
        const v = document.getElementById(action === 'save-store-dir' ? 'modelStoreDirInput' : 'settingsStoreDir').value.trim();
        if (!v) { toast('目录不能为空', 'error'); break; }
        const r = await bridge.invoke('config.setModelStoreDir', { dir: v });
        state.config.modelStoreDir = r.modelStoreDir;
        toast('模型默认保存目录已更新', 'ok');
        renderPage();
        break;
      }
      case 'open-direct-modal': openDirectUrlModal(); break;
      case 'open-repo-modal-empty': openRepoModal(''); break;
      case 'model-tab': state.modelTab = el.dataset.tab; renderPage(); break;
      case 'select-default-model':
        await bridge.invoke('models.selectActive', { id: el.dataset.id });
        state.config.activeModelId = el.dataset.id;
        state.runModelByEngine[state.activeEngineId] = el.dataset.id;
        renderPage();
        toast('已设为默认模型', 'ok');
        break;
      case 'goto-run-with-model': {
        const m = state.models.find(x => x.id === el.dataset.id);
        const eid = el.dataset.engine;
        if (m) {
          state.runModelByEngine[eid] = m.id;
          state.activeEngineId = eid;
          await bridge.invoke('config.setActiveEngine', { engineId: eid });
          await bridge.invoke('models.selectActive', { id: m.id });
          state.config.activeModelId = m.id;
        }
        navigate('run');
        break;
      }
      case 'remove-model-record':
        await bridge.invoke('models.remove', { id: el.dataset.id });
        state.models = await bridge.invoke('models.list');
        renderPage();
        toast('已从列表移除（磁盘文件保留）', 'ok');
        break;
      case 'open-delete-model': openDeleteModelModal(el.dataset.id); break;
      case 'confirm-delete-model': {
        const id = el.dataset.id;
        const modeEl = document.querySelector('input[name="delMode"]:checked');
        const mode = modeEl ? modeEl.value : 'files';
        const side = document.getElementById('delIncludeSidecars');
        const includeSidecars = Boolean(side && side.checked);
        const r = await bridge.invoke('models.deleteFiles', { id, mode, includeSidecars });
        closeModal();
        state.models = await bridge.invoke('models.list');
        renderPage();
        toast(`已删除 ${r.deletedCount} 个文件，释放 ${fmtBytes(r.freedBytes)}`, 'ok');
        break;
      }
      case 'refresh-downloads':
        state.downloads = await bridge.invoke('models.listDownloads');
        refreshDownloadsPanel();
        break;
      case 'dl-cancel': {
        const clean = el.dataset.clean === '1';
        await bridge.invoke('models.cancelDownload', { id: el.dataset.id, cleanup: clean });
        state.downloads = await bridge.invoke('models.listDownloads');
        refreshDownloadsPanel();
        toast(clean ? '正在取消并清理残留文件...' : '已发送取消指令', 'ok');
        break;
      }
      case 'dl-clean': {
        const r = await bridge.invoke('models.cleanDownload', { id: el.dataset.id });
        state.downloads = await bridge.invoke('models.listDownloads');
        refreshDownloadsPanel();
        if (r && r.error) toast(r.error, 'error');
        else toast('残留文件清理完成', 'ok');
        break;
      }
      case 'dl-delete': {
        const id = el.dataset.id, del = el.dataset.del === '1';
        const doDelete = async () => {
          const r = await bridge.invoke('models.deleteDownload', { id, deleteFiles: del });
          if (r && r.error) toast(r.error, 'error');
          else toast(del ? `已删除记录并清理 ${r.removed || 0} 个文件` : '已删除下载记录', 'ok');
          state.downloads = await bridge.invoke('models.listDownloads');
          state.models = await bridge.invoke('models.list');
          refreshDownloadsPanel();
        };
        if (del) openConfirm('删除下载记录并清除已下载文件', '<p>将删除该下载任务记录，并清理任务下载的文件与 <span class="mono">.part</span> 残留（不影响其他目录的模型）。确定继续？</p>', '确认删除并清理', doDelete, true);
        else await doDelete();
        break;
      }
      case 'open-catalog-repo':
        openRepoModal(el.dataset.repo, el.dataset.subdir || '', el.dataset.mproj || '', { groupMatch: el.dataset.groupMatch || '', quantHint: el.dataset.quant || '' });
        break;
      case 'repo-browse': await browseRepoModal(); break;
      case 'repo-search': {
        const r = state.repoModal; if (!r) break;
        const q = document.getElementById('repoSearchInput').value.trim();
        r.searchQuery = q; if (!q) break;
        r.searching = true; renderRepoModal();
        try {
          const res = await bridge.invoke('models.searchRepos', { query: q });
          r.searchResults = (res && res.results) || [];
        } catch (err) { toast('搜索失败: ' + err.message, 'error'); }
        r.searching = false; renderRepoModal();
        break;
      }
      case 'repo-pick-search':
        state.repoModal.repo = el.dataset.repo;
        state.repoModal.searchResults = [];
        await browseRepoModal();
        break;
      case 'repo-pick-group': {
        const r = state.repoModal; if (!r || !r.data) break;
        const g = (r.data.dirs || []).find(x => x.key === el.dataset.key);
        if (g) {
          syncRepoInputs();
          r.selected.clear();
          g.files.forEach(p => r.selected.add(p));
          if (g.kind === 'strata') r.data.files.filter(f => f.path.startsWith('tokenizer/') && /\.(json|model|txt|jinja)$/i.test(f.path)).forEach(f => r.selected.add(f.path));
          r.activeGroup = g.key;
          r.subdirLabel = g.subdirLabel || '';
          r.formatFilter = 'all'; r.textFilter = '';
          refreshRepoBody();
        }
        break;
      }
      case 'repo-select-filtered':
        syncRepoInputs(); filteredRepoFiles(state.repoModal).forEach(f => state.repoModal.selected.add(f.path));
        refreshRepoBody(); break;
      case 'repo-unselect-filtered':
        syncRepoInputs(); filteredRepoFiles(state.repoModal).forEach(f => state.repoModal.selected.delete(f.path));
        refreshRepoBody(); break;
      case 'repo-clear-all':
        state.repoModal.selected.clear(); refreshRepoBody(); break;
      case 'repo-pick-target': {
        syncRepoInputs();
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'dir' });
        if (p && state.repoModal) { state.repoModal.targetDir = p; refreshRepoBody(); }
        break;
      }
      case 'repo-start-download': {
        const r = state.repoModal; if (!r || !r.data) break;
        syncRepoInputs();
        const files = r.data.files.filter(f => r.selected.has(f.path)).map(f => ({ path: f.path, size: f.size }));
        if (!files.length) { toast('请先勾选要下载的文件', 'error'); break; }
        const payload = {
          repo: r.repo, source: r.source, files,
          subdirLabel: r.subdirLabel || '', flat: Boolean(r.flat),
          targetDir: r.targetDir || '', includeMmproj: Boolean(r.includeMmproj && !files.some(f => f.path.toLowerCase().startsWith('mmproj')))
        };
        if (r.includeMmproj && r.mmprojPath) payload.mmprojPath = r.mmprojPath;
        const res = await bridge.invoke('models.download', payload);
        state.downloads = await bridge.invoke('models.listDownloads');
        closeModal();
        state.page = 'models'; state.modelTab = 'local';
        renderPage();
        toast('已开始下载，可在下方任务列表随时取消或管理', 'ok');
        break;
      }
      case 'direct-pick-dir': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'dir' });
        if (p) document.getElementById('directTargetDir').value = p;
        break;
      }
      case 'direct-start': {
        const urls = document.getElementById('directUrlsText').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const targetDir = document.getElementById('directTargetDir').value.trim();
        if (!urls.length) { toast('请填写至少一个 URL', 'error'); break; }
        await bridge.invoke('models.download', { directUrls: urls, targetDir });
        state.downloads = await bridge.invoke('models.listDownloads');
        closeModal();
        navigate('models');
        toast('直链下载任务已启动', 'ok');
        break;
      }

      // Env page
      case 'env-select-card':
        state.envSelectedEngine = el.dataset.engine;
        renderPage();
        autoLoadReleases(state.envSelectedEngine);
        break;
      case 'env-pick-install-dir': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'dir' });
        if (p) {
          await bridge.invoke('engines.updateConfig', { engineId: el.dataset.engine, patch: { installDir: p } });
          state.config = await bridge.invoke('config.get');
          await refreshEngineStatuses(); renderPage();
          toast('安装目录已更新', 'ok');
        }
        break;
      }
      case 'env-save-install-dir': {
        const v = document.getElementById('ecfgInstallDir').value.trim();
        if (!v) break;
        await bridge.invoke('engines.updateConfig', { engineId: el.dataset.engine, patch: { installDir: v } });
        state.config = await bridge.invoke('config.get');
        await refreshEngineStatuses(); renderPage();
        toast('安装目录已保存', 'ok');
        break;
      }
      case 'env-pick-binary': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'exe' });
        if (p) {
          await bridge.invoke('engines.updateConfig', { engineId: el.dataset.engine, patch: { binaryPath: p } });
          state.config = await bridge.invoke('config.get');
          await refreshEngineStatuses(); renderPage();
          toast('已设置引擎可执行文件', 'ok');
        }
        break;
      }
      case 'env-save-binary': {
        const v = document.getElementById('ecfgBinaryPath').value.trim();
        await bridge.invoke('engines.updateConfig', { engineId: el.dataset.engine, patch: { binaryPath: v } });
        state.config = await bridge.invoke('config.get');
        await refreshEngineStatuses(); renderPage();
        toast('已应用可执行文件设置', 'ok');
        break;
      }
      case 'env-set-variant': {
        const eid = el.dataset.engine, v = el.dataset.variant;
        await bridge.invoke('engines.updateConfig', { engineId: eid, patch: { variant: v, ...(eid === 'seppia' ? { cudaVariant: v } : {}) } });
        delete state.recByEngine[eid];
        state.config = await bridge.invoke('config.get');
        state.releasesByEngine[eid] = [];
        state.updateCheckByEngine[eid] = null;
        await refreshEngineStatuses();
        renderPage();
        if (!(eid === 'basalt' && v === 'local-sm75')) loadReleasesFor(eid, true);
        break;
      }
      case 'apply-suggested-variant': {
        const eid = el.dataset.engine, v = el.dataset.variant;
        await bridge.invoke('engines.updateConfig', { engineId: eid, patch: { variant: v, ...(eid === 'seppia' ? { cudaVariant: v } : {}) } });
        delete state.recByEngine[eid];
        state.config = await bridge.invoke('config.get');
        state.releasesByEngine[eid] = [];
        state.updateCheckByEngine[eid] = null;
        await refreshEngineStatuses();
        renderPage();
        if (eid === 'basalt' && v === 'local-sm75') {
          toast('已切换为本机推荐变体 local-sm75。若尚未导入本地编译二进制，请点击「选择 bin/basalt 导入」。', 'ok');
        } else {
          toast(`已切换为本机推荐变体（${v}），可点击「在线一键部署」安装`, 'ok');
        }
        break;
      }
      case 'env-import-local-sm75-manual': {
        const inp = document.getElementById('importManualPath');
        const p = inp ? inp.value.trim() : '';
        if (!p) { toast('请粘贴本地 bin/basalt 完整路径或点击上方按钮选择', 'error'); break; }
        await envImport(el.dataset.engine, 'exe', p);
        break;
      }
      case 'env-load-releases': await loadReleasesFor(el.dataset.engine, false); break;
      case 'env-pick-release-tag': {
        document.getElementById('deployVersionInput').value = el.dataset.tag;
        break;
      }
      case 'env-check-update': {
        const eid = el.dataset.engine;
        const version = document.getElementById('deployVersionInput').value.trim() || 'latest';
        state.updateCheckByEngine[eid] = { loading: true };
        renderPage();
        try {
          state.updateCheckByEngine[eid] = await bridge.invoke('engines.checkUpdate', { engineId: eid, version, variant: currentVariantFor(eid) });
        } catch (err) { state.updateCheckByEngine[eid] = { error: err.message }; }
        renderPage();
        break;
      }
      case 'env-deploy-online': {
        const eid = el.dataset.engine;
        const version = document.getElementById('deployVersionInput').value.trim() || 'latest';
        const variant = currentVariantFor(eid);
        state.deployByEngine[eid] = { running: true, percent: 0, stepIndex: 0, stepTitle: '启动在线部署', detail: '', logs: [] };
        renderPage();
        try {
          await bridge.invoke('engine.deployOnline', { engineId: eid, version, variant });
        } catch (err) {
          const d = state.deployByEngine[eid] || {};
          d.running = false;
          if (!d.error && !d.message) d.error = err.message;
          state.deployByEngine[eid] = d;
        }
        state.config = await bridge.invoke('config.get');
        await refreshEngineStatuses();
        if (state.page === 'env' && state.envSelectedEngine === eid) renderPage();
        break;
      }
      case 'env-cancel-deploy':
        await bridge.invoke('engine.cancelDeploy', {});
        toast('正在取消引擎部署...');
        break;
      case 'env-import': await envImport(el.dataset.engine, el.dataset.kind); break;
      case 'env-import-manual': {
        const p = document.getElementById('importManualPath').value.trim();
        if (!p) { toast('请粘贴本地路径或点击上方选择按钮', 'error'); break; }
        await envImport(el.dataset.engine, el.dataset.kind, p);
        break;
      }
      case 'env-switch-ver':
        await bridge.invoke('engines.switchVersion', { engineId: el.dataset.engine, id: el.dataset.id });
        state.config = await bridge.invoke('config.get');
        await refreshEngineStatuses(); renderPage();
        toast('已切换当前引擎版本', 'ok');
        break;
      case 'env-uninstall-ver': {
        const eid = el.dataset.engine, id = el.dataset.id, ext = el.dataset.ext === '1', ver = el.dataset.ver;
        openConfirm('卸载引擎版本确认',
          `<p>确认卸载 <b>${esc(ver || id)}</b>？</p><div class="banner ${ext ? 'banner-ok' : 'banner-err'} mt12">${ext ? '该版本为外部关联导入：卸载只会取消注册记录，<b>不会删除磁盘上的原始文件</b>。' : '该版本为受管安装版本：将删除其受管版本目录（versions 下）。'}</div>`,
          '确认卸载', async () => {
            await bridge.invoke('engines.uninstall', { engineId: eid, id });
            state.config = await bridge.invoke('config.get');
            await refreshEngineStatuses(); renderPage();
            toast('已执行卸载', 'ok');
          });
        break;
      }
      case 'env-uninstall-all': {
        const eid = el.dataset.engine;
        openConfirm('卸载全部已登记版本', `<p>确认卸载 <b>${esc(eid)}</b> 全部已登记版本？</p><p class="field-hint mt8">受管版本目录会被删除；外部关联路径仅取消登记，保留原文件。</p>`, '卸载全部', async () => {
          await bridge.invoke('engines.uninstall', { engineId: eid, all: true });
          state.config = await bridge.invoke('config.get');
          await refreshEngineStatuses(); renderPage();
          toast('已卸载全部登记版本', 'ok');
        });
        break;
      }
      case 'env-doctor': {
        const eid = el.dataset.engine;
        state.doctorByEngine[eid] = { loading: true, output: '' };
        renderPage();
        try {
          const r = await bridge.invoke('engine.runDoctor', { engineId: eid });
          state.doctorByEngine[eid] = { loading: false, ok: r.ok, exitOk: r.exitOk, output: r.output || r.message || '' };
        } catch (err) { state.doctorByEngine[eid] = { loading: false, output: '自检出错: ' + err.message }; }
        renderPage();
        break;
      }
      case 'env-fetch-cublas': {
        toast('开始下载并提取 cuBLAS 13 DLL（约 400MB）...');
        try {
          const r = await bridge.invoke('engines.fetchCublas', { engineId: 'basalt' });
          toast(r && r.ok !== false ? 'cuBLAS DLL 放置完成' : 'cuBLAS 处理完成', 'ok');
        } catch (err) { toast('cuBLAS 下载失败: ' + err.message, 'error'); }
        break;
      }
      case 'env-basalt-env': {
        toast('开始初始化 Basalt Python 环境（自动选择 uv sync 或 requirements.txt），首次可能需要数分钟...');
        try {
          await bridge.invoke('engines.basaltEnv', {});
          toast('Basalt Python 环境初始化完成', 'ok');
        } catch (err) { toast('环境初始化失败: ' + err.message, 'error'); }
        break;
      }
      case 'set-target-os':
        await bridge.invoke('config.update', { targetOs: el.dataset.os });
        state.config.targetOs = el.dataset.os;
        renderPage();
        break;
      case 'seppia-ubuntu-script': {
        const r = await bridge.invoke('engine.ubuntuScript', {});
        openModal(`<div class="modal-head"><div class="modal-title">Ubuntu 一键环境脚本</div><button class="btn btn-sm btn-ghost" data-action="close-modal">✕</button></div>
          <div class="modal-body"><pre class="term tall" style="white-space:pre-wrap">${esc(r.script || '')}</pre></div>
          <div class="modal-foot"><button class="btn" data-action="close-modal">关闭</button><button class="btn btn-primary" data-action="copy-text" data-text="${esc(r.script || '')}">${icon('copy')} 复制脚本</button></div>`, 'modal-lg');
        break;
      }
      case 'seppia-install-wsl':
        openConfirm('安装 WSL Ubuntu', '<p>将在系统中运行 WSL 安装命令（需要管理员权限与重启）。确认继续？</p>', '继续安装', async () => {
          try { const r = await bridge.invoke('engine.installWsl', {}); toast(typeof r === 'string' ? r : '已触发 WSL 安装', 'ok'); }
          catch (err) { toast(err.message, 'error'); }
        });
        break;

      // Monitor & Settings
      case 'monitor-refresh':
        state.hardware = await bridge.invoke('hardware.get', { force: true });
        await refreshLiveGpu();
        renderPage();
        break;
      case 'settings-pick-engdir': {
        const { path: p } = await bridge.invoke('dialog.pick', { kind: 'dir' });
        if (p) document.getElementById('setEngineDir_' + el.dataset.engine).value = p;
        break;
      }
      case 'settings-save-engdir': {
        const id = el.dataset.engine;
        const v = document.getElementById('setEngineDir_' + id).value.trim();
        if (!v) break;
        await bridge.invoke('engines.updateConfig', { engineId: id, patch: { installDir: v } });
        state.config = await bridge.invoke('config.get');
        await refreshEngineStatuses();
        toast('引擎安装目录已保存', 'ok');
        break;
      }
      default:
        break;
    }
  } catch (err) {
    toast(err.message || String(err), 'error');
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'radarPathInput') {
    state.radar.path = t.value;
    return;
  }
  if (t.dataset.input === 'radar-filter-text') {
    state.radar.filterText = t.value;
    const tw = document.getElementById('radarTableWrap');
    if (tw) tw.innerHTML = renderRadarTableHtml();
    return;
  }
  if (t.dataset.launchField && t.dataset.launchEngine) {
    const f = t.dataset.launchField;
    let v = t.type === 'checkbox' ? t.checked : t.value;
    if (f === 'port' && v !== '') v = Number(v);
    if (t.type === 'number' && typeof v === 'string' && v.length > 1 && v.startsWith('0')) v = String(Number(v));
    getLaunchDraft(t.dataset.launchEngine)[f] = v;
    if (f === 'gpuIds' || f === 'gpu' || f === 'device') delete state.recByEngine[t.dataset.launchEngine];
    schedulePreview();
    if (t.dataset.launchEngine === 'strata' && f === 'modelSize') scheduleStrataMatchRefresh();
    return;
  }
  if (t.id === 'repoFileFilter' && state.repoModal) {
    state.repoModal.textFilter = t.value;
    const tb = document.getElementById('repoFileTbody');
    if (tb) tb.innerHTML = renderRepoRowsHtml(state.repoModal);
    return;
  }
  if (t.dataset.input === 'import-version') state.importVersion = t.value;
});

document.addEventListener('change', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.radarCheck !== undefined) {
      state.radar.selected[t.dataset.radarCheck] = t.checked;
      const head = document.getElementById('radarResultsHead');
      if (head) head.innerHTML = renderRadarResultsHeaderHtml();
      return;
    }
    if (t.dataset.radarEngine !== undefined) {
      state.radar.engineByItem[t.dataset.radarEngine] = t.value;
      return;
    }
    if (t.dataset.launchBool !== undefined && t.dataset.launchEngine) {
      getLaunchDraft(t.dataset.launchEngine)[t.dataset.launchBool] = t.checked;
      if (t.dataset.launchEngine === 'strata') {
        bridge.invoke('engines.updateLaunch', { engineId: 'strata', launch: getLaunchDraft('strata') }).catch(() => {});
      }
      schedulePreview();
      return;
    }
    if (t.dataset.launchField && t.dataset.launchEngine) {
      const f = t.dataset.launchField;
      getLaunchDraft(t.dataset.launchEngine)[f] = t.value;
      if (f === 'gpuIds' || f === 'gpu' || f === 'device') { delete state.recByEngine[t.dataset.launchEngine]; refreshHardwareCardBox(); }
      schedulePreview();
      if (t.dataset.launchEngine === 'strata' && (f === 'strataFamily' || f === 'modelSize')) {
        clearTimeout(strataMatchTimer);
        if (f === 'strataFamily') {
          const dS = getLaunchDraft('strata');
          const nextSizes = (state.strataModelSizes && state.strataModelSizes[t.value]) || [];
          if (dS.modelSize && dS.modelSize !== 'auto' && t.value !== 'auto' && !nextSizes.includes(dS.modelSize)) dS.modelSize = 'auto';
          state.strataMatchCache = {};
        }
        refreshStrataMatch({ force: true }).then(() => refreshStrataBuildFieldsDom());
        refreshStrataBuildFieldsDom();
      }
      return;
    }
    if (t.dataset.doctorIssue) {
      const [eid, issueId] = t.dataset.doctorIssue.split('|');
      const d = state.doctorByEngine[eid] || (state.doctorByEngine[eid] = { selectedIds: new Set() });
      if (!d.selectedIds) d.selectedIds = new Set();
      if (t.checked) d.selectedIds.add(issueId); else d.selectedIds.delete(issueId);
      d.userTouchedSelection = true;
      refreshDoctorPanelBox();
      return;
    }
    if (t.dataset.fileCheck !== undefined && state.repoModal) {
      if (t.checked) state.repoModal.selected.add(t.dataset.fileCheck);
      else state.repoModal.selected.delete(t.dataset.fileCheck);
      const f = document.getElementById('repoModalFoot');
      if (f) f.innerHTML = renderRepoFootHtml();
      return;
    }
    if (t.id === 'repoFormatFilter' && state.repoModal) {
      state.repoModal.formatFilter = t.value;
      const tb = document.getElementById('repoFileTbody');
      if (tb) tb.innerHTML = renderRepoRowsHtml(state.repoModal);
      return;
    }
    if (t.dataset.chatMsg) {
      state.chatByEngine[t.dataset.chatMsg] = Object.assign(state.chatByEngine[t.dataset.chatMsg] || {}, { message: t.value });
      return;
    }
    if (t.dataset.chatMax) {
      state.chatByEngine[t.dataset.chatMax] = Object.assign(state.chatByEngine[t.dataset.chatMax] || {}, { maxTokens: t.value });
      return;
    }
    if (t.dataset.net) {
      const k = t.dataset.net;
      state.config.network = state.config.network || {};
      state.config.network[k] = t.value.trim();
      await bridge.invoke('config.update', { network: { [k]: state.config.network[k] } });
      toast('网络设置已保存', 'ok');
      return;
    }
    if (t.dataset.netBool) {
      await bridge.invoke('config.update', { network: { [t.dataset.netBool]: t.checked } });
      state.config.network[t.dataset.netBool] = t.checked;
      toast('网络设置已保存', 'ok');
      return;
    }
    if (t.dataset.sysver) {
      const k = t.dataset.sysver;
      state.config.systemVersion = Object.assign({}, state.config.systemVersion, { [k]: t.value });
      await bridge.invoke('config.update', { systemVersion: { [k]: t.value } });
      toast('系统版本配置已保存', 'ok');
      return;
    }
    const ch = t.dataset.change;
    if (ch === 'ctx-rec-model') { onCtxRecModelChange(t.value); return; }
    if (ch === 'run-select-model') {
      state.runModelByEngine[state.activeEngineId] = t.value;
      if (t.value) {
        state.config.activeModelId = t.value;
        bridge.invoke('models.selectActive', { id: t.value }).catch(() => {});
      }
      refreshPreview();
      if (state.activeEngineId === 'strata') refreshStrataMatch();
    } else if (ch === 'radar-filter-engine') {
      state.radar.filterEngine = t.value;
      const head = document.getElementById('radarResultsHead');
      if (head) head.innerHTML = renderRadarResultsHeaderHtml();
      const tw = document.getElementById('radarTableWrap');
      if (tw) tw.innerHTML = renderRadarTableHtml();
    } else if (ch === 'radar-hide-added') {
      state.radar.hideAdded = t.checked;
      const tw = document.getElementById('radarTableWrap');
      if (tw) tw.innerHTML = renderRadarTableHtml();
    } else if (ch === 'radar-max-depth') {
      state.radar.maxDepth = t.value;
    } else if (ch === 'model-filter-format') {
      state.modelFilterFormat = t.value; renderPage();
    } else if (ch === 'model-filter-engine') {
      state.modelFilterEngine = t.value; renderPage();
    } else if (ch === 'import-inplace') {
      state.importInPlace = t.checked;
    }
  } catch (err) {
    toast(err.message || String(err), 'error');
  }
});

document.addEventListener('mouseover', (e) => {
  if (!state.ctxRecModal || !state.ctxRecModal.data) return;
  const card = e.target && e.target.closest ? e.target.closest('[data-ctx-hover-key]') : null;
  if (!card) return;
  if (e.relatedTarget && card.contains(e.relatedTarget)) return;
  showCtxHoverTip(card.dataset.ctxHoverKey, card);
});

document.addEventListener('mouseout', (e) => {
  if (!state.ctxRecModal) return;
  const card = e.target && e.target.closest ? e.target.closest('[data-ctx-hover-key]') : null;
  if (!card) return;
  if (e.relatedTarget && card.contains(e.relatedTarget)) return;
  hideCtxHoverTip();
});

document.addEventListener('scroll', () => { if (document.getElementById('ctxHoverTip')) hideCtxHoverTip(); }, true);

document.addEventListener('dblclick', (e) => {
  if (!state.ctxRecModal || !state.ctxRecModal.data) return;
  if (e.target && e.target.closest && e.target.closest('input,button')) return;
  const card = e.target && e.target.closest ? e.target.closest('[data-ctx-hover-key]') : null;
  if (!card) return;
  const key = card.dataset.ctxHoverKey;
  if (findCtxOption(state.ctxRecModal, key)) {
    state.ctxRecModal.selectedKey = key;
    applySelectedContextPlan(false);
  }
});

document.addEventListener('input', (e) => {
  if (!e.target || e.target.id !== 'ctxCustomInput') return;
  const m = state.ctxRecModal;
  if (!m) return;
  clearTimeout(ctxCustomDebounce);
  ctxCustomDebounce = setTimeout(() => {
    const cur = document.getElementById('ctxCustomInput');
    if (!cur || state.ctxRecModal !== m) return;
    const n = Number(cur.value);
    if (Number.isFinite(n) && n >= 2048 && n <= 4194304) computeCustomFromInput(true);
  }, 480);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('modalRoot').firstChild) closeModal();
  if (e.key === 'Enter' && e.target && e.target.id === 'repoInput') { e.preventDefault(); browseRepoModal(); }
  if (e.key === 'Enter' && e.target && e.target.id === 'ctxCustomInput') { e.preventDefault(); e.target.blur(); computeCustomFromInput(true); }
  if (e.key === 'Enter' && e.target && e.target.id === 'repoSearchInput') { e.preventDefault(); }
});

document.getElementById('topOpenUiBtn').addEventListener('click', () => openWebUi(state.activeEngineId));
document.getElementById('topToggleServerBtn').addEventListener('click', () => {
  const s = getServerFor(state.activeEngineId);
  if (s.state === 'running' || s.state === 'starting') stopServerFor(state.activeEngineId);
  else startServerFor(state.activeEngineId);
});

/* ================= 后端推送事件 ================= */

function handleEvent(msg) {
  if (!msg || !msg.channel) return;
  const { channel, payload = {} } = msg;
  if (channel === 'server-status') {
    const prevErrState = payload.engineId && state.servers[payload.engineId] ? state.servers[payload.engineId].state : '';
    if (payload.all) {
      for (const [k, v] of Object.entries(payload.all)) state.servers[k] = v;
    }
    if (payload.engineId) {
      const copy = Object.assign({}, payload); delete copy.all;
      state.servers[payload.engineId] = Object.assign({}, state.servers[payload.engineId] || {}, copy);
      if (payload.state === 'error' && prevErrState !== 'error') {
        setTimeout(() => { runDiagnoseFor(payload.engineId, { silent: true, minIntervalMs: 2500 }).catch(() => {}); }, 900);
      }
    }
    updateTopbar(); updateSidebar();
    if (state.page === 'run' && payload.engineId === state.activeEngineId) {
      const p = document.getElementById('runStatusPanel');
      if (p) p.innerHTML = renderRunStatusPanel(state.activeEngineId);
      const chatBtn = document.querySelector(`[data-action="test-chat"][data-engine="${state.activeEngineId}"]`);
      if (chatBtn && !(state.chatByEngine[state.activeEngineId] || {}).loading) chatBtn.disabled = !getServerFor(state.activeEngineId).ready;
    } else if (state.page === 'monitor') renderPage();
  } else if (channel === 'server-log') {
    const eid = payload.engineId || state.activeEngineId;
    if (!state.logsByEngine[eid]) state.logsByEngine[eid] = [];
    state.logsByEngine[eid].push(payload.text || '');
    if (state.logsByEngine[eid].length > 400) state.logsByEngine[eid].splice(0, 100);
    const term = document.getElementById('runLogTerm');
    if (term && state.page === 'run' && term.dataset.engine === eid) {
      term.textContent = state.logsByEngine[eid].slice(-200).join('\n');
      term.scrollTop = term.scrollHeight;
    }
  } else if (channel === 'telemetry') {
    state.telemetry[payload.engineId || 'default'] = payload;
  } else if (channel === 'model-download-update') {
    const idx = state.downloads.findIndex(d => d.id === payload.id);
    const prev = idx >= 0 ? state.downloads[idx] : null;
    if (idx >= 0) state.downloads[idx] = payload; else state.downloads.push(payload);
    refreshDownloadsPanel();
    if (payload.status === 'done' && prev && prev.status !== 'done') {
      bridge.invoke('models.list').then(list => {
        state.models = list;
        updateTopbar();
        toast('模型下载完成：' + payload.repo, 'ok');
        if (state.page === 'models' && state.modelTab === 'local' && !document.getElementById('modalRoot').firstChild) renderPage();
      }).catch(() => {});
    }
  } else if (channel === 'deploy-started') {
    const eid = payload.engineId || 'seppia';
    state.deployByEngine[eid] = { running: true, percent: 0, stepIndex: 0, stepTitle: '开始部署', detail: payload.title || '', logs: [] };
    updateDeployBox(eid);
  } else if (channel === 'deploy-progress') {
    const eid = payload.engineId || 'seppia';
    const d = state.deployByEngine[eid] || { logs: [] };
    Object.assign(d, payload);
    state.deployByEngine[eid] = d;
    updateDeployBox(eid);
  } else if (channel === 'deploy-log') {
    const eid = payload.engineId || 'seppia';
    const d = state.deployByEngine[eid] || (state.deployByEngine[eid] = { logs: [], running: true });
    if (!d.logs) d.logs = [];
    d.logs.push(payload.message || '');
    updateDeployBox(eid);
  } else if (channel === 'deploy-finished') {
    const eid = payload.engineId || 'seppia';
    const d = state.deployByEngine[eid] || { logs: [] };
    d.running = false;
    d.cancelled = Boolean(payload.cancelled);
    if (payload.ok) { d.message = payload.message || '部署完成'; d.percent = 100; d.error = ''; d.stepIndex = 4; }
    else { d.error = payload.error || '部署失败'; }
    state.deployByEngine[eid] = d;
    bridge.invoke('config.get').then(c => { state.config = c; }).catch(() => {});
    refreshEngineStatuses().then(() => {
      if (state.page === 'env' && state.envSelectedEngine === eid) renderPage();
    });
    updateDeployBox(eid);
  } else if (channel === 'server-failed') {
    const eid = payload.engineId || state.activeEngineId;
    if (eid && !state.doctorByEngine[eid]?.repairing) {
      setTimeout(() => { runDiagnoseFor(eid, { silent: true, minIntervalMs: 2500 }).catch(() => {}); }, 800);
    }
  } else if (channel === 'repair-progress') {
    const eid = payload.engineId;
    if (eid) {
      const d = state.doctorByEngine[eid] || (state.doctorByEngine[eid] = { selectedIds: new Set() });
      if (!d.liveSteps) d.liveSteps = [];
      d.liveSteps.push({ round: payload.round || 1, status: payload.status || 'running', message: payload.message || '' });
      if (d.liveSteps.length > 120) d.liveSteps.splice(0, 40);
      if (state.page === 'run' && eid === state.activeEngineId) {
        const box = document.getElementById('doctorLiveStepsInner');
        if (box) { box.innerHTML = renderDoctorStepsHtml(d.liveSteps); const wrap = document.getElementById('doctorLiveSteps'); if (wrap) wrap.scrollTop = wrap.scrollHeight; }
      }
    }
  } else if (channel === 'cublas-progress') {
    state.cublasProgress = payload;
    updateCublasBox();
    if (payload.percent >= 100) setTimeout(() => { state.cublasProgress = null; updateCublasBox(); }, 8000);
  } else if (channel === 'strata-engine-progress') {
    const stage = payload.stage || '';
    const st = stage === 'error' || payload.status === 'error' ? 'error' : (stage === 'done' ? 'done' : (stage === 'done-with-errors' ? 'partial' : (stage === 'cancelled' ? 'cancelled' : 'running')));
    state.strataCompProgress = Object.assign({}, payload, { status: st });
    refreshStrataProgressDom();
    if (st === 'done' || st === 'partial' || st === 'cancelled') {
      setTimeout(() => {
        if (state.strataCompProgress && (state.strataCompProgress.stage === 'done' || state.strataCompProgress.stage === 'done-with-errors' || state.strataCompProgress.stage === 'cancelled')) {
          state.strataCompProgress = null;
          refreshStrataProgressDom();
          loadStrataComponents(false);
        }
      }, st === 'partial' ? 20000 : 6000);
    }
  } else if (channel === 'radar-progress') {
    const r = state.radar;
    if (payload.scanId && r.scanId && payload.scanId !== r.scanId) return;
    applyRadarStatusSnapshot(payload, { appendNew: true, newItems: payload.newItems });
    if (state.page === 'radar') { refreshRadarScanButtonsDom(); scheduleRadarTableRefresh(); }
  } else if (channel === 'radar-complete') {
    const r = state.radar;
    if (payload.scanId && r.scanId && payload.scanId !== r.scanId) return;
    applyRadarStatusSnapshot(payload);
    bridge.invoke('radar.getStatus').then(s => {
      if (s && (!r.scanId || s.scanId === r.scanId)) applyRadarStatusSnapshot(s);
      markRadarLibraryFlags();
      if (state.page === 'radar') { refreshRadarScanButtonsDom(); refreshRadarResultsDom(); }
    }).catch(() => {});
    bridge.invoke('models.list').then(list => { state.models = list || state.models; updateTopbar(); }).catch(() => {});
    if (payload.status === 'done') toast(`模型雷达扫描完成：发现 ${payload.items ? payload.items.length : r.items.length} 个模型`, 'ok');
    else if (payload.status === 'cancelled') toast('模型雷达扫描已取消');
    else if (payload.status === 'error') toast('模型雷达扫描异常: ' + (payload.message || ''), 'error');
  }
}
function updateDeployBox(eid) {
  if (state.page !== 'env' || state.envSelectedEngine !== eid) return;
  const box = document.getElementById('deployProgressBox');
  if (box) box.innerHTML = renderDeployProgressHtml(eid);
}

/* ================= 初始化 ================= */

async function bootstrapApp() {
  try {
    const data = await bridge.invoke('bootstrap');
    state.config = data.config || {};
    state.hardware = data.hardware;
    state.engines = data.engines || [];
    state.engineById = {};
    for (const e of state.engines) state.engineById[e.id] = e;
    state.models = data.models || [];
    state.servers = Object.assign({}, data.servers || {}, data.serverAll || {});
    state.downloads = data.downloads || [];
    state.catalogs = data.catalogs || {};
    state.kvOptionsMap = data.kvOptionsMap || {};
    state.strataFamilies = data.strataFamilies || STRATA_FAMILY_META;
    state.strataModelSizes = data.strataModelSizes || {};
    state.activeEngineId = state.config.activeEngineId || 'seppia';
    state.envSelectedEngine = state.activeEngineId;
    if (!state.radar.path && state.config.modelStoreDir) state.radar.path = state.config.modelStoreDir;
    state.ready = true;
    bridge.onEvent(handleEvent);
    renderPage();
    refreshPreview();
    loadServerLogs(state.activeEngineId);
    syncServers();
    if (state.activeEngineId === 'strata') ensureStrataPageData();
    setInterval(() => {
      const anyActive = Object.values(state.servers).some(s => s.state === 'running' || s.state === 'starting');
      if (anyActive && state.page === 'monitor') refreshLiveGpu();
    }, 6000);
  } catch (e) {
    document.getElementById('pageContent').innerHTML = `<div class="banner banner-err">初始化失败：${esc(e.message)}</div>`;
    toast('初始化失败: ' + e.message, 'error');
  }
}

bootstrapApp();
