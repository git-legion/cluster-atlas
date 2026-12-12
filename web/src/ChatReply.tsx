import { Fragment, memo, useMemo, type ReactNode } from 'react';
import { FileCode2 } from 'lucide-react';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Code, Nodes } from 'mdast';
import { isMap, isScalar, parseAllDocuments } from 'yaml';

// Inspect the YAML syntax tree without expanding aliases or constructing objects.
function isManifest(source: string) {
  try {
    const docs = parseAllDocuments(source, { prettyErrors: false });
    const nonempty = docs.filter(({ contents }) => contents !== null && !(isScalar(contents) && contents.source === '' && contents.value === null));
    return nonempty.length > 0 && docs.every(d => !d.errors.length && !d.warnings.length)
      && nonempty.every(d => isMap(d.contents) && typeof d.get('apiVersion') === 'string' && typeof d.get('kind') === 'string');
  } catch { return false; }
}

function codeBlock(node: Code, lines: string[], fenceLines: Set<number>, topLevel: boolean) {
  const { start, end } = node.position!;
  // CommonMark renders indented code and incomplete fences too. Only a
  // parser-recognized pair of fences can introduce a manifest for review.
  if (end.line === start.line || !fenceLines.has(start.line) || !fenceLines.has(end.line))
    return { text: node.value, manifest: false };
  // At top level use the source verbatim (indentation, CRLF, and final newlines
  // all matter to YAML block scalars). Nested fences use the parser's value
  // without Markdown list/quote prefixes, restoring the final line ending.
  const body = lines.slice(start.line, end.line - 1).join('');
  const text = topLevel ? body : node.value + (/(\r\n|[\r\n])$/.exec(body)?.[1] ?? '');
  const manifest = !node.meta && /^(?:ya?ml)?$/i.test(node.lang || '') && isManifest(text);
  return { text, manifest };
}

function safeHref(value: string | undefined) {
  if (!value || !/^https?:\/\//i.test(value)) return;
  try { return new URL(value).href; } catch { return; }
}

function renderReply(source: string, review: (yaml: string) => void) {
  // HTML is text, even when placed immediately before a real Markdown fence.
  // Build React elements from a closed set of nodes; no HTML injection, image
  // requests, relative app links, or model-controlled element attributes.
  const fenceLines = new Set<number>();
  const root = fromMarkdown(source, {
    extensions: [{ disable: { null: ['htmlFlow', 'htmlText'] } }],
    mdastExtensions: [{ enter: { codeFencedFence(token) { fenceLines.add(token.start.line); } } }],
  });
  const lines = source.match(/[^\r\n]*(?:\r\n|[\r\n]|$)/g) ?? [];
  const definitions = new Map<string, string>();
  const drafts: string[] = [];
  function collectDefinitions(node: Nodes) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ('children' in node) node.children.forEach(collectDefinitions);
  }
  collectDefinitions(root);
  function render(node: Nodes, depth: number): ReactNode {
    const children = () => 'children' in node && node.children.map((c, i) => <Fragment key={i}>{render(c, depth + 1)}</Fragment>);
    switch (node.type) {
      case 'root': return children();
      case 'text': case 'html': return node.value;
      case 'paragraph': return <p>{children()}</p>;
      case 'break': return <br/>;
      case 'thematicBreak': return <hr/>;
      case 'blockquote': return <blockquote>{children()}</blockquote>;
      case 'emphasis': return <em>{children()}</em>;
      case 'strong': return <strong>{children()}</strong>;
      case 'heading': {
        const Heading = node.depth === 1 ? 'h4' : node.depth === 2 ? 'h5' : 'h6';
        return <Heading>{children()}</Heading>;
      }
      case 'list': return node.ordered ? <ol start={node.start ?? undefined}>{children()}</ol> : <ul>{children()}</ul>;
      case 'listItem': return <li>{children()}</li>;
      case 'inlineCode': return <code>{node.value}</code>;
      case 'code': {
        const { text, manifest } = codeBlock(node, lines, fenceLines, depth === 1);
        if (manifest) drafts.push(text);
        return <div className="ai-code"><pre tabIndex={0}><code>{text}</code></pre>
          {manifest && <button type="button" onClick={() => review(text)}><FileCode2 aria-hidden="true"/>Review in Deploy</button>}
        </div>;
      }
      case 'image': case 'imageReference': return node.alt || '[image]';
      case 'link': case 'linkReference': {
        const href = safeHref(node.type === 'link' ? node.url : definitions.get(node.identifier));
        return href ? <a href={href} target="_blank" rel="noopener noreferrer">{children()}</a> : children();
      }
      default: return null;
    }
  }
  const content = render(root, 0);
  return <>{content}
    {drafts.length > 1 && <button type="button" onClick={() => review(drafts.join('---\n'))}>
      Review all {drafts.length} YAML blocks in Deploy
    </button>}
  </>;
}

export const ChatReply = memo(function ChatReply({ text, onReviewYAML }: { text: string; onReviewYAML: (yaml: string) => void }) {
  const content = useMemo(() => {
    try { return renderReply(text, onReviewYAML); }
    catch { return <p className="ai-literal">{text}</p>; }
  }, [text, onReviewYAML]);
  return <div className="ai-markdown">{content}</div>;
});
