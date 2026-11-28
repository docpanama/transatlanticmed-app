#!/usr/bin/env node
/**
 * setup-ai-tmc-vector-store.mjs — AI-TMC knowledge-base setup
 *
 * Creates one OpenAI vector store named "AI-TMC" and uploads the staged
 * AI-TMC source files, so the Render proxy can use OpenAI file search at
 * run time.
 *
 * USAGE
 *   export OPENAI_API_KEY="sk-..."        # env var only; never paste into
 *                                          # chat, code, or a file.
 *   node setup-ai-tmc-vector-store.mjs <ai-tmc-sources-folder>
 *
 *   Options:
 *     --dry-run       check which files are present/missing; call no API
 *     --prefix <name> prefix for the store name, e.g. --prefix v2 -> "v2 AI-TMC"
 *
 * WHAT IT PRINTS
 *   AI_TMC_VECTOR_STORE_ID=vs_...
 *   Paste that into Render as AI_TMC_VECTOR_STORE_ID.
 *
 * REQUIREMENTS
 *   Node 24+ (native fetch / FormData / Blob; no npm install needed).
 *
 * SAFETY
 *   Re-running creates a NEW vector store. It never edits or deletes an
 *   existing store.
 */

import { existsSync, statSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";

const API_BASE = "https://api.openai.com/v1";
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const POLL_INTERVAL_MS = 5_000;
const POLL_TIMEOUT_MS = 30 * 60 * 1000;

const FILES = [
  "ADTMC-MEDCOM-Pam-40-7-21.pdf",
  "AI-TMC_source_index.txt",
  "Musculoskeletal SRTs.pdf",
  "Pocket Vision Screen.pdf",
  "MACE Card.pdf",
  "Concussion Algorithm.pdf",
  "lab_basics.txt",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  console.error(`\nERROR: ${message}\n`);
  process.exit(1);
}

async function api(path, { method = "GET", body, isForm = false } = {}) {
  const headers = { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` };
  if (body && !isForm) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const detail = json?.error?.message ?? text.slice(0, 500);
    fail(`OpenAI API ${method} ${path} failed (${res.status}): ${detail}`);
  }
  return json;
}

const rawArgs = process.argv.slice(2);
const flags = new Set(rawArgs.filter((a) => a.startsWith("--")));
const positionals = rawArgs.filter((a) => !a.startsWith("--"));

let prefix = "";
const prefixIdx = rawArgs.indexOf("--prefix");
if (prefixIdx !== -1) {
  prefix = rawArgs[prefixIdx + 1] ?? "";
  if (!prefix || prefix.startsWith("--")) fail("--prefix needs a value, e.g. --prefix v2");
}

const dryRun = flags.has("--dry-run");
if (positionals.length !== 1) {
  fail("Usage: node setup-ai-tmc-vector-store.mjs <ai-tmc-sources-folder> [--dry-run]");
}

const dir = positionals[0];
if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`Folder not found: ${dir}`);

if (!dryRun && !process.env.OPENAI_API_KEY) {
  fail(
    "OPENAI_API_KEY is not set.\n" +
      "Run:\n" +
      "  export OPENAI_API_KEY=\"sk-...\"\n" +
      "  node setup-ai-tmc-vector-store.mjs <ai-tmc-sources-folder>\n" +
      "The key is never accepted as a command-line argument.",
  );
}

const missing = [];
const present = [];
for (const name of FILES) {
  const path = join(dir, name);
  if (!existsSync(path)) {
    missing.push(name);
    continue;
  }
  const size = statSync(path).size;
  if (size > MAX_FILE_BYTES) {
    missing.push(`${name} (over 512 MB limit)`);
    continue;
  }
  present.push({ name, path, size });
}

console.log("Vector-store setup — AI-TMC");
console.log(`Source folder: ${dir}`);
console.log(`Found ${present.length}/${FILES.length} files.`);
for (const f of present) console.log(`  present: ${f.name} (${(f.size / 1024).toFixed(1)} KB)`);
if (missing.length) {
  console.error("\nWARNING — missing files:");
  for (const name of missing) console.error(`  MISSING: ${name}`);
}
if (!present.length) fail("No AI-TMC files found — nothing to upload.");
if (dryRun) {
  console.log("\n--dry-run: stopping before any API call.");
  process.exit(missing.length ? 1 : 0);
}

console.log("\nUploading files to OpenAI (POST /v1/files) …");
const fileIds = [];
for (const { name, path } of present) {
  const form = new FormData();
  form.append("purpose", "assistants");
  const contentType = path.endsWith(".txt") ? "text/plain" : "application/pdf";
  form.append("file", new Blob([readFileSync(path)], { type: contentType }), basename(path));
  const uploaded = await api("/files", { method: "POST", body: form, isForm: true });
  fileIds.push(uploaded.id);
  console.log(`  uploaded ${name} -> ${uploaded.id}`);
}

const storeName = prefix ? `${prefix} AI-TMC` : "AI-TMC";
console.log(`Creating vector store "${storeName}" …`);
const created = await api("/vector_stores", { method: "POST", body: { name: storeName } });
console.log(`  store id: ${created.id}`);

console.log("Attaching files …");
const batch = await api(`/vector_stores/${created.id}/file_batches`, {
  method: "POST",
  body: { file_ids: fileIds },
});
console.log(`  batch id: ${batch.id} — polling for indexing to complete …`);
const started = Date.now();
for (;;) {
  const status = await api(`/vector_stores/${created.id}/file_batches/${batch.id}`);
  const counts = status.file_counts ?? {};
  console.log(
    `  … ${status.status} (completed ${counts.completed ?? 0}, failed ${counts.failed ?? 0}, in progress ${counts.in_progress ?? 0}, total ${counts.total ?? fileIds.length})`,
  );
  if (status.status === "completed") break;
  if (status.status === "failed" || status.status === "cancelled") fail(`File batch ${status.status}.`);
  if (Date.now() - started > POLL_TIMEOUT_MS) fail(`Indexing did not finish within ${POLL_TIMEOUT_MS / 60000} minutes. Store ${created.id} still exists.`);
  await sleep(POLL_INTERVAL_MS);
}

const listing = await api(`/vector_stores/${created.id}/files?limit=100`);
const failed = (listing.data ?? []).filter((f) => f.status === "failed");
for (const f of failed) console.error(`  FAILED to index: file ${f.id} — ${f.last_error?.message ?? "no detail returned"}`);
const completed = (listing.data ?? []).filter((f) => f.status === "completed").length;
console.log(`Indexed: ${completed}/${fileIds.length} files completed${failed.length ? `, ${failed.length} failed` : ""}.`);

console.log("\n============================================================");
console.log(`AI_TMC_VECTOR_STORE_ID=${created.id}`);
console.log("============================================================");
if (missing.length) console.error("Reminder: missing files were not uploaded. Fix the folder and re-run to build a complete store.");
