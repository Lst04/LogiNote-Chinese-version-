#!/usr/bin/env node
/**
 * Local fake LLM upstream for E2E (no external network, no real keys).
 * Serves an OpenAI-compatible SSE endpoint at /openai/chat/completions and
 * responds with a deterministic plan JSON (or a slow stream for cancel tests).
 * Usage: node fake-llm.mjs <port>
 */
import http from 'node:http';

const port = Number(process.argv[2] || 14000);
const PLAN = JSON.stringify({
  isComplete: true,
  rootTitle: '测试学习计划',
  planMeta: { summary: '由本地假模型生成的结构化计划', startDate: '2026-12-16', targetDate: '2026-12-30', dailyStudyMinutes: 60 },
  planTree: [
    { key: 'phase-core', title: '核心20%：Rust 基础能力', startDate: '2026-12-16', dueDate: '2026-12-23', outcome: '完成一个小型 CLI 工具', children: [] },
    { key: 'phase-extension', title: '扩展：异步与测试', startDate: '2026-12-24', dueDate: '2026-12-30', outcome: '为 CLI 增加异步与测试', children: [] },
  ],
});
const TASKS = JSON.stringify({ tasks: ['阅读 [[Rust 所有权]] 资料', '完成 [[模式匹配]] 练习'] });

function writeSse(res, data) { res.write(`data: ${data}\n\n`); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') { res.end('ok'); return; }
  if (!url.pathname.startsWith('/openai/chat/completions')) { res.statusCode = 404; res.end('not found'); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
  const text = JSON.stringify(body.messages ?? '');
  const isTextbookPrompt = text.includes('教学设计师') || text.includes('教学教材作者') || text.includes('只读质量复核员');
  const isQuickGenerate = text.includes('知识点定向简测出题 Agent');
  const isQuickEvaluate = text.includes('逐题简测协议');
  const isReviewTutor = text.includes('苏格拉底式复习导师');
  const isReviewScoring = text.includes('复习证据评估器');
  // Textbook slow mode: only textbook workflow calls for a slow project drip the stream (plan-generation keeps its own slow path).
  const isSlowPlan = text.includes('慢速测试') || text.includes('慢速');
  const isTextbook = isTextbookPrompt;
  const isProgressivePlan = text.includes('渐进课程规划') || text.includes('确定渐进课程的完整主线');
  const isChapterCall = text.includes('当前章节') || text.includes('当前页') || text.includes('编写指定的一页');
  const slowTextbook = isTextbook && text.includes('慢速教材');
  // Slow textbook: the 2nd chapter/page streams slowly (so a stop can land mid-generation after chapter 1 is checkpointed).
  // The whole messages array is JSON-encoded, so inner quotes arrive as \" in `text`.
  const isSlowChapter = slowTextbook && isChapterCall && (text.includes('当前章节：{\\"id\\":\\"C2\\"') || text.includes('当前页：{\\"id\\":\\"C2\\"'));
  // First textbook chapter embeds a Mermaid diagram and an invalid diagram to exercise web fallback + fallback source.
  const chapterBody = slowTextbook
    ? (isSlowChapter
      ? JSON.stringify({ sections: { explanation: '慢速章节讲解：导数描述瞬时变化率。'.repeat(24), summary: '慢速章节小结。' } })
      : JSON.stringify({ sections: { explanation: '慢速章节一讲解：导数描述瞬时变化率。', summary: '慢速章节一小结。' } }))
    : JSON.stringify({ sections: {
      explanation: '导数描述瞬时变化率。\n\n```mermaid\nflowchart TD\nA[导数] --> B[变化率]\n```\n\n图示说明：导数与变化率的关系。\n\n```mermaid\nnot a valid mermaid diagram\n```',
      boundaries: '只讨论基础范围。', workedExample: '示例：一个简单应用。', practice: '练习：复述概念。', answer: '参考答案。', selfCheck: '用自己的话复述。', summary: '核心概念与示例。',
    } });
  let learningContent;
  if (isQuickGenerate) {
    // Reference IDs must come from this request's sources (the Web UI sends note-<noteId> ids).
    let sourceId = 'doc-1';
    try {
      const userText = String(body.messages?.find(message => message.role === 'user')?.content ?? '');
      const start = userText.indexOf('{');
      if (start !== -1) {
        const payload = JSON.parse(userText.slice(start));
        if (typeof payload?.sources?.[0]?.sourceId === 'string') sourceId = payload.sources[0].sourceId;
      }
    } catch { /* keep default */ }
    const card = { protocol: 'quick-check-card-v2', questions: [
      { id: 'Q1', type: 'application', prompt: '请用自己的话解释导数的含义。', design: { operation: '解释', scenario: '函数图像', focus: '瞬时变化率', requiredDetail: '说明变化率含义' }, criterionIds: ['concept'], referenceIds: [sourceId], privateAnswer: { explanation: '导数描述瞬时变化率。', referenceQuotes: [{ referenceId: sourceId, quote: '导数描述瞬时变化率。' }] } },
      { id: 'Q2', type: 'choice', prompt: '导数在几何上表示什么？', design: { operation: '辨别', scenario: '切线', focus: '切线斜率', requiredDetail: '选择正确描述' }, criterionIds: ['concept'], referenceIds: [sourceId], options: [{ id: 'A', text: '切线斜率' }, { id: 'B', text: '曲线面积' }], privateAnswer: { optionId: 'A', explanation: '导数是切线斜率。', referenceQuotes: [{ referenceId: sourceId, quote: '导数描述瞬时变化率。' }] } },
      { id: 'Q3', type: 'true_false', prompt: '导数为零的点一定是极值点。', design: { operation: '判断', scenario: '极值', focus: '必要条件', requiredDetail: '判断命题真假' }, criterionIds: ['concept'], referenceIds: [sourceId], options: [{ id: 'A', text: '成立' }, { id: 'B', text: '不成立' }], privateAnswer: { optionId: 'B', explanation: '导数为零只是必要条件。', referenceQuotes: [{ referenceId: sourceId, quote: '导数描述瞬时变化率。' }] } },
    ] };
    learningContent = JSON.stringify(card);
  } else if (isQuickEvaluate) {
    let evalSourceId = 'doc-1';
    try {
      const userText = String(body.messages?.find(message => message.role === 'user')?.content ?? '');
      const start = userText.indexOf('{');
      if (start !== -1) { const payload = JSON.parse(userText.slice(start)); if (typeof payload?.sources?.[0]?.sourceId === 'string') evalSourceId = payload.sources[0].sourceId; }
    } catch { /* keep default */ }
    learningContent = JSON.stringify({ protocol: 'quick-check-evaluation-v3', sessionId: 'quick-check:e2e', questionEvaluations: [
      { questionId: 'Q1', criteria: [{ id: 'concept', state: 'partial', evidenceQuotes: ['变化率'], baseline: { scope: '导数含义', applicability: 'applicable', coverage: 'insufficient', rule: '导数描述瞬时变化率', referenceQuotes: [{ referenceId: evalSourceId, quote: '导数描述瞬时变化率。' }] }, reason: '提到变化率但未说明瞬时' }] },
      { questionId: 'Q2', criteria: [{ id: 'concept', state: 'pass', evidenceQuotes: [], baseline: { scope: '切线斜率', applicability: 'applicable', coverage: 'covered', rule: '导数表示切线斜率', referenceQuotes: [{ referenceId: evalSourceId, quote: '导数描述瞬时变化率。' }] }, reason: '选择正确' }], answerKey: { optionId: 'A', explanation: '切线斜率', referenceQuotes: [{ referenceId: evalSourceId, quote: '导数描述瞬时变化率。' }] } },
      { questionId: 'Q3', criteria: [{ id: 'concept', state: 'pass', evidenceQuotes: [], baseline: { scope: '极值必要条件', applicability: 'applicable', coverage: 'covered', rule: '导数为零不一定是极值', referenceQuotes: [{ referenceId: evalSourceId, quote: '导数描述瞬时变化率。' }] }, reason: '选择正确' }], answerKey: { optionId: 'B', explanation: '必要条件', referenceQuotes: [{ referenceId: evalSourceId, quote: '导数描述瞬时变化率。' }] } },
    ] });
  } else if (isReviewTutor) {
    learningContent = '你提到导数是变化率，这抓住了核心。能否具体说说“瞬时”意味着什么？\n[意图:导数]\n[检验:无]';
  } else if (isReviewScoring) {
    learningContent = JSON.stringify({ accuracyScore: 78, completenessScore: 70, logicScore: 74, relevanceScore: 66, overallRating: 'good', feedback: '你正确说明了导数是变化率，还可补充瞬时性与切线斜率的联系。', suggestion: '用自己的话再解释一次导数与切线斜率的关系。' });
  }
  const content = learningContent
    ?? (isTextbook
    ? (text.includes('只读质量复核员')
      ? '{"passed":true,"issues":[]}'
      : isProgressivePlan
        ? JSON.stringify({ title: '渐进课程示例', objectives: [{ text: '理解核心概念' }], chapters: [{ title: '第一页：基础', sourceIds: [] }, { title: '第二页：应用', sourceIds: [] }] })
        : isChapterCall
          ? chapterBody
          : JSON.stringify({ title: '导数教材示例', objectives: [{ text: '理解导数与变化率' }], chapters: [{ title: '导数定义', sourceIds: [] }, { title: '瞬时变化率', sourceIds: [] }] }))
    : text.includes('学习任务设计专家') ? TASKS : PLAN);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  let aborted = false;
  req.on('aborted', () => { aborted = true; });
  res.on('close', () => { if (!res.writableEnded) aborted = true; });
  if (isSlowPlan && !isTextbook) {
    // Plan-generation slow stream that never completes on its own: cancel/disconnect closes it.
    for (let i = 0; i < 40; i += 1) {
      if (aborted) return;
      await new Promise(resolve => setTimeout(resolve, 250));
      if (aborted) return;
      writeSse(res, JSON.stringify({ choices: [{ index: 0, delta: { content: i === 0 ? '慢速生成中' : '' } }] }));
    }
    if (!aborted) { writeSse(res, JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 30 } })); writeSse(res, '[DONE]'); }
    res.end();
    return;
  }
  if (isSlowChapter) {
    // Slow chapter: drip the complete JSON response so the job stays running long enough to stop mid-chapter.
    const pieces = content.match(/[\s\S]{1,24}/g) ?? [content];
    for (const piece of pieces) {
      if (aborted) return;
      await new Promise(resolve => setTimeout(resolve, 600));
      if (aborted) return;
      writeSse(res, JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] }));
    }
    if (aborted) return;
    writeSse(res, JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 128, completion_tokens: 256 } }));
    writeSse(res, '[DONE]');
    res.end();
    return;
  }
  const pieces = content.match(/[\s\S]{1,60}/g) ?? [content];
  for (const piece of pieces) {
    if (aborted) return;
    writeSse(res, JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] }));
  }
  writeSse(res, JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 128, completion_tokens: 256 } }));
  writeSse(res, '[DONE]');
  res.end();
});
server.listen(port, process.env.FAKE_LLM_HOST || '127.0.0.1', () => { console.log(`fake LLM listening on ${port}`); });
