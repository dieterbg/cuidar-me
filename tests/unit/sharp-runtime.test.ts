// @vitest-environment node
import { expect, it } from 'vitest';
import sharp from 'sharp';

it('renders a benign SVG with the upgraded native image runtime', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>';
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    const metadata = await sharp(png).metadata();
    expect(metadata).toMatchObject({ format: 'png', width: 8, height: 8 });
});
