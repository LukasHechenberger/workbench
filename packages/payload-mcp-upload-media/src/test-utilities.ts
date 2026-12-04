import sharp from 'sharp';

/** A tiny image in the format */
export const image = (format: 'png' | 'jpeg' | 'webp' | 'avif') =>
  sharp({ create: { width: 4, height: 4, channels: 3, background: '#0a84ff' } })
    .toFormat(format)
    .toBuffer();

/** A tiny image in the format, as base64 */
export const base64 = async (format: 'png' | 'jpeg' | 'webp' | 'avif') =>
  (await image(format)).toString('base64');

/** The message of the error a promise rejects with, `undefined` if it resolves */
export const rejectionMessage = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
