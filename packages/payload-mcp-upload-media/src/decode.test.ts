import { describe, expect, mock, test } from 'bun:test';
import { decodeUpload, defaultMaxBytes, UploadMediaError } from './decode';
import { base64, image, mp4, rejectionMessage } from './test-utilities';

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

  test('detects AVIF', async () => {
    const file = await decodeUpload({
      data: await base64('avif'),
      filename: 'photo.avif',
      mimeType: 'image/avif',
    });

    expect(file.mimetype).toBe('image/avif');
  });

  test('takes only the common image formats by default', async () => {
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
    ).toMatch("The file's content isn't image/png: its format wasn't recognized.");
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

/** The arguments of `decodeUpload` for a file */
const upload = (data: Buffer, mimeType: string, filename = 'file') => ({
  data: data.toString('base64'),
  filename,
  mimeType,
});

describe('other formats', () => {
  test('takes patterns such as video/*, and checks the content against the claimed type', async () => {
    const options = { mimeTypes: ['video/*'] };

    expect(await decodeUpload(upload(mp4, 'video/mp4', 'clip.mp4'), options)).toMatchObject({
      mimetype: 'video/mp4',
      name: 'clip.mp4',
    });
    expect(
      await rejectionMessage(decodeUpload(upload(await image('png'), 'video/mp4'), options)),
    ).toMatch('The file is image/png, not video/mp4.');
    expect(await rejectionMessage(decodeUpload(upload(mp4, 'image/png'), options))).toMatch(
      'Unsupported MIME type "image/png". Upload one of: video/*.',
    );
  });

  test('takes other names of a format, e.g. image/jpg, and keeps the standard one', async () => {
    expect(
      await decodeUpload(upload(await image('jpeg'), 'image/jpg'), { mimeTypes: ['image/*'] }),
    ).toMatchObject({ mimetype: 'image/jpeg' });
  });

  test('takes formats that can run scripts only when listed, not through patterns', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    const html = Buffer.from('<html><script>alert(1)</script></html>');

    for (const mimeTypes of [['image/*'], ['*/*']]) {
      expect(
        // oxlint-disable-next-line no-await-in-loop -- two cases, one after the other
        await rejectionMessage(decodeUpload(upload(svg, 'image/svg+xml'), { mimeTypes })),
      ).toMatch('Unsupported MIME type "image/svg+xml"');
    }
    expect(
      await rejectionMessage(decodeUpload(upload(html, 'text/html'), { mimeTypes: ['*/*'] })),
    ).toMatch('Unsupported MIME type "text/html"');
    expect(
      await decodeUpload(upload(svg, 'image/svg+xml'), { mimeTypes: ['image/*', 'image/svg+xml'] }),
    ).toMatchObject({ mimetype: 'image/svg+xml' });
  });

  test('takes formats without a detectable signature only if the bytes are no other format', async () => {
    const options = { mimeTypes: ['text/csv', 'image/svg+xml'] };
    const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>');

    expect(
      await decodeUpload(upload(Buffer.from('a,b\n1,2\n'), 'text/csv'), options),
    ).toBeDefined();
    expect(await decodeUpload(upload(svg, 'image/svg+xml'), options)).toBeDefined();
    expect(
      await rejectionMessage(decodeUpload(upload(await image('png'), 'text/csv'), options)),
    ).toMatch('The file is image/png, not text/csv.');
  });

  test('runs `checkContent` after the built-in check', async () => {
    const checkContent = mock(({ data }: { data: Buffer }) => {
      if (data.byteLength > 100) throw new UploadMediaError('Only short CSV files.');
    });
    const options = { mimeTypes: ['text/csv'], checkContent };

    expect(
      await decodeUpload(upload(Buffer.from('a,b'), 'text/csv', 'x.csv'), options),
    ).toBeDefined();
    expect(checkContent).toHaveBeenCalledWith({
      data: Buffer.from('a,b'),
      filename: 'x.csv',
      mimeType: 'text/csv',
    });
    expect(
      await rejectionMessage(decodeUpload(upload(Buffer.alloc(101, 'a'), 'text/csv'), options)),
    ).toBe('Only short CSV files.');
  });

  test('asks to compress files other than images', async () => {
    expect(
      await rejectionMessage(
        decodeUpload(upload(Buffer.concat([mp4, Buffer.alloc(2048)]), 'video/mp4'), {
          mimeTypes: ['video/mp4'],
          maxBytes: 1024,
        }),
      ),
    ).toMatch('Shrink the file first, e.g. compress it or lower its resolution or bitrate.');
  });
});
