'use strict';

function parseVitalsBlock(text) {
  if (typeof text !== 'string') return false;
  const match = text.match(/```vitals\s*([\s\S]*?)```/i);
  if (!match) return false;
  try {
    const parsed = JSON.parse(match[1].trim());
    return Boolean(parsed && parsed.request === true);
  } catch (_) {
    return true;
  }
}

function stripVitalsBlock(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/```vitals\s*[\s\S]*?```/gi, '').trim();
}

module.exports = { parseVitalsBlock, stripVitalsBlock };
