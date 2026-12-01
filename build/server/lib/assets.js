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

function parseAssetMarkers(text) {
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
  return { text: cleaned, assets: found };
}

loadAssets();

module.exports = { loadAssets, assetCatalogText, parseAssetMarkers };
