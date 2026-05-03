#!/usr/bin/env node
// Validator for Nuclear Reprocessing mod datasets.
// Ports the Coal Power / Chemistry & Plastics pattern with one new addition:
// BLOCK REPLACEMENT VALIDATION. Blocks carrying a `replaces` marker are
// validated against the named source — currently only "base-game" is
// supported — to confirm the id actually exists in that source. Without this
// check, a typo in a replacement id would silently ship a brand-new block
// rather than the intended override.
//
// Cross-reference scope:
//   1. JSON Schema validation (envelope, index, item, block).
//   2. Cross-reference: every ingredient id, buildComponents id, producesIds,
//      and fuel.consumesId must resolve to a base-game id OR a local id
//      defined in this mod.
//   3. Cross-reference: every `recipe.producedBy` display name must match a
//      base-game or local block displayName, or one of a small set of
//      well-known non-block producers.
//   4. `replaces` validation: for any block with `replaces.sourceMod ===
//      "base-game"`, confirm the block's id appears in the base-game data.
//
// Env overrides:
//   BASE_GAME_REPO — path to space-engineer-2-base-game (default: ../space-engineer-2-base-game)

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const load = (p) => JSON.parse(readFileSync(resolve(repoRoot, p), "utf8"));
const loadAbs = (p) => JSON.parse(readFileSync(p, "utf8"));

const ajv = new Ajv({ allErrors: true, strict: true });
addFormats.default(ajv);

const envelopeSchema = load("schemas/envelope.schema.json");
const indexSchema = load("schemas/index.schema.json");
const itemSchema = load("schemas/resource-item.schema.json");
const blockSchema = load("schemas/resource-block.schema.json");

const validateEnvelope = ajv.compile(envelopeSchema);
const validateIndex = ajv.compile(indexSchema);
const validateItem = ajv.compile(itemSchema);
const validateBlock = ajv.compile(blockSchema);

const index = load("index.json");

// Base-game cross-reference.
const baseRepoPath =
  process.env.BASE_GAME_REPO ??
  resolve(repoRoot, "..", "space-engineer-2-base-game");

let baseLoaded = false;
let baseVersion = null;
const baseRawIds = new Set();
const baseItemIds = new Set();
const baseItemDisplayNames = new Set();
const baseBlockDisplayNames = new Set();
const baseBlockIds = new Set();

const baseRawPath = resolve(baseRepoPath, "data/raw-resources.json");
const baseIndexPath = resolve(baseRepoPath, "index.json");
const baseBlocksDir = resolve(baseRepoPath, "data/blocks");

if (existsSync(baseRawPath)) {
  if (existsSync(baseIndexPath)) {
    const baseIndex = loadAbs(baseIndexPath);
    baseVersion = baseIndex.version;
  }

  const baseRaw = loadAbs(baseRawPath);
  for (const r of baseRaw.resources) baseRawIds.add(r.id);

  const itemFiles = [
    "data/components/simple.json",
    "data/components/complex.json",
    "data/components/high-tech.json",
    "data/refinery-products.json",
    "data/character-gear.json",
    "data/ammunition.json",
  ];
  for (const rel of itemFiles) {
    const abs = resolve(baseRepoPath, rel);
    if (!existsSync(abs)) continue;
    const doc = loadAbs(abs);
    for (const r of doc.resources) {
      baseItemIds.add(r.id);
      if (r.displayName) baseItemDisplayNames.add(r.displayName);
    }
  }

  const walkBlocks = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const s = statSync(p);
      if (s.isDirectory()) walkBlocks(p);
      else if (name.endsWith(".json")) {
        const doc = loadAbs(p);
        for (const r of doc.resources ?? []) {
          if (r.displayName) baseBlockDisplayNames.add(r.displayName);
          if (r.id) {
            baseBlockIds.add(r.id);
            // Power cells etc. live under blocks/ but need to be reachable as
            // ingredient ids too — track them in both sets.
            baseItemIds.add(r.id);
          }
        }
      }
    }
  };
  walkBlocks(baseBlocksDir);

  baseLoaded = true;
  console.log(
    `✓ base-game v${baseVersion ?? "?"} cross-ref loaded: ${baseRawIds.size} raw ids, ${baseItemIds.size} item/block ids, ${baseBlockIds.size} block ids, ${baseBlockDisplayNames.size} block displayNames`,
  );
} else {
  console.warn(
    `! base-game repo not found at ${baseRepoPath} — skipping cross-reference checks (set BASE_GAME_REPO to enable)`,
  );
}

const nonBlockProducers = new Set(["Backpack Building"]);

// Local ids.
const localItemIds = new Set();
const localItemDisplayNames = new Set();
const localBlockIds = new Set();
const localBlockDisplayNames = new Set();

let failures = 0;
const report = (label, errors) => {
  if (!errors || errors.length === 0) return;
  failures += errors.length;
  console.error(`✗ ${label}`);
  for (const err of errors) {
    console.error(`    ${err.instancePath || "(root)"} ${err.message}`);
    if (err.params && Object.keys(err.params).length) {
      console.error(`      params: ${JSON.stringify(err.params)}`);
    }
  }
};

const fail = (msg) => {
  console.error(`✗ ${msg}`);
  failures += 1;
};

const recordKindFor = (datasetId) => {
  if (datasetId === "items") return { kind: "item", fn: validateItem };
  if (datasetId.startsWith("blocks-")) return { kind: "block", fn: validateBlock };
  throw new Error(`Unknown dataset id: ${datasetId}`);
};

if (!validateIndex(index)) {
  report("index.json", validateIndex.errors);
} else {
  console.log("✓ index.json");
}

const perDatasetRecords = new Map();
for (const entry of index.datasets) {
  const data = load(entry.path);
  const label = entry.path;

  if (!validateEnvelope(data)) {
    report(`${label} (envelope)`, validateEnvelope.errors);
    continue;
  }

  const { kind, fn } = recordKindFor(entry.id);
  let recordFailures = 0;
  for (const [i, rec] of data.resources.entries()) {
    const recLabel = `${label} [${i}] ${kind} record "${rec.id ?? "?"}"`;
    if (!fn(rec)) {
      recordFailures += fn.errors.length;
      report(recLabel, fn.errors);
    } else {
      if (kind === "item") {
        localItemIds.add(rec.id);
        if (rec.displayName) localItemDisplayNames.add(rec.displayName);
      }
      if (kind === "block") {
        localBlockIds.add(rec.id);
        if (rec.displayName) localBlockDisplayNames.add(rec.displayName);
      }
    }
  }

  if (data.resources.length !== entry.entryCount) {
    fail(
      `${label} — index declares ${entry.entryCount} entries but file has ${data.resources.length}`,
    );
  }
  if (recordFailures === 0) {
    console.log(`✓ ${label} (${data.resources.length} ${kind} records)`);
  }
  perDatasetRecords.set(entry.id, data.resources);
}

// `replaces` validation — runs regardless of base-game presence so missing
// markers are caught early; the source-existence check is the only step that
// needs base-game loaded.
for (const [datasetId, recs] of perDatasetRecords.entries()) {
  if (!datasetId.startsWith("blocks-")) continue;
  const entry = index.datasets.find((d) => d.id === datasetId);
  for (const rec of recs) {
    if (!rec.replaces) continue;
    const label = `${entry.path} record "${rec.id}"`;

    if (rec.replaces.sourceMod === "base-game") {
      if (!baseLoaded) {
        console.warn(
          `! ${label} has replaces.sourceMod = "base-game" but base-game repo isn't loaded — skipping existence check for this replacement`,
        );
        continue;
      }
      if (!baseBlockIds.has(rec.id)) {
        fail(
          `${label} declares replaces.sourceMod = "base-game" but id "${rec.id}" does not exist in base-game v${baseVersion ?? "?"} — either the id is a typo or the base-game has moved on`,
        );
      } else if (
        baseVersion &&
        rec.replaces.sourceVersion !== baseVersion
      ) {
        console.warn(
          `! ${label} replaces.sourceVersion = "${rec.replaces.sourceVersion}" but base-game is now v${baseVersion} — verify the replacement is still correct`,
        );
      }
    } else {
      // Sibling-mod replacements are allowed by the schema but not yet
      // supported by this validator. Emit a warning rather than failing so
      // future mods can introduce the pattern without blocking.
      console.warn(
        `! ${label} has replaces.sourceMod = "${rec.replaces.sourceMod}" — sibling-mod replacement is not validated in this mod's validator (extend when needed)`,
      );
    }
  }
}

if (baseLoaded) {
  const ids = new Set([
    ...baseRawIds,
    ...baseItemIds,
    ...localItemIds,
    ...localBlockIds,
  ]);
  const isKnownProducer = (name) =>
    baseBlockDisplayNames.has(name) ||
    localBlockDisplayNames.has(name) ||
    nonBlockProducers.has(name);

  // Items: check recipes.
  const itemRecs = perDatasetRecords.get("items") ?? [];
  for (const rec of itemRecs) {
    const label = `data/items.json record "${rec.id}"`;
    for (const [ri, recipe] of (rec.recipes ?? []).entries()) {
      if (!isKnownProducer(recipe.producedBy)) {
        fail(
          `${label} — recipe[${ri}] producedBy "${recipe.producedBy}" does not match any base-game or local block displayName (nor a known non-block producer)`,
        );
      }
      for (const [ii, ing] of recipe.ingredients.entries()) {
        if (!ids.has(ing.id)) {
          fail(
            `${label} — recipe[${ri}].ingredients[${ii}].id "${ing.id}" is not a base-game or local raw/item/block id`,
          );
        }
      }
    }
  }

  // Blocks: check buildComponents + producesIds + fuel.consumesId.
  for (const [datasetId, recs] of perDatasetRecords.entries()) {
    if (!datasetId.startsWith("blocks-")) continue;
    const entry = index.datasets.find((d) => d.id === datasetId);
    for (const rec of recs) {
      const label = `${entry.path} record "${rec.id}"`;
      for (const [ci, comp] of rec.buildComponents.entries()) {
        if (!ids.has(comp.id)) {
          fail(
            `${label} — buildComponents[${ci}].id "${comp.id}" is not a base-game or local raw/item/block id`,
          );
        }
      }
      const pIds = rec.production?.producesIds ?? [];
      for (const [pi, pid] of pIds.entries()) {
        if (!ids.has(pid)) {
          fail(
            `${label} — production.producesIds[${pi}] "${pid}" is not a base-game or local raw/item/block id`,
          );
        }
      }
      const fuelId = rec.fuel?.consumesId;
      if (fuelId && !ids.has(fuelId)) {
        fail(
          `${label} — fuel.consumesId "${fuelId}" is not a base-game or local raw/item/block id`,
        );
      }
    }
  }

  const sumEntries = index.datasets.reduce((a, d) => a + d.entryCount, 0);
  if (index.totalEntries !== sumEntries) {
    fail(
      `index.json — totalEntries declares ${index.totalEntries} but dataset entryCount sum is ${sumEntries}`,
    );
  }
}

if (failures > 0) {
  console.error(`\n${failures} validation error(s)`);
  process.exit(1);
}
console.log("\nAll datasets valid.");
