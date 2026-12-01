'use strict';
// Role1 display assets: forms, checklists, diagrams, and tables extracted
// from the PFC documentation packet. The model selects an asset with a
// hidden marker; the proxy validates the ID and returns display metadata.

const fs = require('fs');
const path = require('path');

const INDEX_PATH = path.join(__dirname, '..', 'assets', 'role1-asset-index.json');
let assets = [];
let byId = new Map();

function loadAssets() {
  try {
    const raw = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
    assets = Array.isArray(raw.assets) ? raw.assets : [];
  } catch (err) {
    console.error(`[assets] failed to load Role1 asset index: ${err.message}`);
    assets = [];
  }
  byId = new Map(assets.map((a) => [a.asset_id, a]));
  return assets;
}

function assetCatalogText() {
  if (!assets.length) return '';
  const lines = assets.map((a) => `- ${a.asset_id}: ${a.title} (${a.trigger_topics.join(', ')})`);
  return [
    'Display assets available to Role1:',
    'When you offer or present one of these aids, include its marker on its own line, for example [[ASSET:save2-vent]]. Use only IDs from this list. The application displays the original asset; do not describe the marker to the user.',
    ...lines,
  ].join('\n');
}

function publicAsset(asset) {
  return {
    asset_id: asset.asset_id,
    title: asset.title,
    type: asset.type,
    source_document: asset.source_document,
    source_pages: asset.source_pages,
    image_url: `assets/role1-assets/${asset.asset_id}.jpg`,
    pdf_url: `assets/role1-assets/${asset.asset_id}.pdf`,
  };
}

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const ASSET_ALIASES = {
  'save2-vent': ['save2', 'save ii', 'save 2', 'save2 ventilator', 'save ii ventilator'],
};

function selectAssetsForTurn(replyText, contextText) {
  const reply = normalizeText(replyText);
  const context = normalizeText(contextText);
  const combined = `${context} ${reply}`;
  const displayIntent = /\b(show|display|open|see|view|checklist|form|diagram|card|sheet|plan)\b/.test(context)
    || /\b(do you want|i have|here is|here's)\b/.test(reply);
  if (!displayIntent) return [];
  const scored = assets.map((asset) => {
    let score = 0;
    const phrases = [asset.asset_id.replace(/-/g, ' '), asset.title, ...(asset.trigger_topics || []), ...(ASSET_ALIASES[asset.asset_id] || [])];
    for (const phrase of phrases) {
      const p = normalizeText(phrase);
      if (p && combined.includes(p)) score += p.split(' ').length + 2;
    }
    return { asset, score };
  }).filter((x) => x.score >= 4).sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map((x) => publicAsset(x.asset));
}

function parseAssetMarkers(text, contextText) {
  const found = [];
  const seen = new Set();
  const cleaned = String(text || '').replace(/\[\[ASSET:([a-z0-9-]+)\]\]/gi, (match, id) => {
    const asset = byId.get(id.toLowerCase());
    if (asset && !seen.has(asset.asset_id)) {
      seen.add(asset.asset_id);
      found.push(publicAsset(asset));
    }
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  if (!found.length) {
    for (const asset of selectAssetsForTurn(cleaned, contextText)) {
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
