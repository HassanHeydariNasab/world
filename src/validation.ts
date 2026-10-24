import { z } from 'zod';

export const integerSchema = z.int();
export const nonnegativeIntegerSchema = integerSchema.min(0);
export const textSchema = z
  .string()
  .refine((value) => !value.includes('\0') && value.isWellFormed());
export const documentContentSchema = textSchema.refine(
  (value) => Buffer.byteLength(value, 'utf8') <= 4 * 1024 * 1024,
);
// JSON can encode each content byte as six ASCII bytes, plus command metadata.
export const documentRequestLimit = 6 * 4 * 1024 * 1024 + 1024;
export const uuidSchema = z.guid().toLowerCase();
export const positionSchema = z.strictObject({ x: integerSchema, y: integerSchema });
export const emptyInputSchema = z.strictObject({});
export const viewRadiusSchema = nonnegativeIntegerSchema.max(16);
export const bearerTokenSchema = z
  .string()
  .regex(/^Bearer [0-9a-f]{64}$/)
  .transform((value) => value.slice(7));

export function playerSchema(capacity: number) {
  return z.strictObject({
    id: uuidSchema,
    name: textSchema,
    position: positionSchema,
    health: integerSchema.min(0).max(100),
    token: textSchema,
    food: nonnegativeIntegerSchema.max(capacity),
  });
}
export function itemSchema(groundCapacity: number) {
  return z.union([
    z.strictObject({
      food: integerSchema.min(1).max(groundCapacity),
      content: z.null(),
      playerId: z.null(),
      position: positionSchema,
    }),
    z.strictObject({
      food: z.literal(0),
      content: documentContentSchema,
      playerId: z.null(),
      position: positionSchema,
    }),
    z.strictObject({
      food: z.literal(0),
      content: documentContentSchema,
      playerId: uuidSchema,
      position: z.null(),
    }),
  ]);
}

export const moveInputSchema = z
  .strictObject({
    from: positionSchema,
    dx: integerSchema.min(-1).max(1),
    dy: integerSchema.min(-1).max(1),
  })
  .refine(({ dx, dy }) => Math.abs(dx) + Math.abs(dy) === 1);
export const foodInputSchema = z.strictObject({ amount: integerSchema.min(1) });
export const attackInputSchema = z.strictObject({ targetId: uuidSchema });
export const renameInputSchema = z.strictObject({ name: textSchema });
export const tileColorSchema = z
  .string()
  .length(7)
  .regex(/^#[0-9a-fA-F]{6}$/)
  .toLowerCase();
export const tileColorInputSchema = z.strictObject({
  from: positionSchema,
  color: tileColorSchema,
});
export const createDocumentInputSchema = z.strictObject({ content: documentContentSchema });
export const documentInputSchema = z.strictObject({ id: uuidSchema });
export const editDocumentInputSchema = documentInputSchema.extend({
  content: documentContentSchema,
});

// bcrypt accepts only the first 72 bytes; reject longer inputs instead of truncating them.
export const bcryptInputSchema = textSchema.refine((value) => Buffer.byteLength(value) <= 72);
export const passwordSchema = bcryptInputSchema.min(1);
const emailSchema = z.email();
export const loginInputSchema = z.strictObject({ email: emailSchema, password: passwordSchema });
export const signupInputSchema = loginInputSchema.extend({
  name: textSchema.nullish().transform((value) => value ?? ''),
});
