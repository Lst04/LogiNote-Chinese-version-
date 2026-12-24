import { useMemo } from 'react';
import { WebMermaidDiagram } from './WebMermaidDiagram';

export type TextbookContentSegment = { type: 'text'; text: string } | { type: 'mermaid'; code: string };

/**
 * Splits section text into plain-text segments and fenced ```mermaid blocks.
 * Other fenced code blocks (and an unclosed fence) stay verbatim in the text.
 */
export function splitMermaidFences(source: string): TextbookContentSegment[] {
  const lines = String(source ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const segments: TextbookContentSegment[] = [];
  let textLines: string[] = [];
  let fence: { kind: 'mermaid' | 'other'; char: '`' | '~'; length: number; lines: string[] } | null = null;
  const flushText = (): void => {
    const text = textLines.join('\n');
    if (text.trim()) segments.push({ type: 'text', text });
    textLines = [];
  };
  for (const line of lines) {
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[ \t]*$/u.exec(line);
      if (open) {
        const char = open[1][0] as '`' | '~';
        if (open[2].toLowerCase() === 'mermaid') {
          flushText();
          fence = { kind: 'mermaid', char, length: open[1].length, lines: [] };
        } else {
          fence = { kind: 'other', char, length: open[1].length, lines: [line] };
        }
      } else {
        textLines.push(line);
      }
      continue;
    }
    const closing = new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`, 'u');
    if (closing.test(line)) {
      if (fence.kind === 'mermaid') {
        segments.push({ type: 'mermaid', code: fence.lines.join('\n').trim() });
      } else {
        textLines.push(...fence.lines, line);
      }
      fence = null;
    } else {
      fence.lines.push(line);
    }
  }
  if (fence) {
    if (fence.kind === 'mermaid') {
      // Unclosed fence: keep source text untouched.
      textLines.push('```mermaid', ...fence.lines);
    } else {
      textLines.push(...fence.lines);
    }
  }
  flushText();
  return segments.length > 0 ? segments : [{ type: 'text', text: '' }];
}

/** Renders chapter/page section text with in-browser Mermaid diagrams for fenced blocks. */
export function WebTextbookSectionBody({ text }: { text: string }) {
  const segments = useMemo(() => splitMermaidFences(text), [text]);
  return (
    <div className="web-textbook-section-body">
      {segments.map((segment, index) => segment.type === 'mermaid'
        ? <WebMermaidDiagram key={`mermaid-${index}`} code={segment.code} />
        : <p key={`text-${index}`} className="web-textbook-text" style={{ whiteSpace: 'pre-wrap' }}>{segment.text}</p>)}
    </div>
  );
}
