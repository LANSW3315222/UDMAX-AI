'use strict';

const seppia = require('./seppiaAdapter');
const llamacpp = require('./llamacppAdapter');
const strata = require('./strataAdapter');
const basalt = require('./basaltAdapter');

const ADAPTERS = { seppia, llamacpp, strata, basalt };
const ENGINE_ORDER = ['seppia', 'llamacpp', 'strata', 'basalt'];

const FORMAT_ENGINE_MAP = {
  gguf: ['seppia', 'llamacpp', 'strata'],
  safetensors: ['seppia'],
  basalt: ['basalt'],
  strata: ['strata']
};

function getAdapter(engineId) {
  return ADAPTERS[engineId] || ADAPTERS.seppia;
}

function listAdapters() {
  return ENGINE_ORDER.map(id => ADAPTERS[id]);
}

function publicMeta(a) {
  return {
    id: a.id, name: a.name, shortName: a.shortName, vendor: a.vendor, color: a.color,
    tagline: a.tagline, description: a.description, website: a.website, repo: a.repo,
    defaultPort: a.defaultPort, defaultVariant: a.defaultVariant, variants: a.variants,
    modelFormats: a.modelFormats, supportsUbuntu: Boolean(a.supportsUbuntu)
  };
}

function compatibleEnginesForFormat(format) {
  return FORMAT_ENGINE_MAP[format] || [];
}

function isModelCompatible(model, engineId) {
  if (!model) return false;
  const adapter = ADAPTERS[engineId];
  if (!adapter) return false;
  const fmt = model.format || (String(model.path || '').toLowerCase().endsWith('.gguf') ? 'gguf' : 'gguf');
  return adapter.modelFormats.includes(fmt);
}

module.exports = { ADAPTERS, ENGINE_ORDER, getAdapter, listAdapters, publicMeta, compatibleEnginesForFormat, isModelCompatible, FORMAT_ENGINE_MAP };
