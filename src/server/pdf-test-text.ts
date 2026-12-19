/**
 * For tests: the bytes of a PDF Freshbos wrote, as a "latin1" string with each text-showing operator's
 * glyph ids (`<0012001f…> Tj`) replaced by the text they stand for, through the font's ToUnicode map,
 * as a PDF string literal (`(Invoice \(EUR\)) Tj`). Tests can then look for document text with
 * `toContain`, as they could when the PDF used the standard fonts' WinAnsi strings.
 */
export function readablePdf(bytes: Uint8Array): string {
  const pdf = Buffer.from(bytes).toString("latin1");
  const objects = new Map<number, string>();
  for (const m of pdf.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    objects.set(Number(m[1]), m[2]);
  }
  // Font resource name → CID → text. Every page shares the same /F1 and /F2.
  const fonts = new Map<string, Map<number, string>>();
  const page = [...objects.values()].find((o) => o.includes("/Type /Page "));
  for (const m of page?.matchAll(/\/(F\d) (\d+) 0 R/g) ?? []) {
    const font = objects.get(Number(m[2])) ?? "";
    const cmapRef = /\/ToUnicode (\d+) 0 R/.exec(font);
    const cmap = cmapRef ? (objects.get(Number(cmapRef[1])) ?? "") : "";
    const map = new Map<number, string>();
    for (const c of cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/g)) {
      const units = c[2].match(/.{4}/g)!.map((h) => Number.parseInt(h, 16));
      map.set(Number.parseInt(c[1], 16), String.fromCharCode(...units));
    }
    fonts.set(m[1], map);
  }
  let font = new Map<number, string>();
  return pdf.replaceAll(/\/(F\d) ([\d.]+) Tf|<([0-9a-fA-F]*)> Tj/g, (match, name, _size, hex) => {
    if (name) {
      font = fonts.get(name) ?? new Map();
      return match;
    }
    let text = "";
    for (const h of (hex as string).match(/.{4}/g) ?? []) {
      text += font.get(Number.parseInt(h, 16)) ?? "\uFFFD";
    }
    return `(${text.replaceAll(/[\\()]/g, (c) => `\\${c}`)}) Tj`;
  });
}
