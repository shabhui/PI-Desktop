export type MarkdownRenderChunk = {
  offset: number;
  original: string;
  blocks: readonly string[];
};

const RENDER_CHUNK_SIZE = 64;

/** Stable, non-DOM boundaries around completed paragraphs during streaming. */
export function reconcileMarkdownRenderChunks(
  previous: readonly MarkdownRenderChunk[] | undefined,
  blocks: readonly string[],
  original: string,
): readonly MarkdownRenderChunk[] {
  const chunks: MarkdownRenderChunk[] = [];
  let offset = 0;
  for (let start = 0; start < blocks.length; start += RENDER_CHUNK_SIZE) {
    const end = Math.min(start + RENDER_CHUNK_SIZE, blocks.length);
    let length = 0;
    for (let i = start; i < end; i++) length += blocks[i].length;
    const source = original.slice(offset, offset + length);
    const prior = previous?.[chunks.length];
    const unchanged = prior && prior.offset === offset && prior.original === source &&
      prior.blocks.length === end - start &&
      prior.blocks.every((block, index) => block === blocks[start + index]);
    chunks.push(unchanged ? prior : {
      offset,
      original: source,
      blocks: blocks.slice(start, end),
    });
    offset += length;
  }
  return previous && previous.length === chunks.length &&
    previous.every((chunk, index) => chunk === chunks[index]) ? previous : chunks;
}
