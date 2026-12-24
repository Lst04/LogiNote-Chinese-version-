import path from 'node:path';
import { createHash } from 'node:crypto';
import { sourceFileHash, sourcePath, readSourceText, type SourceTree } from '../source.js';
import { skipRuleFor } from '../safety.js';
import type { ImportReport } from '../report.js';

export interface PlannedPackageFile { sourceLabel: string; kind: string; schemaVersion: number; sha256: string; size: number }
export interface PlannedInterruptedJob { kind: string; sourceLabel: string; payload: unknown }
export interface PlannedArtifactPayload {
  kind: string; schemaVersion: number; sourceLabel: string; payload?: unknown; blob?: { sha256: string; size: number };
  noteId?: string; sourceVersion?: string;
  /** Preassigned id (published textbooks need deterministic ids so the note manifest can reference them). */
  artifactId?: string;
}
export interface PlannedTextbookWriteBack {
  noteId: string; artifactId: string;
  manifest: Record<string, unknown>; bodyText: string;
}
export interface PackagesPlan {
  packages: ImportReport['summary']['packages'];
  files: PlannedPackageFile[];
  interrupted: PlannedInterruptedJob[];
  artifactPayloads: PlannedArtifactPayload[];
  /** Published desktop textbooks that must be referenced from `notes.data.textbook` after artifacts exist. */
  textbookWriteBacks: PlannedTextbookWriteBack[];
  unknownFiles: string[];
}

const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_INLINE_JSON_BYTES = 8 * 1024 * 1024;
/** Textbook stages that hold published/completed content (every other stage is an interrupted draft). */
const TEXTBOOK_COMPLETE_STAGES = new Set(['published']);
/** Progressive generation statuses that mean "finished"; anything else is interrupted. */
const PROGRESSIVE_COMPLETE_STATUSES = new Set(['ready']);

type ArtifactSink = (
  file: { relative: string; absolute: string; size: number }, kind: string, schemaVersion?: number,
  extra?: { noteId?: string; sourceVersion?: string },
) => Promise<void>;

/**
 * Plans textbook/progressive completed content (preserved as versioned artifacts) and marks
 * in-progress jobs as interrupted (never auto-continued, never a model call). Scene/H5P/
 * interactive packages are hash-verified and preserved as content-addressed blobs or inline
 * JSON; their JS is never executed. Completed course bodies are linked to their project note
 * id so the Web progressive reader can serve them.
 */
export async function planPackages(tree: SourceTree, target: { workspaceId: string | null }): Promise<PackagesPlan> {
  const plan: PackagesPlan = {
    packages: { sceneSkills: 0, scenePacks: 0, h5p: 0, interactiveFigures: 0, textbookJobs: 0, progressiveCourses: 0 },
    files: [], interrupted: [], artifactPayloads: [], textbookWriteBacks: [], unknownFiles: [],
  };
  const artifactFor: ArtifactSink = async (file, kind, schemaVersion = 1, extra = {}) => {
    if (file.size > MAX_PACKAGE_BYTES) { plan.unknownFiles.push(`${file.relative} (过大)`); return; }
    // Completed content is usually small JSON: keep the payload inline; archives stay content-addressed blobs.
    if (file.relative.endsWith('.json') && file.size <= MAX_INLINE_JSON_BYTES) {
      try {
        const sha256 = await sourceFileHash(tree, file.relative);
        plan.artifactPayloads.push({
          kind, schemaVersion, sourceLabel: file.relative, payload: JSON.parse(await readSourceText(tree, file.relative)),
          ...extra,
          // The file content hash is part of the source version: a changed file becomes a new
          // version on re-import/replace instead of being silently deduplicated by the old key.
          sourceVersion: extra.sourceVersion ?? `import:${file.relative}:${sha256}`.slice(0, 300),
        });
        return;
      } catch { /* fall through to blob */ }
    }
    const sha256 = await sourceFileHash(tree, file.relative);
    plan.files.push({ sourceLabel: file.relative, kind, schemaVersion, sha256, size: file.size });
    plan.artifactPayloads.push({
      kind, schemaVersion, sourceLabel: file.relative, blob: { sha256, size: file.size },
      ...extra, sourceVersion: extra.sourceVersion ?? `import:${file.relative}:${sha256}`.slice(0, 300),
    });
  };
  for (const file of tree.files) {
    if (skipRuleFor(file.relative)) continue;
    if (file.relative.startsWith('vault/scene-skills/')) {
      plan.packages.sceneSkills += 1;
      await artifactFor(file, 'scene_skill', 2);
      continue;
    }
    if (file.relative.startsWith('scene-interaction-packs/')) {
      plan.packages.scenePacks += 1;
      await artifactFor(file, 'scene_pack', 2);
      continue;
    }
    if (file.relative.startsWith('h5p/') || file.relative.startsWith('user-state/h5p/')) {
      plan.packages.h5p += 1;
      await artifactFor(file, 'h5p_content');
      continue;
    }
    if (file.relative.startsWith('user-state/interactive-figures/') || file.relative.startsWith('interactive-figures/')) {
      plan.packages.interactiveFigures += 1;
      await artifactFor(file, 'interactive_figure');
      continue;
    }
    if (file.relative.startsWith('user-state/textbook-jobs/')) {
      await planTextbookFile(tree, file, plan, artifactFor, target.workspaceId);
      continue;
    }
    if (file.relative.startsWith('user-state/progressive-learning/') || file.relative.startsWith('user-state/progressive-derived/')
      || file.relative.startsWith('user-state/learning-preparation/')) {
      await planProgressiveFile(tree, file, plan, artifactFor, target.workspaceId);
      continue;
    }
  }
  return plan;
}

async function readJson(tree: SourceTree, relative: string): Promise<unknown | undefined> {
  try { return JSON.parse(await readSourceText(tree, relative)); } catch { return undefined; }
}

async function planTextbookFile(
  tree: SourceTree,
  file: { relative: string; absolute: string; size: number },
  plan: PackagesPlan,
  artifactFor: ArtifactSink,
  workspaceId: string | null,
): Promise<void> {
  const rest = file.relative.slice('user-state/textbook-jobs/'.length);
  const direct = !rest.includes('/');
  if (direct && rest.startsWith('project-') && rest.endsWith('.json')) {
    // Per-project index of job ids: small, preserve inline (it is only a desktop lookup aid).
    const payload = await readJson(tree, file.relative);
    if (payload !== undefined) plan.artifactPayloads.push({
      kind: 'textbook_project_index', schemaVersion: 1, sourceLabel: file.relative, payload,
      sourceVersion: `import:${file.relative}:${await sourceFileHash(tree, file.relative)}`.slice(0, 300),
    });
    else plan.unknownFiles.push(file.relative);
    return;
  }
  if (direct && file.relative.endsWith('.json')) {
    plan.packages.textbookJobs += 1;
    const job = await readJson(tree, file.relative);
    if (!job || typeof job !== 'object' || Array.isArray(job)) { plan.unknownFiles.push(file.relative); return; }
    const row = job as Record<string, unknown>;
    const stage = typeof row.stage === 'string' ? row.stage.slice(0, 40) : '';
    const spec = row.spec && typeof row.spec === 'object' && !Array.isArray(row.spec) ? row.spec as Record<string, unknown> : {};
    const noteId = typeof spec.projectNoteId === 'string' && spec.projectNoteId.length <= 300 ? spec.projectNoteId : undefined;
    const jobId = typeof row.id === 'string' ? row.id.slice(0, 120) : rest.replace(/\.json$/, '');
    const completed = TEXTBOOK_COMPLETE_STAGES.has(stage);
    const checkpoint = row.checkpoint && typeof row.checkpoint === 'object' && !Array.isArray(row.checkpoint) ? row.checkpoint as Record<string, unknown> : {};
    const sourceVersion = `textbook:${jobId}:${stage || 'draft'}:${await sourceFileHash(tree, file.relative)}`.slice(0, 300);
    if (completed) {
      // Published desktop job → client-readable `textbook` (+ `textbook_chapter`) artifacts and a desktop
      // `notes.data.textbook` reference, so the Web textbook view/workbench can read the imported book.
      planTextbookArtifacts(tree, file.relative, row, spec, checkpoint, noteId, jobId, sourceVersion, plan, workspaceId);
      return;
    }
    // Interrupted draft stays evidence-only (never resumed, never presented as a finished book).
    await artifactFor(file, 'textbook_imported_job_interrupted', 1, { noteId, sourceVersion });
    plan.interrupted.push({ kind: 'textbook', sourceLabel: file.relative, payload: { stage: stage || 'draft', interrupted: true } });
    return;
  }
  // Web snapshots and other per-job files are preserved as blobs (never executed).
  await artifactFor(file, 'textbook_job_file', 1);
}

async function planProgressiveFile(
  tree: SourceTree,
  file: { relative: string; absolute: string; size: number },
  plan: PackagesPlan,
  artifactFor: ArtifactSink,
  workspaceId: string | null,
): Promise<void> {
  const prefixes = ['user-state/progressive-learning/', 'user-state/progressive-derived/', 'user-state/learning-preparation/'];
  const prefix = prefixes.find(candidate => file.relative.startsWith(candidate))!;
  const rest = file.relative.slice(prefix.length);
  const parts = rest.split('/');
  const isCourseFile = file.relative.endsWith('course.json') && prefix === 'user-state/progressive-learning/';
  const isPreparation = prefix === 'user-state/learning-preparation/' && parts.length === 1 && file.relative.endsWith('.json');
  const isPage = prefix === 'user-state/progressive-learning/' && parts[0]?.startsWith('project-')
    && parts[1] === 'pages' && file.relative.endsWith('.json');
  if (!isCourseFile && !isPreparation && !isPage) {
    // Study/reviews/derived queues are rebuildable; preserve the files as blobs for auditability.
    await artifactFor(file, 'progressive_state_file', 1);
    return;
  }
  const payload = await readJson(tree, file.relative);
  if (payload === undefined) { plan.unknownFiles.push(file.relative); return; }
  const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  let kind = 'learning_preparation';
  let completed = true;
  let status = '';
  if (isCourseFile) {
    plan.packages.progressiveCourses += 1;
    const generation = row.generation && typeof row.generation === 'object' ? row.generation as Record<string, unknown> : {};
    status = typeof generation.status === 'string' ? generation.status : '';
    completed = PROGRESSIVE_COMPLETE_STATUSES.has(status);
    kind = completed ? 'progressive_course' : 'progressive_course_interrupted';
  } else if (isPage) {
    kind = 'progressive_page';
  }
  // Page files do not carry the project note id themselves: read it from the sibling course.json so
  // GET /progressive/courses/:projectNoteId (which filters pages by note_id) can return them.
  const noteId = typeof row.projectNoteId === 'string' && row.projectNoteId.length <= 300
    ? row.projectNoteId
    : isPage ? await courseNoteIdFor(tree, file.relative) : undefined;
  // Stable artifact ids let a completed course reference its pages in payload.pages[].artifactId,
  // exactly the shape GET /progressive/courses/:projectNoteId reads (pageArtifactIds/pageCount).
  const fileHash = await sourceFileHash(tree, file.relative);
  const artifactId = deterministicArtifactId(workspaceId, file.relative, isPage ? `page:${String(row.id ?? '')}` : 'course', fileHash);
  if (isCourseFile && completed) {
    const pageRows = await progressivePagesFor(tree, file.relative);
    const pageEntries = await Promise.all(pageRows.map(async (page, index) => ({
      id: typeof page.id === 'string' && page.id.length <= 300 ? page.id : `${String(row.id ?? 'course')}-p${index + 1}`,
      pageId: typeof page.id === 'string' ? page.id : '',
      kind: page.kind === 'expansion' ? 'expansion' : 'mainline',
      mainlineIndex: typeof page.mainlineIndex === 'number' ? page.mainlineIndex : index,
      ...(typeof page.parentPageId === 'string' ? { parentPageId: page.parentPageId } : {}),
      title: typeof page.title === 'string' ? page.title.slice(0, 500) : `第 ${index + 1} 页`,
      artifactId: deterministicArtifactId(workspaceId, page.sourceRelative, `page:${String(page.id ?? '')}`, await sourceFileHash(tree, page.sourceRelative)),
    })));
    plan.artifactPayloads.push({
      kind, schemaVersion: 1, sourceLabel: file.relative, noteId: noteId!,
      artifactId,
      payload: {
        schemaVersion: 1, projectNoteId: noteId ?? null,
        title: typeof row.title === 'string' ? row.title.slice(0, 500) : (typeof row.projectNoteId === 'string' ? row.projectNoteId : '导入课程'),
        objectives: Array.isArray(row.plan) ? [] : [],
        status: 'published', pages: pageEntries,
        importedFrom: { sourceLabel: file.relative, sourceVersion: String(row.revision ?? '') },
      },
      sourceVersion: `import:${file.relative}:${fileHash}`.slice(0, 300),
    });
    return;
  }
  // Desktop pages carry the lesson body in `body`; the Web reader renders `payload.content`.
  const pagePayload = isPage ? {
    schemaVersion: 1, projectNoteId: noteId ?? null, pageId: typeof row.id === 'string' ? row.id : '',
    title: typeof row.title === 'string' ? row.title.slice(0, 500) : '',
    content: typeof row.body === 'string' ? row.body.slice(0, 12_000) : '',
    kind: row.kind === 'expansion' ? 'expansion' : 'mainline',
    ...(typeof row.mainlineIndex === 'number' ? { mainlineIndex: row.mainlineIndex } : {}),
    ...(typeof row.parentPageId === 'string' ? { parentPageId: row.parentPageId } : {}),
    importedFrom: { sourceLabel: file.relative },
  } : payload;
  plan.artifactPayloads.push({
    kind, schemaVersion: 1, sourceLabel: file.relative, payload: pagePayload,
    ...(noteId ? { noteId } : {}),
    artifactId,
    sourceVersion: `import:${file.relative}:${fileHash}`.slice(0, 300),
  });
  if (!completed) plan.interrupted.push({ kind: 'progressive', sourceLabel: file.relative, payload: { status, interrupted: true } });
}

/** Projects a published desktop textbook job into client-readable artifacts + a desktop-compatible note manifest. */
function planTextbookArtifacts(
  tree: SourceTree,
  relative: string,
  job: Record<string, unknown>,
  spec: Record<string, unknown>,
  checkpoint: Record<string, unknown>,
  noteId: string | undefined,
  jobId: string,
  sourceVersion: string,
  plan: PackagesPlan,
  workspaceId: string | null,
): void {
  const title = typeof checkpoint.blueprint === 'object' && checkpoint.blueprint !== null && typeof ((checkpoint.blueprint as Record<string, unknown>).title) === 'string'
    ? ((checkpoint.blueprint as Record<string, unknown>).title as string).slice(0, 500)
    : (typeof spec.projectTitle === 'string' ? spec.projectTitle.slice(0, 500) : jobId);
  const chapters = Array.isArray(checkpoint.chapters) ? checkpoint.chapters as Array<Record<string, unknown>> : [];
  const blueprint = checkpoint.blueprint && typeof checkpoint.blueprint === 'object' && !Array.isArray(checkpoint.blueprint) ? checkpoint.blueprint as Record<string, unknown> : {};
  const objectives = Array.isArray(blueprint.objectives) ? (blueprint.objectives as Array<Record<string, unknown>>).filter(item => typeof item?.text === 'string') : [];
  const planChapters = Array.isArray(blueprint.chapters) ? (blueprint.chapters as Array<Record<string, unknown>>) : [];
  const chapterEntries: Array<{ id: string; title: string; artifactId: string }> = [];
  chapters.slice(0, 64).forEach((chapter, index) => {
    const id = typeof chapter.id === 'string' && chapter.id.length <= 300 ? chapter.id : `${jobId}-ch${index + 1}`;
    const chapterTitle = typeof chapter.title === 'string' ? chapter.title.slice(0, 500) : `${title} 第 ${index + 1} 章`;
    const sections = chapter.sections && typeof chapter.sections === 'object' && !Array.isArray(chapter.sections) ? chapter.sections as Record<string, unknown> : {};
    const payload = {
      schemaVersion: 1, projectNoteId: noteId ?? null, chapterIndex: index, chapter: { id, title: chapterTitle, sections }, sourceVersion,
    };
    const artifactId = deterministicArtifactId(workspaceId, relative, `chapter:${id}`, sourceVersion);
    plan.artifactPayloads.push({
      kind: 'textbook_chapter', schemaVersion: 1, sourceLabel: relative,
      payload, artifactId: artifactId, noteId,
      sourceVersion: `import:${relative}:chapter:${id}:${sourceVersion}`.slice(0, 300),
    });
    chapterEntries.push({ id, title: chapterTitle, artifactId });
  });
  const bodyText = typeof checkpoint.body === 'string' ? checkpoint.body.trim() : '';
  const textbookId = jobId;
  const manifest = {
    schemaVersion: 1, textbookId, projectNoteId: noteId ?? null, rootProjectId: typeof spec.rootProjectId === 'string' ? spec.rootProjectId : (noteId ?? null),
    revisionId: `${textbookId}-v1`, regionId: `book-${textbookId}`,
    createdAt: typeof job.createdAt === 'string' ? job.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    generationJobId: textbookId,
    chapters: chapterEntries.map(entry => ({ id: entry.id, title: entry.title })),
  };
  const bookId = deterministicArtifactId(workspaceId, relative, 'book', sourceVersion);
  plan.artifactPayloads.push({
    kind: 'textbook', schemaVersion: 1, sourceLabel: relative, noteId,
    payload: {
      schemaVersion: 1, projectNoteId: noteId ?? null, generationJobId: textbookId, title,
      objectives: objectives.map(item => ({ id: typeof item.id === 'string' ? item.id : '', text: (item.text as string).slice(0, 2000) })),
      chapters: chapterEntries.map((entry, index) => ({ id: entry.id, title: entry.title, sourceIds: Array.isArray(planChapters[index]?.sourceIds) ? planChapters[index]!.sourceIds : [], artifactId: entry.artifactId })),
      sources: [], status: 'published', bodyText, textbookManifest: manifest,
      quality: { passed: true, issues: [] }, writeBackPending: false, hasPendingReference: false,
    },
    artifactId: bookId,
    sourceVersion: `import:${relative}:book:${sourceVersion}`.slice(0, 300),
  });
  plan.textbookWriteBacks.push({ noteId: noteId!, artifactId: bookId, manifest, bodyText });
}

/**
 * Stable uuid-shaped artifact id derived from the target workspace + source file + role.
 * `generated_artifacts.id` is a global primary key, so the workspace salt is mandatory: the same
 * desktop copy imported into two users' workspaces must produce distinct rows. Within one
 * workspace the id is reproducible, which lets the note textbook manifest reference chapters.
 */
export function deterministicArtifactId(workspaceId: string | null, relative: string, role: string, revision = ''): string {
  // Revision = the artifact's content hash/source version: a changed desktop file yields a NEW id
  // (a new version), so re-import/replace with changed content never renames onto the previous row.
  const salt = workspaceId ?? 'unassigned-workspace';
  const hex = createHash('sha256').update(`loginote-import:${salt}:${relative}:${role}:${revision}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Project note id from the course.json next to a page file (undefined when unreadable). */
async function courseNoteIdFor(tree: SourceTree, pageRelative: string): Promise<string | undefined> {
  const course = await readJson(tree, path.posix.join(path.posix.dirname(path.posix.dirname(pageRelative)), 'course.json'));
  const noteId = course && typeof course === 'object' && !Array.isArray(course) ? (course as Record<string, unknown>).projectNoteId : undefined;
  return typeof noteId === 'string' && noteId.length > 0 && noteId.length <= 300 ? noteId : undefined;
}

/**
 * All page JSON files under the course's own project directory (sourceRelative included for stable ids).
 * Desktop keeps pages at `<courseDir>/pages/*.json`; deriving the directory from the course file itself
 * (rather than re-hashing the note id) keeps any desktop layout/naming intact.
 */
async function progressivePagesFor(
  tree: SourceTree, courseRelative: string,
): Promise<Array<Record<string, unknown> & { sourceRelative: string }>> {
  const directory = path.posix.dirname(courseRelative);
  const candidates = tree.files.filter(file => file.relative.startsWith(`${directory}/pages/`) && file.relative.endsWith('.json'));
  const pages: Array<Record<string, unknown> & { sourceRelative: string }> = [];
  for (const file of candidates.sort((a, b) => a.relative.localeCompare(b.relative)).slice(0, 64)) {
    const page = await readJson(tree, file.relative);
    if (page && typeof page === 'object' && !Array.isArray(page)) pages.push({ ...(page as Record<string, unknown>), sourceRelative: file.relative });
  }
  return pages;
}

export { sourcePath };
