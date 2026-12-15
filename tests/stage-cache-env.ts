export function pointStageCacheAt(dir: string): () => void {
  const previous = process.env.STAGE_CACHE_DIR;
  process.env.STAGE_CACHE_DIR = dir;
  return () => {
    if (previous === undefined) delete process.env.STAGE_CACHE_DIR;
    else process.env.STAGE_CACHE_DIR = previous;
  };
}
