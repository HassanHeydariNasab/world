import type { z } from 'zod';
import type { positionSchema, playerSchema, itemSchema } from './validation.ts';

export type Position = z.infer<typeof positionSchema>;
export type Player = z.infer<ReturnType<typeof playerSchema>>;
export type Item = z.infer<ReturnType<typeof itemSchema>>;
