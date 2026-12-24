/** Shared structured-document types mirrored from the desktop contract (src/types.ts) for server-side parsing. */
export type SourceBlockKind = 'heading' | 'paragraph' | 'list' | 'table' | 'code' | 'caption' | 'notes';

export type SourceLocator =
  | { kind: 'text'; charStart: number; charEnd: number }
  | { kind: 'pdf'; page: number; bbox?: [number, number, number, number]; blockIndex?: number; tableIndex?: number }
  | { kind: 'docx'; paragraphIndex: number; runStart?: number; runEnd?: number }
  | { kind: 'pptx'; slideIndex: number; shapeIndex?: number; notes?: boolean };

export interface FormulaEvidence {
  origin: 'native_latex' | 'pdf_layout';
  status: 'structured_unverified' | 'needs_visual_check';
  reasons: string[];
  region?: [number, number, number, number];
}

export interface SourceBlockFragment {
  locator: SourceLocator;
  rawText: string;
  formulaEvidence?: FormulaEvidence;
  layoutRole?: 'print_furniture' | 'chapter_label' | 'credit' | 'contents' | 'drop_cap';
}

export interface DocumentPreprocessingIssue {
  code: 'suspicious_character' | 'table_interruption' | 'table_extraction_unavailable'
    | 'anchor_normalized' | 'visual_line_merge' | 'column_reading_order' | 'drop_cap_join' | 'layout_auxiliary';
  severity: 'info' | 'warning';
  blockIds: string[];
  message: string;
}

export interface DocumentPreprocessingMetadata {
  version: 1;
  engine: string;
  rawBlockCount: number;
  projectedBlockCount: number;
  sourceCoverage: number;
  issues: DocumentPreprocessingIssue[];
}

export interface SentenceSpan {
  id: string;
  textStart: number;
  textEnd: number;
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

export interface StructuredDocument {
  schemaVersion: 1;
  docId: string;
  normalizedText: string;
  blocks: SourceBlock[];
  preprocessing?: DocumentPreprocessingMetadata;
  sourceHash?: string;
  materialParserVersion?: number;
}
