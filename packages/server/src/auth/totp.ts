import { authenticator } from 'otplib';

authenticator.options = { window: 1, step: 30, digits: 6 };

export const newTotpSecret = (): string => authenticator.generateSecret(20);

export const totpUri = (secret: string, account: string, issuer: string): string =>
  authenticator.keyuri(account, issuer, secret);

export function checkTotp(secret: string, code: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  try {
    return authenticator.check(code, secret);
  } catch {
    return false;
  }
}

export const currentTotp = (secret: string): string => authenticator.generate(secret);
