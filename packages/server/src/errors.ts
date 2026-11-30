export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} introuvable`);
export const conflict = (msg: string) => new HttpError(409, 'conflict', msg);
export const badRequest = (msg: string) => new HttpError(400, 'bad_request', msg);
export const forbidden = (msg = 'Accès refusé') => new HttpError(403, 'forbidden', msg);
export const unauthorized = (msg = 'Authentification requise') => new HttpError(401, 'unauthorized', msg);
