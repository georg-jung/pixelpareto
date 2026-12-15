import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The Lightroom Classic export preset is a Lua table (`.lrtemplate`). We
 * cannot run Lightroom in CI, so this pins its shape and the values the
 * export guide recommends; key names and values follow presets written by
 * Lightroom Classic itself.
 */
const path = fileURLToPath(new URL('../../public/pixelpareto-tiff.lrtemplate', import.meta.url));
const text = readFileSync(path, 'utf8');

function values(src: string): Map<string, string> {
  const block = /\bvalue = \{\n([\s\S]*?)\n\t\},\n/.exec(src);
  if (!block?.[1]) throw new Error('no value block');
  const out = new Map<string, string>();
  for (const line of block[1].split('\n')) {
    const m = /^\t\t([A-Za-z0-9_]+) = (.+),$/.exec(line);
    if (!m?.[1] || !m[2]) throw new Error(`unexpected line: ${line}`);
    out.set(m[1], m[2]);
  }
  return out;
}

describe('Lightroom export preset', () => {
  it('has the envelope Lightroom writes for export presets', () => {
    expect(text.startsWith('s = {\n')).toBe(true);
    expect(text.trimEnd().endsWith('version = 0,\n}')).toBe(true);
    expect(text).toMatch(/^\tid = "[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}",$/m);
    expect(text).toMatch(/^\ttype = "Export",$/m);
    expect(text).toMatch(/^\ttitle = "PixelPareto 16-bit TIFF",$/m);
  });

  it('exports what the guide recommends', () => {
    const v = values(text);
    expect(v.get('exportServiceProvider')).toBe('"com.adobe.ag.export.file"');
    expect(v.get('format')).toBe('"TIFF"');
    expect(v.get('export_bitDepth')).toBe('16');
    expect(v.get('export_colorSpace')).toBe('"sRGB"');
    expect(v.get('tiff_compressionMethod')).toBe('"compressionMethod_None"');
    expect(v.get('size_doConstrain')).toBe('false');
    expect(v.get('outputSharpeningOn')).toBe('false');
    expect(v.get('useWatermark')).toBe('false');
    expect(v.get('embeddedMetadataOption')).toBe('"all"');
    // PixelPareto decides about GPS; the TIFF keeps it so the switch works.
    expect(v.get('removeLocationMetadata')).toBe('false');
    expect(v.get('export_destinationType')).toBe('"chooseLater"');
    expect(v.get('includeVideoFiles')).toBe('false');
  });

  it('contains no machine-specific paths', () => {
    expect(text).not.toMatch(/export_destinationPathPrefix|\/Users\/|\/home\/|[A-Za-z]:\\\\/);
  });
});
