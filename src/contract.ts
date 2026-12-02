import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const entrySchema = z.object({
  id: z.string(), category: z.string(), title: z.string(),
  characters: z.number().nonnegative(), tokens: z.number().nonnegative(),
  preview: z.string(),
  loadedSkill: z.object({ name: z.string(), filePath: z.string() }).optional(),
});
export const localTokenSummarySchema = z.object({
  algorithm: z.literal('o200k_base'), tokens: z.number().nonnegative(),
  characters: z.number().nonnegative(), entries: z.number().nonnegative(),
  categories: z.array(z.object({
    category: z.string(), tokens: z.number().nonnegative(),
    characters: z.number().nonnegative(), entries: z.number().nonnegative(),
  })),
});
const tokenCount = z.number().int().nonnegative();
const usageTargetSchema = z.object({
  totalTokens: tokenCount, modelContextWindow: tokenCount.positive(),
  inputTokens: tokenCount.optional(), outputTokens: tokenCount.optional(),
  cumulativeTokens: tokenCount.optional(), turnId: z.string().optional(),
});
export type UsageTarget = z.infer<typeof usageTargetSchema>;
const callSnapshotSchema = z.object({
  usage: z.object({
    inputTokens: tokenCount, outputTokens: tokenCount, totalTokens: tokenCount,
    modelContextWindow: tokenCount.positive(), cachedInputTokens: tokenCount.optional(),
    reasoningOutputTokens: tokenCount.optional(), timestamp: z.string().optional(),
  }),
  categories: z.array(z.object({ category: z.string(), tokens: tokenCount })).optional(),
});
export type CallSnapshot = z.infer<typeof callSnapshotSchema>;
export const breakdownSchema = z.object({
  entries: z.array(entrySchema), notices: z.array(z.string()),
  localTokens: localTokenSummarySchema,
  source: z.string().nullable(), compacted: z.boolean(),
  callSnapshot: callSnapshotSchema.optional(),
});
const windowUsageSchema = z.object({
  usedTokens: z.number(),
  modelContextWindow: z.number(),
  estimated: z.boolean(),
});
export const hostBreakdownSchema = breakdownSchema.extend({ localTokens: localTokenSummarySchema.optional() });
export type Entry = z.infer<typeof entrySchema>;
export type Breakdown = z.infer<typeof breakdownSchema>;
export type HostBreakdown = z.infer<typeof hostBreakdownSchema>;
export const hostContract = defineRpcContract({
  inspect: {
    input: z.object({ sessionId: z.string().uuid(), codexHome: z.string().max(4096), target: usageTargetSchema.optional() }),
    output: hostBreakdownSchema,
  },
});
export const rpcContract = defineRpcContract({
  inspect: {
    input: z.object({ threadId: z.string().regex(/^thr_[a-zA-Z0-9]+$/), source: z.enum(['window', 'shared', 'codex']).default('shared') }),
    output: breakdownSchema.extend({
      provider: z.string(), updatedAt: z.number(),
      usage: windowUsageSchema.nullable(),
      skills: z.array(z.object({ id: z.string(), name: z.string(), description: z.string().nullable(), filePath: z.string(), scope: z.string(), pluginId: z.string().nullable() })),
    }),
  },
});
