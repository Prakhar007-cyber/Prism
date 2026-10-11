/**
 * http.ts - shared HTTP plumbing: one error class, one error shape, Zod request parsing.
 *
 * Every error leaves the API as:  { "error": { "code": "...", "message": "...", "details"?: ... } }
 * so clients (SDK, CLI) only need one way to read failures.
 */
import type { NextFunction, Request, Response } from 'express';
import { ZodError, type ZodType, type ZodTypeDef } from 'zod';
import { log } from './config';

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);

/** Validates input with a Zod schema; invalid input becomes a 400 with the Zod issues as details. */
export function parse<T>(schema: ZodType<T, ZodTypeDef, unknown>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new HttpError(400, 'validation_error', 'request failed validation', r.error.issues);
  }
  return r.data;
}

// Express needs the 4-argument signature to recognise an error handler.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    if (err.headers) for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: { code: 'validation_error', message: 'invalid data', details: err.issues } });
    return;
  }
  const e = err as { type?: string; status?: number; message?: string };
  if (e.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'payload_too_large', message: 'request body too large' } });
    return;
  }
  if (e.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'invalid_json', message: 'body is not valid JSON' } });
    return;
  }
  log('unhandled error', err);
  res.status(500).json({ error: { code: 'internal', message: 'internal server error' } });
}

/** A route parameter as a string (Express 5 types params as string | string[]). */
export function param(req: Request, name: string): string {
  return String(req.params[name]);
}
