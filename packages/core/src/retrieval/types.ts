/** Structured-document contract used by retrieval chunking (mirrors desktop src/types.ts). */
export type SourceBlockKind = 'heading' | 'paragraph' | 'list' | 'table' | 'code' | 'caption' | 'notes';

export type SourceLocator =
  | { kind: 'text'; charStart: number; charEnd: number }
  | { kind: 'pdf'; page: number; bbox?: [number, number, number, number]; blockIndex?: number; tableIndex?: number }
  | { kind: 'docx'; paragraphIndex: number; runStart?: number; runEnd?: number }
  | { kind: 'pptx'; slideIndex: number; shapeIndex?: number; notes?: boolean };

export interface SourceBlockFragment {
  locator: SourceLocator;
  rawText: string;
  layoutRole?: 'print_furniture' | 'chapter_label' | 'credit' | 'contents' | 'drop_cap';
}

export interface SourceBlock {
  id: string;
  textStart: number;
  textEnd: number;
  kind: SourceBlockKind;
  sectionPath: string;
  locator: SourceLocator;
  sourceFragments?: SourceBlockFragment[];
}

export interface DocumentPreprocessingMetadata {
  version: 1;
  engine: string;
  rawBlockCount: number;
  projectedBlockCount: number;
  sourceCoverage: number;
  issues: unknown[];
}

export interface StructuredDocument {
  schemaVersion: 1;
  docId: string;
  normalizedText: string;
  blocks: SourceBlock[];
  preprocessing?: DocumentPreprocessingMetadata;
  sourceHash?: string;
}
