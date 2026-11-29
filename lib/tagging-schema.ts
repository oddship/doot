import { z } from "zod";
export const taggingOptionsSchema = z
  .object({
    batchSize: z.number().int().min(1).max(32).default(8),
    concurrency: z.number().int().min(1).max(4).default(2),
    bodyChars: z.number().int().min(500).max(16000).default(4000),
    maxQuestions: z.number().int().min(1).max(512).default(192),
    inputChars: z.number().int().min(8000).max(192000).default(96000),
    costBudget: z.number().min(0.01).max(10).default(1),
  })
  .strict();
export const taggingRunSchema = z
  .object({
    commandId: z.string().min(1).max(128),
    account: z.string().min(1).max(200).default("all"),
    folder: z.string().min(1).max(500).default("INBOX"),
    definitionId: z.string().min(1).max(100).default("general"),
    readBodies: z.boolean().default(false),
    options: taggingOptionsSchema.default(() => taggingOptionsSchema.parse({})),
  })
  .strict();
