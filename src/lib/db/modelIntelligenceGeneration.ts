/**
 * Write generation for the `model_intelligence` table.
 *
 * Bulk writers (the `models_dev_tier` rebuild) bump this counter inside their
 * transaction; in-memory readers (auto-combo task fitness) compare it against
 * the generation they cached under and drop their lookups when it moved. A
 * dependency-free leaf so the DB module and open-sse readers can both import it
 * without a cycle.
 */

let writeGeneration = 0;

export function bumpModelIntelligenceWriteGeneration(): number {
  writeGeneration += 1;
  return writeGeneration;
}

export function getModelIntelligenceWriteGeneration(): number {
  return writeGeneration;
}
