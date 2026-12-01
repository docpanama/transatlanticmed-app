'use strict';
// Display assets: forms, checklists, diagrams, charts, and tables extracted
// from source documents. The model selects an asset with a hidden marker;
// the proxy validates the ID and returns display metadata.

const fs = require('fs');
const path = require('path');

const INDEXES = {
  role1: {
    file: 'role1-asset-index.json',
    dir: 'role1-assets',
    label: 'Role1',
  },
  foxtwo: {
    file: 'foxtwo-smog-asset-index.json',
    dir: 'foxtwo-assets',
    label: 'FoxTwo',
  },
};

const catalogs = new Map();

function loadAssets() {
  catalogs.clear();
  for (const [tool, cfg] of Object.entries(INDEXES)) {
    const indexPath = path.join(__dirname, '..', 'assets', cfg.file);
    let assets = [];
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      assets = Array.isArray(raw.assets) ? raw.assets : [];
    } catch (err) {
      console.error(`[assets] failed to load ${cfg.label} asset index: ${err.message}`);
      assets = [];
    }
    catalogs.set(tool, {
      ...cfg,
      assets,
      byId: new Map(assets.map((a) => [a.asset_id, a])),
    });
  }
  return catalogs;
}

function getCatalog(tool) {
  return catalogs.get(tool) || catalogs.get('role1') || { assets: [], byId: new Map(), dir: 'role1-assets', label: 'Role1' };
}

function assetCatalogText(tool = 'role1') {
  const catalog = getCatalog(tool);
  if (!catalog.assets.length) return '';
  const lines = catalog.assets.map((a) => `- ${a.asset_id}: ${a.title} (${(a.trigger_topics || []).join(', ')})`);
  return [
    `Display assets available to ${catalog.label}:`,
    'When you offer or present one of these aids, include its marker on its own line, for example [[ASSET:save2-vent]]. Use only IDs from this list. The application displays the original asset; do not describe the marker to the user.',
    ...lines,
  ].join('\n');
}

function publicAsset(tool, asset) {
  const catalog = getCatalog(tool);
  return {
    asset_id: asset.asset_id,
    title: asset.title,
    type: asset.type,
    source_document: asset.source_document,
    source_pages: asset.source_pages,
    image_url: `assets/${catalog.dir}/${asset.asset_id}.jpg`,
    pdf_url: `assets/${catalog.dir}/${asset.asset_id}.pdf`,
  };
}

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const ASSET_ALIASES = {
  'save2-vent': ['save2', 'save ii', 'save 2', 'save2 ventilator', 'save ii ventilator'],
};

function selectAssetsForTurn(tool, replyText, contextText) {
  const catalog = getCatalog(tool);
  const reply = normalizeText(replyText);
  const context = normalizeText(contextText);
  const combined = `${context} ${reply}`;
  const displayIntent = /\b(show|display|open|see|view|checklist|form|diagram|card|sheet|plan|chart|algorithm|table|reference|dosing|dose|infusion|preop|preoperational)\b/.test(context)
    || /\b(do you want|would you like|i have|here is|here's)\b/.test(reply);
  if (!displayIntent) return [];
  const scored = catalog.assets.map((asset) => {
    let score = 0;
    const phrases = [
      asset.asset_id.replace(/-/g, ' '),
      asset.title,
      ...(asset.trigger_topics || []),
      ...(asset.aliases || []),
      ...(ASSET_ALIASES[asset.asset_id] || []),
    ];
    for (const phrase of phrases) {
      const p = normalizeText(phrase);
      if (p && combined.includes(p)) score += p.split(' ').length + 2;
    }
    return { asset, score };
  }).filter((x) => x.score >= 4).sort((a, b) => b.score - a.score);
  return scored.slice(0, 1).map((x) => publicAsset(tool, x.asset));
}

function parseAssetMarkers(tool, text, contextText, options = {}) {
  // Backward compatibility for older tests/callers: parseAssetMarkers(text, context)
  if (!catalogs.has(tool) && typeof text !== 'string') {
    contextText = text;
    text = tool;
    tool = 'role1';
  } else if (!catalogs.has(tool) && typeof tool === 'string' && typeof text === 'string') {
    // parseAssetMarkers(replyText, contextText)
    contextText = text;
    text = tool;
    tool = 'role1';
  }
  const catalog = getCatalog(tool);
  const allowAssets = options.allowAssets !== false;
  const found = [];
  const seen = new Set();
  const cleaned = String(text || '').replace(/\[\[ASSET:([a-z0-9-]+)\]\]/gi, (match, id) => {
    const asset = catalog.byId.get(id.toLowerCase());
    if (allowAssets && asset && !seen.has(asset.asset_id)) {
      seen.add(asset.asset_id);
      found.push(publicAsset(tool, asset));
    }
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  if (allowAssets && !found.length) {
    for (const asset of selectAssetsForTurn(tool, cleaned, contextText)) {
      if (!seen.has(asset.asset_id)) {
        seen.add(asset.asset_id);
        found.push(asset);
      }
    }
  }
  return { text: cleaned, assets: found };
}

loadAssets();

module.exports = { loadAssets, assetCatalogText, parseAssetMarkers, selectAssetsForTurn };
