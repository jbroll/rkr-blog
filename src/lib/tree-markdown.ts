import { stringify } from 'yaml';
import type { BlockNode, BlockTree } from './blocks.ts';

function directive(node: BlockNode): string {
  const attrs = Object.entries(node.slots ?? {})
    .filter((e): e is [string, string] => typeof e[1] === 'string')
    .map(([k, v]) => `${k}="${v}"`)
    .join(' ');
  return `::${node.type}${attrs ? `{${attrs}}` : ''}`;
}

/** Inverse of migratePostToTree for flat trees (text, figure, video only).
 * Returns null when any other node type is present. */
export function treeToMarkdown(
  tree: BlockTree & { fields: Record<string, unknown> }
): string | null {
  const parts: string[] = [];
  for (const node of tree.body) {
    if (node.type === 'text') parts.push((node.markdown ?? '').trim());
    else if (node.type === 'figure' || node.type === 'video') parts.push(directive(node));
    else return null;
  }
  const front = `---\n${stringify(tree.fields)}---\n`;
  return parts.length ? `${front}\n${parts.join('\n\n')}\n` : front;
}
