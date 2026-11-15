// Render JSON block trees to HTML. Containers become divs (flexbox is
// a theme concern); text leaves render their markdown DSL through the
// existing post pipeline; figure/video leaves delegate to the widget
// registry; macro instances expand against a RenderMacroLib.

import { type BlockNode, type BlockTree, detectCycle, resolveSlots, type Slots } from './blocks.ts';
import { hasElement, renderGrid } from './blocks-render-grid.ts';
import {
  renderAccordion,
  renderButton,
  renderEmbed,
  renderMarkdown,
  renderMarquee,
  renderProgress,
  textOf
} from './blocks-render-leaves.ts';
import { escapeText, type RenderCtx } from './content.ts';
import { readGridSlots } from './grid.ts';
import type { Campaign } from './site-org-settings.ts';
import type { DirectiveNode } from './widgets.ts';

/** Minimal macro source for the renderer. Task 3 provides the
 * file-backed implementation; the renderer only needs lookup. */
export interface RenderMacroLib {
  get(name: string): { defaults: Slots; tree: BlockNode } | undefined;
}

/** Direct macro-instance names inside a tree (one level). */
function directRefs(node: BlockNode): string[] {
  if (node.type === 'macro') return [node.macro];
  return node.type === 'grid' ? node.children.flatMap(directRefs) : [];
}

/** Build an adjacency map by walking macro trees from `root`. */
function adjacencyFrom(lib: RenderMacroLib, root: string): Record<string, string[]> {
  const adj: Record<string, string[]> = {};
  const queue = [root];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    const def = lib.get(name);
    const refs = def ? directRefs(def.tree) : [];
    adj[name] = refs;
    for (const r of refs) if (!seen.has(r)) queue.push(r);
  }
  return adj;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g;

/** Replace `{{name}}` in every string of a macro tree with the resolved
 * slot value. A name with no string or number value renders empty. */
function fillPlaceholders<T>(value: T, slots: Slots): T {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (_whole, name: string) => {
      const v = slots[name];
      return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => fillPlaceholders(v, slots)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, fillPlaceholders(v, slots)])
    ) as T;
  }
  return value;
}

const isRecord = (v: unknown): v is Slots => !!v && typeof v === 'object' && !Array.isArray(v);

/** A placeholder fills as a string, but the grid reads numbers and booleans.
 * Only slots that were placeholders in the definition are coerced. */
function coerceGridSlots(filled: Slots, raw: Slots): Slots {
  const out = { ...filled };
  const isPlaceholder = (k: string) => typeof raw[k] === 'string' && /\{\{/.test(raw[k] as string);
  if (isPlaceholder('cols') && typeof out.cols === 'string' && /^\d+$/.test(out.cols)) {
    out.cols = Number(out.cols);
  }
  for (const k of ['box', 'band']) {
    if (!isPlaceholder(k)) continue;
    if (out[k] === 'true') out[k] = true;
    else if (out[k] === '') out[k] = false;
  }
  return out;
}

/** Fill placeholders through a macro tree. A grid whose `each` slot names
 * a list repeats its children once per item, item values shadowing `slots`. */
function fillTree(node: BlockNode, slots: Slots): BlockNode {
  if (node.type !== 'grid') return fillPlaceholders(node, slots);
  const { each, ...own } = node.slots ?? {};
  const filledSlots = coerceGridSlots(fillPlaceholders(own, slots), own);
  const gridSlots = node.slots ? { slots: filledSlots } : {};
  if (each === undefined) {
    return { ...node, ...gridSlots, children: node.children.map((k) => fillTree(k, slots)) };
  }
  const list = typeof each === 'string' ? slots[each] : undefined;
  const items = Array.isArray(list) ? list.filter(isRecord) : [];
  const children = items.flatMap((item) =>
    node.children.map((k) => fillTree(k, { ...slots, ...item }))
  );
  return { ...node, ...gridSlots, children };
}

/** A macro instance's tree with its slots filled in. Tree slots (theme,
 * edge) plus explicit overrides survive; defaults feed placeholders only.
 * Overrides for a root-grid placeholder are re-coerced, since the raw
 * instance values would otherwise undo the number/boolean coercion. */
function expandInstance(
  node: Extract<BlockNode, { type: 'macro' }>,
  def: { defaults: Slots; tree: BlockNode }
): BlockNode {
  const overrides = node.slots ?? {};
  const merged = resolveSlots({ defaults: def.defaults }, overrides).slots;
  const filled = fillTree(def.tree, merged);
  const slots = { ...(filled.slots ?? {}), ...overrides };
  return {
    ...filled,
    slots: filled.type === 'grid' ? coerceGridSlots(slots, def.tree.slots ?? {}) : slots
  } as BlockNode;
}

const MACRO_NAME = /^[a-z][a-z0-9-]*$/;

function leafDirective(name: string, attrs: Record<string, string>): DirectiveNode {
  const attributes: Record<string, string | null | undefined> = { ...attrs };
  return { type: 'leafDirective', name, attributes, children: [] };
}

function strSlots(slots: Slots | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(slots ?? {})) {
    if (v === undefined || v === null) continue;
    out[k] = Array.isArray(v) ? v.join(',') : String(v);
  }
  return out;
}

/** Optional render decorations, shared by `renderNode` and
 * `renderBlockTree`. `mark` returns an invisible prefix (the editor uses
 * an HTML comment carrying the node's tree path) that is prepended to
 * every non-empty node so the browser can zip the DOM back to tree
 * paths. Absent `mark`, output is byte-identical to the public render. */
interface RenderNodeOpts {
  mark?: (path: number[]) => string;
  /** Figures for progress blocks with `source: "site"`. */
  campaign?: Campaign;
}

/** Render one node, then (when marking) prepend its path marker.
 * When marking, every node renders something (blank text renders an
 * edit placeholder), so every node gets a marker and the client's
 * render-order flattening (unified-hydrate.ts) skips nothing. */
async function renderNode(
  node: BlockNode,
  ctx: RenderCtx,
  lib: RenderMacroLib,
  stack: string[],
  path: number[],
  opts?: RenderNodeOpts
): Promise<string> {
  const html = await renderNodeHtml(node, ctx, lib, stack, path, opts);
  if (!opts?.mark) return html;
  // An empty node still needs its marker: the editor plants a stand-in to select.
  return `${opts.mark(path)}${html}`;
}

async function renderNodeHtml(
  node: BlockNode,
  ctx: RenderCtx,
  lib: RenderMacroLib,
  stack: string[],
  path: number[],
  opts?: RenderNodeOpts
): Promise<string> {
  // Render a container's children with their index appended to the path.
  const renderKids = (kids: BlockNode[]): Promise<string[]> =>
    Promise.all(kids.map((k, i) => renderNode(k, ctx, lib, stack, [...path, i], opts)));

  switch (node.type) {
    case 'grid':
      return renderGrid(node, await renderKids(node.children), ctx, Boolean(opts?.mark));
    case 'text': {
      const md = node.markdown ?? textOf(node.slots?.markdown);
      // Blank text is invisible to readers; the editor needs an element to type into.
      if (!md) return opts?.mark ? '<p class="rkr-unified-blank" data-rkr-blank></p>\n' : '';
      return renderMarkdown(md, ctx);
    }
    case 'figure':
    case 'video': {
      return ctx.widgets.dispatch(node.type, leafDirective(node.type, strSlots(node.slots)), ctx);
    }
    case 'button':
      return renderButton(node.slots, Boolean(opts?.mark));
    case 'marquee':
      return renderMarquee(node.slots);
    case 'accordion':
      return renderAccordion(node.slots, ctx);
    case 'progress':
      return renderProgress(node.slots, opts?.campaign);
    case 'embed':
      return renderEmbed(node.slots);
    case 'macro': {
      if (stack.includes(node.macro)) return `<!-- macro cycle: ${escapeText(node.macro)} -->`;
      const def = lib.get(node.macro);
      if (!def) return `<!-- unknown macro: ${escapeText(node.macro)} -->`;
      if (detectCycle(adjacencyFrom(lib, node.macro), node.macro)) {
        return `<!-- macro cycle: ${escapeText(node.macro)} -->`;
      }
      // The instance is one editable unit: mark the instance path once,
      // render the expansion internals unmarked.
      const expanded = expandInstance(node, def);
      const unmarked = opts?.campaign ? { campaign: opts.campaign } : undefined;
      const inner = [...stack, node.macro];
      const cls = MACRO_NAME.test(node.macro) ? `rkr-macro-${node.macro}` : '';
      if (expanded.type === 'grid') {
        const kids = await Promise.all(
          expanded.children.map((k, i) => renderNode(k, ctx, lib, inner, [...path, i], unmarked))
        );
        return renderGrid(expanded, kids, ctx, false, cls);
      }
      const html = await renderNodeHtml(expanded, ctx, lib, inner, path, unmarked);
      return cls && hasElement(html) ? `<div class="${cls}">${html}</div>\n` : html;
    }
    default: {
      // Page trees are validated on save and macros on load; this guards
      // anything that slipped past, without taking the page down.
      // biome-ignore lint/suspicious/noConsole: no request logger reaches the renderer
      console.warn(`renderBlockTree: unknown block type ${(node as { type: unknown }).type}`);
      return '';
    }
  }
}

/** Raw figure `ids` strings and band `bg` ids in a tree, expanding each macro instance
 * with its own slots as the renderer does (cycle-guarded). Callers feed
 * these to the image-map prepass, which splits comma lists itself. */
export function collectBlockFigureIds(tree: BlockTree, lib?: RenderMacroLib): string[] {
  const out: string[] = [];
  const walk = (node: BlockNode, stack: string[]): void => {
    if (node.type === 'figure' && typeof node.slots?.ids === 'string' && node.slots.ids) {
      out.push(node.slots.ids);
      return;
    }
    if (node.type === 'macro') {
      const def = stack.includes(node.macro) ? undefined : lib?.get(node.macro);
      if (def) walk(expandInstance(node, def), [...stack, node.macro]);
      return;
    }
    if (node.type !== 'grid') return;
    const { bg } = readGridSlots(node.slots);
    if (bg) out.push(bg);
    for (const k of node.children) walk(k, stack);
  };
  for (const n of tree.body) walk(n, []);
  return out;
}

/** Render a whole page tree. Unknown macros and cycles become HTML
 * comments so authoring errors are visible without breaking the page.
 * Passing `opts.mark` prefixes each rendered node with the marker it
 * returns (used by the unified editor to address nodes); without it the
 * output is the public page, byte-for-byte. */
export async function renderBlockTree(
  tree: BlockTree,
  ctx: RenderCtx,
  lib: RenderMacroLib,
  opts?: RenderNodeOpts
): Promise<string> {
  const out = await Promise.all(tree.body.map((n, i) => renderNode(n, ctx, lib, [], [i], opts)));
  return out.join('');
}
