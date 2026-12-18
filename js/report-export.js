/* Reports: an Excel workbook (.xlsx, one sheet per table) and a printable PDF page.
 * xlsx() is pure (tested in Node): a minimal Office Open XML package in an uncompressed zip.
 * pdf() needs a browser: the desktop app saves the PDF straight to Documents\peguses, a browser
 * opens the print dialog (choose "Save as PDF").
 */
(function (root) {
  // ---- zip (stored, no compression)
  const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function zip(files) {                                    // files: [[name, string]]
    const enc = new TextEncoder(), parts = [], central = [];
    let off = 0;
    for (const [name, text] of files) {
      const n = enc.encode(name), d = enc.encode(text), crc = crc32(d);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);   // utf-8 names
      h.setUint32(14, crc, true); h.setUint32(18, d.length, true); h.setUint32(22, d.length, true); h.setUint16(26, n.length, true);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint32(16, crc, true); c.setUint32(20, d.length, true); c.setUint32(24, d.length, true); c.setUint16(28, n.length, true);
      c.setUint32(42, off, true);
      parts.push(new Uint8Array(h.buffer), n, d); central.push(new Uint8Array(c.buffer), n);
      off += 30 + n.length + d.length;
    }
    const size = central.reduce((a, b) => a + b.length, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, size, true); e.setUint32(16, off, true);
    const all = parts.concat(central, [new Uint8Array(e.buffer)]), out = new Uint8Array(off + size + 22);
    let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  }

  // ---- xlsx
  const x = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  const col = i => (i >= 26 ? col(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));
  function sheetXml(rows) {
    const width = Math.max(1, ...rows.map(r => r.length));
    const cols = Array.from({ length: width }, (_, i) => {
      const w = Math.min(60, Math.max(8, ...rows.map(r => (r[i] === undefined || r[i] === null ? 0 : String(r[i]).length + 2))));
      return `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`;
    }).join('');
    const body = rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((v, ci) => {
      if (v === undefined || v === null || v === '') return '';
      const ref = col(ci) + (ri + 1), s = ri === 0 ? ' s="1"' : '';
      return typeof v === 'number' && isFinite(v) ? `<c r="${ref}"${s}><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"${s}><is><t xml:space="preserve">${x(v)}</t></is></c>`;
    }).join('') + '</row>').join('');
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      `<cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
  }
  /** sheets: [{ name, rows: [[header...], [cell...], ...] }]. First row is bold and frozen. Returns bytes. */
  function xlsx(sheets) {
    const used = new Set();
    const names = sheets.map((s, i) => {               // Excel: max 31 chars, no []:*?/\ , unique
      let n = String(s.name || `Sheet${i + 1}`).replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || `Sheet${i + 1}`;
      while (used.has(n.toLowerCase())) n = n.slice(0, 28) + '_' + i;
      used.add(n.toLowerCase()); return n;
    });
    const files = [
      ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>'],
      ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
      ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        names.map((n, i) => `<sheet name="${x(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>'],
      ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
      ['xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'],
      ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s.rows.length ? s.rows : [['(empty)']])]),
    ];
    return zip(files);
  }

  // ---- browser side
  const stamp = () => { const d = new Date(), p = v => String(v).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`; };
  function save(bytes, file, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type })); a.download = file;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
  function excel(base, sheets) {
    const file = `${base}_${stamp()}.xlsx`;
    save(xlsx(sheets), file, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return file;
  }

  /** sections: [{ heading, kv: [[label, value]], table: rows (first = header), image: dataURL, note }] */
  function pageHtml(title, sections) {
    const h = s => x(s === undefined || s === null ? '' : s);
    const body = sections.map(s => `<section><h2>${h(s.heading)}</h2>` +
      (s.kv ? `<dl>${s.kv.map(([k, v]) => `<div><dt>${h(k)}</dt><dd>${h(v)}</dd></div>`).join('')}</dl>` : '') +
      (s.image ? `<img src="${h(s.image)}" alt="">` : '') +
      (s.table && s.table.length > 1 ? `<table><thead><tr>${s.table[0].map(c => `<th>${h(c)}</th>`).join('')}</tr></thead><tbody>` +
        s.table.slice(1).map(r => `<tr>${r.map(c => `<td>${h(c)}</td>`).join('')}</tr>`).join('') + '</tbody></table>'
        : s.table ? '<p class="none">None</p>' : '') +
      (s.note ? `<p class="note">${h(s.note)}</p>` : '') + '</section>').join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${h(title)}</title><style>
      @page { size: A4; margin: 14mm; }
      body { font: 10.5pt/1.4 "Segoe UI", system-ui, sans-serif; color: #111; margin: 0; }
      h1 { font-size: 18pt; margin: 0 0 2mm; } .sub { color: #555; margin: 0 0 6mm; }
      h2 { font-size: 12.5pt; border-bottom: 1.5px solid #111; padding-bottom: 1mm; margin: 6mm 0 3mm; }
      section { break-inside: avoid-page; } dl { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2mm 6mm; margin: 0; }
      dt { color: #555; font-size: 8.5pt; text-transform: uppercase; letter-spacing: .04em; } dd { margin: 0; font-size: 14pt; font-weight: 600; }
      table { width: 100%; border-collapse: collapse; font-size: 9pt; } th, td { text-align: left; padding: 1.2mm 2mm; border-bottom: 1px solid #ddd; }
      th { background: #f1f1f1; } tr { break-inside: avoid; } img { max-width: 100%; max-height: 95mm; display: block; margin: 0 auto 3mm; border: 1px solid #ccc; }
      .note, .none { color: #555; font-size: 9pt; }
    </style></head><body><h1>${h(title)}</h1><p class="sub">peguses · ${h(new Date().toLocaleString())}</p>${body}</body></html>`;
  }
  async function pdf(base, title, sections) {
    const html = pageHtml(title, sections), file = `${base}_${stamp()}.pdf`;
    if (location.protocol === 'app:') {                  // desktop app: main process prints it to Documents\peguses
      const r = await fetch('app://peguses/pdf?name=' + encodeURIComponent(file), { method: 'POST', body: html });
      if (!r.ok) throw new Error(await r.text());
      return (await r.json()).path;
    }
    const f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(f);
    f.contentDocument.open(); f.contentDocument.write(html); f.contentDocument.close();
    await new Promise(res => setTimeout(res, 300));      // let images decode
    f.contentWindow.focus(); f.contentWindow.print();
    setTimeout(() => f.remove(), 60000);
    return null;
  }

  const api = { xlsx, zip, crc32, pageHtml, excel, pdf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PegusesReport = api;
})(typeof window !== 'undefined' ? window : globalThis);
