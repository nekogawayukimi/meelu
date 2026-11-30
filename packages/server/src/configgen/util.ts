export const HEADER = '# Généré par Meelu. Toute modification manuelle sera écrasée.\n';

/** Rejects values that could break out of a config line. */
export function safe(v: string, what: string): string {
  if (!/^[A-Za-z0-9._:\-\[\]\/@]+$/.test(v)) throw new Error(`Valeur non autorisée pour ${what} : ${v}`);
  return v;
}
