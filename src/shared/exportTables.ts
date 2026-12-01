/**
 * Tables for the Excel export: the same content as the CSV files, but with real numbers (points,
 * grades, averages, shares) so Excel can calculate and sort with them. Pure data; the .xlsx file
 * itself is written in the main process (src/main/export/xlsx.ts).
 */
import { buildExamModel, hasErrorGrading, isMovedRow, statusText, type ExamModel } from './examModel';
import { VERBAL } from './grading/lin6';
import { buildOverview, formatWeight } from './overview';
import { examTitle } from './labels';
import { formatDateDe } from './parse/number';
import type { ExamData, OverviewData } from './types';

/** Number formats of numeric cells: general, whole, one or two decimals, percent with one decimal. */
export type NumFmt = 'general' | 'int' | 'dec1' | 'dec2' | 'pct1';

export type XCell = { t: 's'; v: string; bold?: boolean } | { t: 'n'; v: number; fmt: NumFmt } | null;

export interface XSheet {
  /** Sheet name (≤ 31 characters, no []:*?/\). */
  name: string;
  rows: XCell[][];
  /** Rows at the top that are headings (bold, frozen). */
  headerRows: number;
  /** Column widths in characters. */
  widths: number[];
}

const s = (v: string, bold = false): XCell => (v === '' ? null : bold ? { t: 's', v, bold } : { t: 's', v });
const n = (v: number | null | undefined, fmt: NumFmt): XCell => (v === null || v === undefined ? null : { t: 'n', v, fmt });
/** Quarter points → points. */
const pts = (qp: number | null | undefined): XCell => n(qp === null || qp === undefined ? null : qp / 4, 'general');

/** Excel sheet name: forbidden characters removed, at most 31 characters, unique within the workbook. */
export function sheetName(raw: string, taken: Set<string>): string {
  const base = raw.replace(/[[\]:*?/\\]/g, '').trim().slice(0, 31) || 'Tabelle';
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
  taken.add(name.toLowerCase());
  return name;
}

/** The grade of a row as a number cell: NP whole, grade 1–6 with one decimal. */
function gradeCell(model: ExamModel, row: number): XCell {
  const r = model.stats.rows[row];
  if (!r || !r.participant || isMovedRow(model, row)) return null;
  return model.data.exam.scheme === 'NP15' ? n(r.np, 'int') : n((r.grade10 as number) / 10, 'dec1');
}

/** Results sheet of one exam (main exam or resit), columns as in the CSV file. */
function resultsSheet(model: ExamModel, name: string): Omit<XSheet, 'name'> & { title: string } {
  const data = model.data;
  const title = examTitle(data.exam);
  if (data.exam.entryMode === 'grade') {
    return {
      title,
      headerRows: 1,
      widths: [5, 22, 16, 8, 18],
      rows: [
        ['Nr', 'Name', 'Vorname', 'Note', 'Status'].map((h) => s(h, true)),
        ...data.students.map((st, i) => [n(st.nr, 'int'), s(st.lastName), s(st.firstName), gradeCell(model, i), s(statusText(model, i))]),
      ],
    };
  }
  const errors = hasErrorGrading(data);
  const tasks = data.exam.perTask ? data.tasks : [];
  const header = ['Nr', 'Name', 'Vorname', ...tasks.map((t) => t.label), 'Summe', ...(errors ? ['Note Punkte', 'Fehler', 'Note Fehler'] : []), 'Note', 'Status'];
  const g10 = (v: number | null | undefined): XCell => n(v === null || v === undefined ? null : v / 10, 'dec1');
  const rows: XCell[][] = data.students.map((st, i) => {
    const r = model.stats.rows[i];
    // Moved and absent students have no values (as "–" / empty in the CSV).
    const none = isMovedRow(model, i) || r?.status !== 'present';
    const he = model.errors[i] ?? null;
    return [
      n(st.nr, 'int'),
      s(st.lastName),
      s(st.firstName),
      ...(model.values[i] as (number | null)[]).slice(0, tasks.length).map((v) => (none || model.totals[i] !== null ? null : pts(v))),
      none ? null : pts(r?.sumQp),
      ...(errors ? [none ? null : g10(r?.pointsGrade10), none || he === null ? null : n(he / 2, 'general'), none ? null : g10(r?.errorsGrade10)] : []),
      gradeCell(model, i),
      s(statusText(model, i)),
    ];
  });
  // Second heading row: the maximum points of each task and of the sum.
  const maxRow: XCell[] = [null, s('Höchstpunktzahl'), null, ...tasks.map((t) => pts(t.maxQp)), pts(model.stats.maxQp), ...(errors ? [null, null, null] : []), null, null];
  return {
    title: name,
    headerRows: 2,
    widths: [5, 22, 16, ...tasks.map(() => 7), 8, ...(errors ? [11, 8, 11] : []), 8, 16],
    rows: [header.map((h) => s(h, true)), maxRow, ...rows],
  };
}

/** Key figures of an exam (with its resits) for the "Auswertung" sheet. */
function summarySheet(model: ExamModel, className: string): XCell[][] {
  const d = model.data;
  const st = model.combined;
  const np = d.exam.scheme === 'NP15';
  const rows: XCell[][] = [
    [s('Klasse', true), s(className)],
    [s('Fach', true), s(d.exam.subject)],
    [s('Prüfung', true), s(examTitle(d.exam))],
    [s('Datum', true), s(formatDateDe(d.exam.examDate))],
    [s('Lehrkraft', true), s(d.exam.teacher)],
  ];
  for (const r of model.resits) rows.push([s('Nachschreibtermin', true), s(`${formatDateDe(r.data.exam.examDate)}${r.data.exam.teacher ? ` · ${r.data.exam.teacher}` : ''} · ${r.data.students.length} Schüler/innen`)]);
  rows.push(
    [],
    [s(model.resits.length ? 'Gesamt (mit Nachschreibtermin)' : 'Gesamt', true)],
    [s('Mitgeschrieben'), n(st.participants, 'int')],
    [s('Gelistet'), n(st.listed, 'int')],
    [s('Fehlt'), n(st.absent, 'int')],
    [s(np ? 'Ø Notenpunkte' : 'Ø Note'), n(st.gradeAvgHundredths === null ? null : st.gradeAvgHundredths / 100, 'dec2')],
    [s('Anteil Note 5 und 6'), n(st.lowPctTenths === null ? null : st.lowPctTenths / 1000, 'pct1')],
  );
  if (d.exam.entryMode === 'points') rows.push([s('Ø Punkte (ohne Nachschreibtermin)'), n(model.stats.sumAvgTenths === null ? null : model.stats.sumAvgTenths / 10, 'dec1')]);
  rows.push([], [s(np ? 'Notenpunkte' : 'Note', true), s('Anzahl', true), s('Anteil', true)]);
  if (np) {
    for (let g = 15; g >= 0; g--) rows.push([n(g, 'int'), n(st.counts[g] ?? 0, 'int'), null]);
    rows.push([], [s('Note', true), s('Anzahl', true), s('Anteil', true)]);
  }
  for (let g = 1; g <= 6; g++) {
    rows.push([s(`${g} (${VERBAL[g - 1] as string})`), n(st.groupCounts[g - 1] ?? 0, 'int'), n(st.groupPctTenths[g - 1] === null ? null : (st.groupPctTenths[g - 1] as number) / 1000, 'pct1')]);
  }
  return rows;
}

/** Workbook of an exam: results (and one sheet per resit) plus "Auswertung". */
export function examWorkbook(data: ExamData): XSheet[] {
  const model = buildExamModel(data);
  const taken = new Set<string>();
  const main = resultsSheet(model, 'Ergebnisse');
  const sheets: XSheet[] = [{ name: sheetName(data.exam.parentExamId === null ? 'Ergebnisse' : 'Nachschreibtermin', taken), rows: main.rows, headerRows: main.headerRows, widths: main.widths }];
  for (const r of model.resits) {
    const t = resultsSheet(r, '');
    sheets.push({ name: sheetName(`Nachschreibtermin ${formatDateDe(r.data.exam.examDate)}`, taken), rows: t.rows, headerRows: t.headerRows, widths: t.widths });
  }
  // A resit on its own has no evaluation: its grades are part of its exam's.
  if (data.exam.parentExamId === null) sheets.push({ name: sheetName('Auswertung', taken), rows: summarySheet(model, data.schoolClass.name), headerRows: 0, widths: [34, 30, 10] });
  return sheets;
}

/** Workbook of a course's grade overview (same columns as the overview CSV). */
export function overviewWorkbook(d: OverviewData): XSheet[] {
  const o = buildOverview(d);
  const np = o.system === 'NP15';
  const header = [
    'Nr',
    'Name',
    'Vorname',
    ...o.columns.map((c) => `${c.category ? `${c.category.name}: ` : ''}${c.title}${c.included ? '' : ' (nicht gewertet)'}`),
    ...o.categories.map((c) => `Ø ${c.name} (×${formatWeight(c.weightC)})`),
    'Ø gesamt',
    ...(o.showFinal ? ['Endnote'] : []),
  ];
  const cell = (v: number | null, scheme: 'NP15' | 'LIN6'): XCell => (v === null ? null : scheme === 'NP15' ? n(v, 'int') : n(v / 10, 'dec1'));
  const finalFmt: NumFmt = np || d.course.finalDigits === 0 ? 'int' : 'dec1';
  const rows: XCell[][] = o.rows.map((r) => [
    n(r.nr, 'int'),
    s(r.student.lastName),
    s(r.student.firstName),
    ...r.cells.map((c, i) => (c.absent ? s('fehlt') : cell(c.value, (o.columns[i] as (typeof o.columns)[number]).exam.scheme))),
    ...o.categories.map((c) => {
      const h = r.avg.perCategory.get(c.id)?.avgHundredths;
      return n(h === undefined ? null : h / 100, 'dec2');
    }),
    n(r.avg.overallHundredths === null ? null : r.avg.overallHundredths / 100, 'dec2'),
    ...(o.showFinal ? [r.final === null ? null : n(np ? r.final : r.final / 10, finalFmt)] : []),
  ]);
  const avgRow: XCell[] = [null, s('Ø Klasse', true), null, ...o.columns.map((c) => n(c.avgHundredths === null ? null : c.avgHundredths / 100, 'dec2')), ...o.categories.map(() => null), null, ...(o.showFinal ? [null] : [])];
  return [
    {
      name: sheetName('Notenübersicht', new Set()),
      headerRows: 1,
      widths: [5, 22, 16, ...o.columns.map(() => 14), ...o.categories.map(() => 14), 10, ...(o.showFinal ? [9] : [])],
      rows: [header.map((h) => s(h, true)), ...rows, avgRow],
    },
  ];
}
