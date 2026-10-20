import bcrypt from 'bcrypt';
import { z } from 'zod';
import { bcryptInputSchema } from './validation.ts';

export const dummyHash = '$2b$12$C6UzMDM.H6dfI/f/IKcEe.5OmFw6C1uLn.ZKn.FF7bLb46wJ0R8Py';

export function hashPassword(password: string) {
  return bcrypt.hash(bcryptInputSchema.parse(password), 12);
}
const hashSchema = z.string().regex(/^\$2[ab]\$12\$[./A-Za-z0-9]{53}$/);

export async function verifyPassword(password: string, encoded: string) {
  if (!bcryptInputSchema.safeParse(password).success || !hashSchema.safeParse(encoded).success)
    return false;
  return bcrypt.compare(password, encoded);
}
