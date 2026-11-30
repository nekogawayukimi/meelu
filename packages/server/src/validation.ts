import { z } from 'zod';

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

export const DomainName = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine((d) => {
    const labels = d.split('.');
    return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && !/^\d+$/.test(labels.at(-1)!);
  }, 'Nom de domaine invalide');

/** Conservative local part: letters, digits and . _ + - ; no leading/trailing/double dot. */
export const LocalPart = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*$/, 'Partie locale invalide');

export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .refine((s) => {
    const at = s.lastIndexOf('@');
    if (at < 1) return false;
    return LocalPart.safeParse(s.slice(0, at)).success && DomainName.safeParse(s.slice(at + 1)).success;
  }, 'Adresse e-mail invalide');

export const Password = z.string().min(12, 'Au moins 12 caractères').max(256);

export function splitAddress(address: string): { local: string; domain: string } {
  const at = address.lastIndexOf('@');
  return { local: address.slice(0, at), domain: address.slice(at + 1) };
}
