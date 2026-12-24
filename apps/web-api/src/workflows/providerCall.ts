import { LlmUpstreamError, streamProvider } from '../llm/providers/stream.js';
import { reserveUsage, settleUsage } from '../ai/usage.js';
import type { WorkflowContext, WorkflowExecutionHooks, WorkflowUsageSummary } from './executor.js';
import { estimateTokens } from '../llm/providers/stream.js';

export interface ProviderCallOutcome { content: string; finishReason?: string; usage: WorkflowUsageSummary; empty: boolean }

/**
 * Shared single provider call for Phase 8 learning workflows: uses the same usage
 * reservation/settlement, abort handling, quota capping and SSE content events as
 * the Phase 4 gateway. Cancellation surfaces as the gateway's CancelledError-compatible
 * abort (the route maps aborted signals to the `cancelled` payload).
 */
export async function callWorkflowProvider(ctx: WorkflowContext, request: { systemPrompt: string; userInput: string; temperature: number; maxTokens: number }, hooks: WorkflowExecutionHooks): Promise<ProviderCallOutcome> {
  const reservation = await reserveUsage(ctx.db, {
    userId: ctx.userId, workspaceId: ctx.workspaceId, workflowId: ctx.workflowId, providerId: ctx.provider.id,
    model: ctx.model, requestId: ctx.requestId, callIndex: ctx.nextCallIndex ? ctx.nextCallIndex() : 0, idempotencyKey: ctx.idempotencyKey,
  });
  const started = Date.now();
  let content = '';
  let charged: { input: number; output: number; capped: boolean } = { input: 0, output: 0, capped: false };
  const charge = (inputTokens: number, outputTokens: number) => {
    if (ctx.quotaChargeRemaining === undefined) return { input: inputTokens, output: outputTokens, capped: false };
    const allowed = Math.max(0, Math.floor(ctx.quotaChargeRemaining));
    const input = Math.min(inputTokens, allowed);
    const output = Math.min(outputTokens, allowed - input);
    ctx.quotaChargeRemaining = allowed - input - output;
    return { input, output, capped: input < inputTokens || output < outputTokens };
  };
  try {
    const result = await streamProvider(ctx.provider, {
      systemPrompt: request.systemPrompt, userInput: request.userInput, temperature: request.temperature,
      maxTokens: request.maxTokens, model: ctx.model,
    }, ctx.signal, text => { content += text; hooks.onChunk({ type: 'content', text }); }, ctx.llm.timeouts);
    charged = charge(result.usage.inputTokens, result.usage.outputTokens);
    await settleUsage(ctx.db, reservation.id, {
      status: 'succeeded', inputTokens: charged.input, outputTokens: charged.output,
      latencyMs: Date.now() - started, estimated: result.usage.estimated || charged.capped,
    });
    const final = result.content || content;
    return {
      content: final, finishReason: result.finishReason,
      empty: final.trim().length === 0 && estimateTokens(final) === 0,
      usage: { inputTokens: charged.input, outputTokens: charged.output, estimated: result.usage.estimated || charged.capped, calls: 1 },
    };
  } catch (error) {
    const cancelled = ctx.signal.aborted;
    await settleUsage(ctx.db, reservation.id, {
      status: cancelled ? 'cancelled' : 'failed', inputTokens: 0, outputTokens: 0, latencyMs: Date.now() - started,
      errorCode: cancelled ? 'cancelled' : (error instanceof LlmUpstreamError ? error.reason : 'unknown'), estimated: cancelled,
    }).catch(() => undefined);
    throw error;
  }
}
