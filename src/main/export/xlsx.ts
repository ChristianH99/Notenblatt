/**
 * Writes an Office Open XML workbook (.xlsx) from the sheets built in @shared/exportTables:
 * shared strings, numbers with formats, bold and frozen heading rows, column widths, A4 landscape.
 * No formulas are ever written (cell text is always a string cell). No author or other personal
 * metadata is stored in the file.
 */
import type { NumFmt, XCell, XSheet } from '@shared/exportTables';
import { zip } from './zip';

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Text safe for XML 1.0: escaped, without characters XML does not allow. */
export function xmlText(s: string): string {
  // XML 1.0 allows TAB, LF, CR and everything from U+0020 except U+FFFE/U+FFFF and lone surrogates.
  const allowed = [...s].filter((ch) => {
    const c = ch.codePointAt(0) as number;
    if (c < 0x20) return c === 0x09 || c === 0x0a || c === 0x0d;
    if (c >= 0xd800 && c <= 0xdfff) return false;
    return c !== 0xfffe && c !== 0xffff;
  });
  return allowed
    .join('')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Column letters: 0 → A, 25 → Z, 26 → AA. */
export function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** cellXfs index per number format (see STYLES). */
const NUM_STYLE: Record<NumFmt, number> = { general: 0, int: 3, dec1: 4, dec2: 5, pct1: 6 };
const STYLE_BOLD = 1;
const STYLE_HEADER = 2;

const STYLES = `${XML}<styleSheet xmlns="${NS}">
<numFmts count="2"><numFmt numFmtId="164" formatCode="0.0"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF4"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FF7F8FA0"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="7">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Standard" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function sheetXml(sheet: XSheet, first: boolean, strings: Map<string, number>): string {
  const sIndex = (v: string): number => {
    let i = strings.get(v);
    if (i === undefined) {
      i = strings.size;
      strings.set(v, i);
    }
    return i;
  };
  const cell = (c: XCell, ref: string, header: boolean): string => {
    if (c === null) return '';
    if (c.t === 's') return `<c r="${ref}" t="s"${header ? ` s="${STYLE_HEADER}"` : c.bold ? ` s="${STYLE_BOLD}"` : ''}><v>${sIndex(c.v)}</v></c>`;
    if (!Number.isFinite(c.v)) return '';
    const st = NUM_STYLE[c.fmt];
    return `<c r="${ref}"${st ? ` s="${st}"` : ''}><v>${c.v}</v></c>`;
  };
  const rows = sheet.rows
    .map((row, ri) => {
      const cells = row.map((c, ci) => cell(c, `${colName(ci)}${ri + 1}`, ri < sheet.headerRows && ri === 0)).join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join('');
  const pane =
    sheet.headerRows > 0
      ? `<pane xSplit="0" ySplit="${sheet.headerRows}" topLeftCell="A${sheet.headerRows + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${sheet.headerRows + 1}" sqref="A${sheet.headerRows + 1}"/>`
      : '';
  const cols = sheet.widths.length
    ? `<cols>${sheet.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  return (
    `${XML}<worksheet xmlns="${NS}" xmlns:r="${NS_R}">` +
    `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
    `<sheetViews><sheetView workbookViewId="0"${first ? ' tabSelected="1"' : ''}>${pane}</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rows}</sheetData>` +
    `<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>` +
    `<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>` +
    `</worksheet>`
  );
}

/** The .xlsx file (a ZIP package) for the given sheets. */
export function writeXlsx(sheets: XSheet[], now = new Date()): Buffer {
  if (sheets.length === 0) throw new Error('XLSX_NO_SHEETS');
  const strings = new Map<string, number>();
  const sheetFiles = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(s, i === 0, strings), 'utf8') }));
  const sst = `${XML}<sst xmlns="${NS}" count="${strings.size}" uniqueCount="${strings.size}">${[...strings.keys()]
    .map((v) => `<si><t xml:space="preserve">${xmlText(v)}</t></si>`)
    .join('')}</sst>`;
  const n = sheets.length;
  const contentTypes =
    `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>` +
    `</Types>`;
  const rootRels =
    `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="xl/workbook.xml"/>` +
    `<Relationship Id="rId2" Type="${NS_R}/extended-properties" Target="docProps/app.xml"/>` +
    `</Relationships>`;
  const app = `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Notenblatt</Application></Properties>`;
  const workbook =
    `${XML}<workbook xmlns="${NS}" xmlns:r="${NS_R}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>` +
    sheets.map((s, i) => `<sheet name="${xmlText(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    `</sheets></workbook>`;
  const wbRels =
    `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${n + 1}" Type="${NS_R}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${n + 2}" Type="${NS_R}/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;
  const b = (s: string): Buffer => Buffer.from(s, 'utf8');
  return zip(
    [
      { name: '[Content_Types].xml', data: b(contentTypes) },
      { name: '_rels/.rels', data: b(rootRels) },
      { name: 'docProps/app.xml', data: b(app) },
      { name: 'xl/workbook.xml', data: b(workbook) },
      { name: 'xl/_rels/workbook.xml.rels', data: b(wbRels) },
      { name: 'xl/styles.xml', data: b(STYLES) },
      { name: 'xl/sharedStrings.xml', data: b(sst) },
      ...sheetFiles,
    ],
    now,
  );
}
