import { readFile } from 'node:fs/promises';
import { DocumentParseError } from './errors.js';
import type { StructuredDocument } from './types.js';
import { buildStructuredDocument, buildTextStructuredDocument, type LocatedTextBlock } from './structuredDocument.js';
import { unzipOfficeSafe } from './zip.js';
import { extractPdfStructured } from './pdf.js';

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/gu, (_match, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&');
}

function textNodes(xml: string, namespace: 'w' | 'a'): string[] {
  const expression = new RegExp(`<${namespace}:t(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${namespace}:t>`, 'giu');
  return [...xml.matchAll(expression)]
    .map(match => decodeXml(match[1]).replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
}

function xmlEntry(entries: Record<string, Uint8Array>, name: string): string {
  const value = entries[name];
  return value ? new TextDecoder('utf-8').decode(value) : '';
}

function numberedEntryNames(entries: Record<string, Uint8Array>, expression: RegExp): string[] {
  return Object.keys(entries)
    .filter(name => expression.test(name))
    .sort((left, right) => {
      const leftNumber = Number(/(\d+)\.xml$/u.exec(left)?.[1] || 0);
      const rightNumber = Number(/(\d+)\.xml$/u.exec(right)?.[1] || 0);
      return leftNumber - rightNumber;
    });
}

function extractDocxLocatedBlocks(buffer: Uint8Array): LocatedTextBlock[] {
  const entries = unzipOfficeSafe(buffer, name => name === 'word/document.xml');
  const documentXml = xmlEntry(entries, 'word/document.xml');
  if (!documentXml) throw new DocumentParseError('parse_failed', 'DOCX 缺少 word/document.xml。');
  const paragraphs = [...documentXml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/giu)];
  const headingStack: string[] = [];
  let sectionPath = '';
  return paragraphs.flatMap((match, paragraphIndex): LocatedTextBlock[] => {
    const body = match[1];
    const text = textNodes(body, 'w').join('').trim();
    if (!text) return [];
    const style = /<w:pStyle[^>]*w:val="([^"]+)"/iu.exec(body)?.[1] || '';
    const heading = /(?:heading|标题)\s*([1-6])/iu.exec(style)?.[1];
    if (heading) {
      const level = Number(heading);
      headingStack.length = level - 1;
      headingStack.push(text);
      sectionPath = headingStack.filter(Boolean).join(' > ');
    }
    return [{
      text: `${heading ? `${'#'.repeat(Number(heading))} ` : ''}${text}`,
      kind: heading ? 'heading' : 'paragraph',
      sectionPath,
      locator: { kind: 'docx', paragraphIndex },
    }];
  });
}

function extractPptxLocatedBlocks(buffer: Uint8Array): LocatedTextBlock[] {
  const entries = unzipOfficeSafe(buffer, name => /^ppt\/(?:slides\/slide\d+\.xml|notesSlides\/notesSlide\d+\.xml)$/u.test(name));
  const slideNames = numberedEntryNames(entries, /^ppt\/slides\/slide\d+\.xml$/u);
  if (slideNames.length === 0) throw new DocumentParseError('parse_failed', 'PPTX 中没有可读取的幻灯片。');
  return slideNames.flatMap((name, index): LocatedTextBlock[] => {
    const slideIndex = index + 1;
    const slideText = textNodes(xmlEntry(entries, name), 'a');
    const title = slideText[0] || `第 ${slideIndex} 页`;
    const body = slideText.slice(1);
    const sectionPath = `第 ${slideIndex} 页 · ${title}`;
    const notes = textNodes(xmlEntry(entries, `ppt/notesSlides/notesSlide${slideIndex}.xml`), 'a')
      .filter(item => item !== String(slideIndex));
    return [
      {
        text: `# ${sectionPath}`,
        kind: 'heading',
        sectionPath,
        locator: { kind: 'pptx', slideIndex, shapeIndex: 0 },
      },
      ...body.map((text, shapeIndex): LocatedTextBlock => ({
        text,
        kind: 'paragraph',
        sectionPath,
        locator: { kind: 'pptx', slideIndex, shapeIndex: shapeIndex + 1 },
      })),
      ...(notes.length ? [{
        text: '## 演讲者备注',
        kind: 'heading' as const,
        sectionPath: `${sectionPath} > 演讲者备注`,
        locator: { kind: 'pptx' as const, slideIndex, notes: true },
      }, ...notes.map((text, shapeIndex): LocatedTextBlock => ({
        text,
        kind: 'notes',
        sectionPath: `${sectionPath} > 演讲者备注`,
        locator: { kind: 'pptx', slideIndex, shapeIndex, notes: true },
      }))] : []),
    ];
  });
}

export interface ExtractOptions {
  pythonBin: string;
  pdfScriptPath: string;
  timeoutMs: number;
  signal?: AbortSignal;
  memoryLimitMb?: number;
  acquireParseSlot?: () => Promise<() => void>;
}

/**
 * Server-side structured document extraction for the Phase 5 whitelist.
 * DOCX/PPTX use validated ZIP extraction (fflate); PDF runs the isolated Python
 * helper (`python/pdf_extract.py`); TXT/MD are decoded as UTF-8.
 */
export async function extractStructuredDocument(input: {
  filePath: string;
  fileType: string;
  docId: string;
  options: ExtractOptions;
}): Promise<StructuredDocument> {
  const { filePath, fileType, docId, options } = input;
  if (fileType === 'txt' || fileType === 'md') {
    const text = await readFile(filePath, 'utf-8');
    return buildTextStructuredDocument(docId, text);
  }
  if (fileType === 'docx' || fileType === 'pptx') {
    const buffer = new Uint8Array(await readFile(filePath));
    if (buffer.byteLength > 100 * 1024 * 1024) throw new DocumentParseError('parse_failed', '资料文件超过大小限制。');
    const blocks = fileType === 'docx' ? extractDocxLocatedBlocks(buffer) : extractPptxLocatedBlocks(buffer);
    return buildStructuredDocument(docId, blocks);
  }
  if (fileType === 'pdf') {
    const extracted = await extractPdfStructured(filePath, options);
    const blocks: LocatedTextBlock[] = extracted.blocks.map(block => ({
      text: block.text,
      kind: block.kind,
      locator: block.sourceFragments[0]?.locator || {
        kind: 'pdf', page: block.page, bbox: block.bbox, blockIndex: block.blockIndex,
      },
      sourceFragments: block.sourceFragments,
    }));
    if (blocks.length === 0 && extracted.text) {
      blocks.push({ text: extracted.text, kind: 'paragraph', locator: { kind: 'pdf', page: 1 } });
    }
    return buildStructuredDocument(docId, blocks, { preprocessing: extracted.preprocessing });
  }
  throw new DocumentParseError('unsupported', '当前没有该资料类型的解析器。');
}
