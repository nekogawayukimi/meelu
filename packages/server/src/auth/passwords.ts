import { hash, verify, Algorithm } from '@node-rs/argon2';

/**
 * Argon2id with OWASP 2024 baseline parameters (m=19 MiB, t=2, p=1).
 * The PHC string is understood by Dovecot's {ARGON2ID} scheme, so mailbox
 * hashes can be used for IMAP/SMTP authentication as-is.
 */
const OPTS = { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => hash(password, OPTS);

export async function verifyPassword(phc: string, password: string): Promise<boolean> {
  try {
    return await verify(phc, password);
  } catch {
    return false;
  }
}

/** A hash of a random value, used to keep timing constant when the user does not exist. */
let dummy: Promise<string> | undefined;
export const dummyHash = (): Promise<string> => (dummy ??= hashPassword('meelu-dummy-password-for-timing'));
