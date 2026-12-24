import { useEffect, useId, useMemo, useState } from 'react';
import { validateMermaid } from '../../services/textbook/contentSchema';
import {
  alignMermaidMindmapLabels, boundedMermaidReadingWidth, normalizeMermaidLineBreaks,
  sanitizeMermaidSvg, textbookMermaidTheme,
} from '../../services/ui/mermaidPresentation';
import { withMermaidMeasurementHost } from '../../services/ui/mermaidMeasureHost';

const RENDER_TIMEOUT_MS = 15_000;

/** All Mermaid renders share one global config, so renders are serialized through a chain. */
let renderQueue: Promise<unknown> = Promise.resolve();
let renderSequence = 0;

type MermaidModule = typeof import('mermaid');
let mermaidPromise: Promise<MermaidModule> | null = null;
function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').catch((error: unknown) => { mermaidPromise = null; throw error; });
  }
  return mermaidPromise;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

async function renderMermaidSvg(id: string, code: string, dark: boolean): Promise<{ svg: string; readingWidth: number }> {
  const { default: mermaid } = await loadMermaid();
  mermaid.initialize({ ...textbookMermaidTheme(dark), securityLevel: 'strict', startOnLoad: false, suppressErrorRendering: true });
  return withMermaidMeasurementHost(async host => {
    const rendered = await mermaid.render(id, code, host);
    host.innerHTML = sanitizeMermaidSvg(rendered.svg);
    alignMermaidMindmapLabels(host);
    const element = host.querySelector('svg');
    if (!element) throw new Error('图示渲染结果无效');
    const svg = sanitizeMermaidSvg(new XMLSerializer().serializeToString(element));
    return { svg, readingWidth: boundedMermaidReadingWidth(element.getAttribute('viewBox')) };
  });
}

type RenderState =
  | { status: 'loading' }
  | { status: 'ready'; svg: string; readingWidth: number }
  | { status: 'error'; error: string };

/**
 * Web-only Mermaid diagram: renders a validated fenced block to sanitized inline SVG
 * in the browser (no Electron IPC, no iframe, no desktop renderer entry). Any validation,
 * load, timeout or render failure falls back to showing the source text only.
 */
export function WebMermaidDiagram({ code }: { code: string }) {
  const reactId = useId();
  const baseId = useMemo(() => `web-mermaid-${reactId.replace(/[^\w-]/gu, '') || 'diagram'}`, [reactId]);
  const prepared = useMemo(() => {
    try { return { safe: normalizeMermaidLineBreaks(validateMermaid(code)), error: '' }; }
    catch (error) { return { safe: '', error: error instanceof Error ? error.message : '图示格式无效' }; }
  }, [code]);
  const [state, setState] = useState<RenderState>(() => prepared.safe ? { status: 'loading' } : { status: 'error', error: prepared.error });

  useEffect(() => {
    if (!prepared.safe) { setState({ status: 'error', error: prepared.error }); return undefined; }
    let cancelled = false;
    setState({ status: 'loading' });
    const dark = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const renderId = `${baseId}-${++renderSequence}`;
    // Queue the real render so a timed-out card never overlaps another Mermaid initialization.
    const work = renderQueue.then(() => renderMermaidSvg(renderId, prepared.safe, dark));
    renderQueue = work.catch(() => undefined);
    void withTimeout(work, RENDER_TIMEOUT_MS, '图示渲染超时，已保留源码。').then(
      result => { if (!cancelled) setState({ status: 'ready', ...result }); },
      error => { if (!cancelled) setState({ status: 'error', error: (error instanceof Error ? error.message : '图示渲染失败').slice(0, 300) }); },
    );
    return () => { cancelled = true; };
  }, [prepared, baseId]);

  if (state.status === 'ready') {
    return (
      <figure className="web-mermaid" data-testid="web-mermaid-diagram" data-status="ready" role="img" aria-label="教学图示">
        <div className="web-mermaid__svg" dangerouslySetInnerHTML={{ __html: state.svg }} />
        <details><summary>查看图示源码</summary><pre><code>{code}</code></pre></details>
      </figure>
    );
  }
  if (state.status === 'loading') {
    return (
      <figure className="web-mermaid" data-testid="web-mermaid-diagram" data-status="loading" role="status" aria-label="教学图示">
        <p className="web-doc-meta">正在加载图示…</p>
        <pre><code>{code}</code></pre>
      </figure>
    );
  }
  return (
    <div className="web-mermaid-fallback" data-testid="web-mermaid-fallback" role="status">
      <p className="web-doc-meta">图示无法渲染：{state.error}（已保留源码）</p>
      <pre><code>{code}</code></pre>
    </div>
  );
}

export default WebMermaidDiagram;
