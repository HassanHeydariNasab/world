import { Account } from './database.ts';
import { ApiError } from './errors.ts';
import { dummyHash, hashPassword, verifyPassword } from './passwords.ts';
import { loginInputSchema, signupInputSchema } from './validation.ts';
import { createSession } from './world.ts';
import type { Stores } from './stores.ts';

let active = 0;
export async function signup(stores: Stores, value: unknown) {
  const { email, password, name } = signupInputSchema.parse(value);
  if (active >= 2) throw new ApiError(503, 'auth_busy');
  active++;
  try {
    const password_hash = await hashPassword(password);
    let account;
    try {
      account = await stores.sql.getRepository(Account).save({ email, password_hash });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new ApiError(409, 'email_in_use');
      throw error;
    }
    // Login recovers this same account if spawning fails after the SQL commit.
    return await createSession(stores, account.id, name);
  } finally {
    active--;
  }
}
export async function login(stores: Stores, value: unknown) {
  const { email, password } = loginInputSchema.parse(value);
  if (active >= 2) throw new ApiError(503, 'auth_busy');
  active++;
  try {
    const account = await stores.sql.getRepository(Account).findOneBy({ email });
    const valid = await verifyPassword(password, account?.password_hash ?? dummyHash);
    if (!valid || !account) throw new ApiError(401, 'invalid_credentials');
    return await createSession(stores, account.id);
  } finally {
    active--;
  }
}
