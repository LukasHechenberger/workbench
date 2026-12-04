import { describe, expect, test } from 'bun:test';
import { decodeUpload, defaultMaxBytes, UploadMediaError } from './decode';
import { base64, image, rejectionMessage } from './test-utilities';

/** Base64 of a (non-image) file of `bytes` bytes */
const base64OfSize = (bytes: number) => 'A'.repeat(Math.ceil(bytes / 3) * 4);

describe('decodeUpload', () => {
  test('decodes an image whose content matches its MIME type', async () => {
    const png = await image('png');

    expect(
      await decodeUpload({
        data: png.toString('base64'),
        filename: 'shot.png',
        mimeType: 'image/png',
      }),
    ).toStrictEqual({ data: png, mimetype: 'image/png', name: 'shot.png', size: png.byteLength });
  });

  test('takes a data URL and keeps only the base name of `filename`', async () => {
    const file = await decodeUpload({
      data: `data:image/webp;base64,${await base64('webp')}`,
      filename: '../../etc/cloud.webp',
      mimeType: 'image/webp',
    });

    expect(file.name).toBe('cloud.webp');
    expect(file.mimetype).toBe('image/webp');
  });

  test('detects AVIF, which libvips reads as HEIF', async () => {
    const file = await decodeUpload({
      data: await base64('avif'),
      filename: 'photo.avif',
      mimeType: 'image/avif',
    });

    expect(file.mimetype).toBe('image/avif');
  });

  test('refuses MIME types other than the supported image formats', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');

    expect(
      await rejectionMessage(
        decodeUpload({ data: svg, filename: 'logo.svg', mimeType: 'image/svg+xml' }),
      ),
    ).toMatch(/Unsupported MIME type "image\/svg\+xml"/);
  });

  test('refuses content that is not the image it claims to be', async () => {
    const html = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');

    expect(
      await rejectionMessage(
        decodeUpload({ data: html, filename: 'x.png', mimeType: 'image/png' }),
      ),
    ).toMatch(/isn't a readable image/);
    expect(
      await rejectionMessage(
        decodeUpload({ data: await base64('png'), filename: 'x.jpg', mimeType: 'image/jpeg' }),
      ),
    ).toMatch('The file is image/png, not image/jpeg');
  });

  test('refuses data that is not base64, and empty data', async () => {
    expect(
      await rejectionMessage(
        decodeUpload({ data: 'not base64!', filename: 'x.png', mimeType: 'image/png' }),
      ),
    ).toMatch('`data` must be the file encoded as base64.');
    expect(
      await rejectionMessage(
        decodeUpload({ data: 'data:image/png;base64,', filename: 'x.png', mimeType: 'image/png' }),
      ),
    ).toMatch('`data` is empty.');
  });

  test('refuses a file name without a name', async () => {
    expect(
      await rejectionMessage(
        decodeUpload({ data: await base64('png'), filename: '../', mimeType: 'image/png' }),
      ),
    ).toMatch('`filename` must be a file name');
  });

  test('refuses files over 3 MB, asking to shrink them', async () => {
    const upload = decodeUpload({
      data: base64OfSize(defaultMaxBytes + 3),
      filename: 'big.png',
      mimeType: 'image/png',
    });

    expect(await upload.catch((error: unknown) => error)).toBeInstanceOf(UploadMediaError);
    expect(await rejectionMessage(upload)).toMatch(/at most 3\.0 MB fit into a request\. Shrink/);
  });

  test('takes other limits: MIME types and size', async () => {
    const options = { mimeTypes: ['image/webp'] as const, maxBytes: 1024 * 1024 };

    expect(
      await rejectionMessage(
        decodeUpload(
          { data: await base64('png'), filename: 'x.png', mimeType: 'image/png' },
          options,
        ),
      ),
    ).toMatch('Unsupported MIME type "image/png". Upload one of: image/webp.');
    expect(
      await rejectionMessage(
        decodeUpload(
          { data: base64OfSize(1024 * 1024 + 3), filename: 'x.webp', mimeType: 'image/webp' },
          options,
        ),
      ),
    ).toMatch(/at most 1\.0 MB/);
    expect(
      await decodeUpload(
        { data: await base64('webp'), filename: 'x.webp', mimeType: 'image/webp' },
        options,
      ),
    ).toMatchObject({ mimetype: 'image/webp' });
  });
});
