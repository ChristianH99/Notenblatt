/**
 * Resits (Nachschreibtermine), the recycle bin, Excel and password-protected exports, rounding
 * per exam, and an existing database from the previous program version.
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, type Page } from '@playwright/test';
import { createLegacyDb } from '../fixtures/legacyDb';
import { cell, expectFlash, invoke, launch, mockSaveDialog, navClick, netLog, ROOT, SCREENSHOTS, tempDir, type App } from './helpers';

const EXPORTS = path.join(ROOT, 'test-results', 'export');

interface Seed {
  classId: number;
  courseId: number;
  examId: number;
  students: number[];
}

/** Class 10b with 6 students, subject Physik (grades 1–6), one total-only exam (20 points), via the bridge. */
async function seed(page: Page): Promise<Seed> {
  await invoke(page, 'settings.set', { key: 'teacher', value: 'Frau Kurz' });
  const classId = await invoke<number>(page, 'classes.create', { name: '10b', schoolYear: '2025/26' });
  const students = await invoke<number[]>(page, 'students.add', {
    classId,
    names: ['Adler', 'Berg', 'Cramer', 'Dietz', 'Engel', 'Fuchs'].map((n, i) => ({ lastName: n, firstName: ['Ada', 'Bo', 'Cem', 'Dana', 'Emil', 'Fe'][i] as string })),
  });
  const courseId = await invoke<number>(page, 'courses.create', { classId, subject: 'Physik' });
  const examId = await invoke<number>(page, 'exams.create', {
    courseId, kind: 'Schulaufgabe', number: '1', examDate: '2026-03-10', teacher: 'Frau Kurz', stepQp: 2, taskCount: 0,
    copyFromExamId: null, categoryId: null, entryMode: 'points', errorGrading: false, perTask: false, totalMaxQp: 80,
  });
  return { classId, courseId, examId, students };
}

/** Points (in quarter points) of the single task of a total-only exam. */
async function setPoints(page: Page, examId: number, entries: [number, number][]): Promise<void> {
  const d = await invoke<{ tasks: { id: number }[] }>(page, 'exams.get', { id: examId });
  const taskId = (d.tasks[0] as { id: number }).id;
  await invoke(page, 'scores.set', { examId, changes: entries.map(([studentId, qp]) => ({ taskId, studentId, qp })) });
}

async function relaunch(a: App): Promise<App> {
  await a.app.close();
  return launch(a.dataDir, { width: 1440, height: 900 });
}

test('resit: created from the exam, students moved in and out, results count for the exam', async () => {
  let a = await launch(tempDir(), { width: 1440, height: 900 });
  const s = await seed(a.page);
  // Dietz is absent; the others except Fuchs have written the exam.
  await invoke(a.page, 'participation.set', { examId: s.examId, studentId: s.students[3], status: 'absent' });
  await invoke(a.page, 'exams.get', { id: s.examId });
  a = await relaunch(a);
  const { page } = a;
  await navClick(page, /^Schulaufgabe 1 · /);
  // Points of Adler, Berg, Cramer by keyboard: 20 → 1,0 · 10 → 3,5 · 15 → 2,2
  await cell(page, 0, 0).click();
  for (const v of ['20', '10', '15']) {
    await page.keyboard.type(v);
    await page.keyboard.press('Enter');
  }
  await expect(page.locator('#res-2')).toHaveText('2,2');
  const panel = page.getByTestId('panel');
  await expect(panel.getByTestId('fig-avg')).toHaveText('2,23');

  // Create the resit from the exam's menu: the absent student is preselected.
  await page.getByRole('button', { name: 'Weitere Aktionen', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Nachschreibtermin anlegen…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Nachschreibtermin anlegen' });
  await expect(dlg.getByLabel('Dietz, Dana (fehlt)')).toBeChecked();
  await expect(dlg.getByLabel('Engel, Emil')).not.toBeChecked();
  // Students with results cannot be moved and are not offered.
  await expect(dlg.getByLabel('Adler, Ada')).toHaveCount(0);
  await dlg.getByLabel('Engel, Emil').check();
  await dlg.locator('#nt-date').fill('24.03.2026');
  await dlg.locator('#nt-teacher').fill('Herr Lang');
  // The exam is total-only, so is the resit: only its maximum is asked (the exam's by default); no
  // error grading or rounding of its own.
  await expect(dlg.locator('#nt-max')).toHaveValue('20');
  await expect(dlg.getByRole('checkbox', { name: /Fehlerbewertung/ })).toHaveCount(0);
  await expect(dlg.locator('#nt-rounding')).toHaveCount(0);
  await dlg.getByRole('button', { name: 'Anlegen' }).click();
  await expect(dlg).toBeHidden();

  const section = page.locator('[data-testid^="resit-"]');
  await expect(section).toHaveCount(1);
  const resitId = Number((await section.getAttribute('data-testid'))?.slice('resit-'.length));
  await expect(section.getByRole('heading', { name: /^Nachschreibtermin am/ })).toContainText('Nachschreibtermin am 24.03.2026');
  await expect(section.locator(`#nt${resitId}-cell--1-0`)).toHaveText('20');
  // The resit's info bar: date, teacher and point step only
  await expect(section.getByRole('group', { name: 'Angaben zum Nachschreibtermin' }).locator('input, select')).toHaveCount(3);
  await expect(page.locator(`#nt${resitId}-meta-step`)).toHaveValue('2');
  // No statistics of its own: no panel and no average rows in its grid
  await expect(section.getByRole('complementary')).toHaveCount(0);
  await expect(section.getByRole('grid').locator('tfoot')).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Weitere Aktionen Nachschreibtermin' })).toBeVisible();
  // In the exam the moved students are greyed and locked.
  await expect(page.locator('#res-3')).toHaveText('→ NT');
  await expect(page.locator('#res-4')).toHaveText('→ NT');
  await cell(page, 4, 0).click();
  await page.keyboard.type('5');
  await page.keyboard.press('Enter');
  await expectFlash(page, 'Engel, Emil schreibt den Nachschreibtermin – Ergebnisse dort eintragen.');

  // Points in the resit: Dietz 18 → 1,5 · Engel 4 → 5,0
  const rc = (r: number): ReturnType<Page['locator']> => page.locator(`#nt${resitId}-cell-${r}-0`);
  await rc(0).click();
  await page.keyboard.type('18');
  await page.keyboard.press('Enter');
  await page.keyboard.type('4');
  await page.keyboard.press('Enter');
  await expect(page.locator(`#nt${resitId}-res-1`)).toHaveText('5,0');
  // Undo/redo act on the resit (the grid that has the focus)
  await page.keyboard.press('Control+z');
  await expect(rc(1)).toHaveText('');
  await page.keyboard.press('Control+y');
  await expect(rc(1)).toHaveText('4');
  // The exam's figures include the resit: (10 + 35 + 22 + 15 + 50) / 5 = 26,4 → 2,64
  await expect(panel.getByTestId('fig-avg')).toHaveText('2,64');
  await expect(panel.getByTestId('fig-written')).toHaveText('5 / 6');
  await expect(panel.getByTestId('panel-with-resits')).toContainText('2 Schüler/innen');
  // … as do the average in the exam's grid and its key table
  await expect(page.locator('#avg-grade')).toHaveText('2,64');
  await expect(panel.getByTestId('count-band-2')).toHaveText('2'); // Cramer 2,2 and Dietz 1,5 (resit)
  // The resit's menu has no Notenspiegel
  await section.getByRole('button', { name: 'Weitere Aktionen Nachschreibtermin' }).click();
  await expect(page.getByRole('menuitem', { name: /Notenspiegel/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Move Fuchs (no results) via the menu of a right click on the student, and back again
  await page.locator('tr[data-student]').filter({ hasText: 'Fuchs' }).first().getByText('Fuchs').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Fehlt' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Zum Nachschreibtermin am 24.03.2026' }).click();
  await expect(page.locator('#res-5')).toHaveText('→ NT');
  await expect(section.getByRole('grid').locator('tbody tr')).toHaveCount(3);
  await page.locator(`#nt${resitId}-nr-2`).click();
  await page.getByRole('menuitem', { name: 'Zurück in die Prüfung' }).click();
  await expect(page.locator('#res-5')).toHaveText('');
  await expect(section.getByRole('grid').locator('tbody tr')).toHaveCount(2);
  // Moving back is refused while the resit holds results
  await page.locator(`#nt${resitId}-nr-0`).click();
  await page.getByRole('menuitem', { name: 'Zurück in die Prüfung' }).click();
  await expectFlash(page, /Dietz, Dana hat im Nachschreibtermin bereits Ergebnisse/);
  fs.mkdirSync(SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOTS, 'resit.png'), fullPage: true });

  // Overview: the resit grades are in the exam's column, the class average includes them
  await page.getByTestId('crumb').getByRole('button', { name: 'Physik' }).click();
  const ov = page.getByTestId('overview');
  await expect(ov.locator('tbody tr').nth(3)).toContainText('1,5');
  await expect(ov.locator('tbody tr').nth(4)).toContainText('5,0');
  await expect(ov.locator('tfoot')).toContainText('2,64');

  // Notenspiegel of the exam (with the resit) and the resit's own sheet as PDF
  fs.mkdirSync(EXPORTS, { recursive: true });
  for (const [id, mode, f] of [[s.examId, 'spiegel', 'resit-spiegel.pdf'], [resitId, 'exam', 'resit-sheet.pdf'], [s.examId, 'exam', 'resit-main-sheet.pdf']] as const) {
    await mockSaveDialog(a.app, path.join(EXPORTS, f));
    expect(await invoke<string>(page, 'output.pdf', { examId: id, mode, password: null })).toBe(path.join(EXPORTS, f));
    expect(fs.readFileSync(path.join(EXPORTS, f)).subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }
  await mockSaveDialog(a.app, path.join(EXPORTS, 'resit.xlsx'));
  await invoke(page, 'output.xlsx', { examId: s.examId, password: null });

  // Deleting the resit puts the students back into the exam; restoring brings the resit back
  await navClick(page, /^Schulaufgabe 1 · /);
  await page.getByRole('button', { name: 'Weitere Aktionen Nachschreibtermin' }).click();
  await page.getByRole('menuitem', { name: 'Nachschreibtermin löschen…' }).click();
  await page.getByRole('dialog', { name: 'Nachschreibtermin löschen' }).getByRole('button', { name: 'In den Papierkorb' }).click();
  await expect(section).toHaveCount(0);
  await expect(page.locator('#res-3')).toHaveText('–');
  await expect(panel.getByTestId('fig-avg')).toHaveText('2,23');
  await page.getByTestId('nav-trash').click();
  await page.getByRole('row', { name: /Nachschreibtermin/ }).getByRole('button', { name: 'Wiederherstellen' }).click();
  await expectFlash(page, /wiederhergestellt/);
  await navClick(page, /^Schulaufgabe 1 · /);
  await expect(page.locator(`#nt${resitId}-cell-1-0`)).toHaveText('4');
  await expect(panel.getByTestId('fig-avg')).toHaveText('2,64');

  // After a restart the page opens with the resit
  a = await relaunch(a);
  await expect(a.page.locator(`#nt${resitId}-res-0`)).toHaveText('1,5');
  expect(await netLog(a.app)).toEqual([]);
  await a.app.close();
});

test('recycle bin: delete, restore in any order, retention setting, erase for good', async () => {
  let a = await launch(tempDir(), { width: 1440, height: 900 });
  const s = await seed(a.page);
  await setPoints(a.page, s.examId, [[s.students[0] as number, 60], [s.students[1] as number, 40]]);
  a = await relaunch(a);
  const { page } = a;
  const badge = page.getByTestId('nav-trash');
  await expect(badge).toHaveText('Papierkorb');

  // Delete the exam from its menu
  await navClick(page, /^Schulaufgabe 1 · /);
  await page.getByRole('button', { name: 'Weitere Aktionen', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Prüfung löschen…' }).click();
  const del = page.getByRole('dialog', { name: 'Prüfung löschen' });
  await expect(del).toContainText('2 Einträgen');
  await del.getByRole('button', { name: 'In den Papierkorb' }).click();
  await expect(badge).toHaveText('Papierkorb1');
  // Delete the subject: the exam cannot come back before it
  await navClick(page, 'Physik');
  await page.getByRole('button', { name: /Fach löschen/ }).first().click();
  await page.getByRole('dialog', { name: 'Fach löschen' }).getByRole('button', { name: 'In den Papierkorb' }).click();
  await expect(badge).toHaveText('Papierkorb2');
  // Delete a student
  await navClick(page, '10b');
  await page.getByLabel('Adler, Ada auswählen').check();
  await page.getByRole('button', { name: 'Schüler/in löschen…' }).click();
  await page.getByRole('dialog', { name: 'Schüler/in löschen' }).getByRole('button', { name: 'In den Papierkorb' }).click();
  await expect(badge).toHaveText('Papierkorb3');

  await badge.click();
  const rows = page.getByTestId('trash-table').locator('tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Schüler/in');
  await expect(rows.nth(0)).toContainText('Adler, Ada');
  await expect(rows.nth(1)).toContainText('Physik');
  await expect(rows.nth(2)).toContainText('Schulaufgabe 1 · Physik · 10.03.2026');
  await fs.promises.mkdir(SCREENSHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOTS, 'trash.png') });
  await rows.nth(2).getByRole('button', { name: 'Wiederherstellen' }).click();
  await expectFlash(page, '„Schulaufgabe 1 · Physik · 10.03.2026“ kann erst wiederhergestellt werden, wenn das Fach „Physik“ aus dem Papierkorb wiederhergestellt ist.');
  await rows.nth(1).getByRole('button', { name: 'Wiederherstellen' }).click();
  await expectFlash(page, '„Physik“ wiederhergestellt');
  await rows.nth(1).getByRole('button', { name: 'Wiederherstellen' }).click();
  await expect(rows).toHaveCount(1);
  // The student is still in the bin; the exam is back with Berg's result, without Adler
  await navClick(page, /^Schulaufgabe 1 · /);
  await expect(page.getByRole('grid').locator('tbody tr')).toHaveCount(5);
  await expect(cell(page, 0, 0)).toHaveText('10');
  // Restore the student: the result comes back too
  await badge.click();
  await rows.nth(0).getByRole('button', { name: 'Wiederherstellen' }).click();
  await expect(page.getByTestId('trash-empty')).toBeVisible();
  await navClick(page, /^Schulaufgabe 1 · /);
  await expect(cell(page, 0, 0)).toHaveText('15');
  await expect(page.locator('#res-0')).toHaveText('2,2');

  // Retention setting: default one year, the expiry dates follow it
  await page.getByRole('button', { name: 'Einstellungen' }).click();
  await expect(page.locator('#set-trash')).toHaveValue('1y');
  await expect(page.locator('#set-trash option')).toHaveText(['1 Tag', '1 Woche', '1 Monat', '6 Monate', '1 Jahr', '2 Jahre', 'Für immer']);
  await page.locator('#set-trash').selectOption('forever');
  await navClick(page, '10b');
  await page.getByLabel('Cramer, Cem auswählen').check();
  await page.getByRole('button', { name: 'Schüler/in löschen…' }).click();
  await page.getByRole('dialog', { name: 'Schüler/in löschen' }).getByRole('button', { name: 'In den Papierkorb' }).click();
  await badge.click();
  await expect(rows.nth(0).locator('td').nth(4)).toHaveText('nie');

  // The bin survives a restart
  a = await relaunch(a);
  await a.page.getByTestId('nav-trash').click();
  await expect(a.page.getByTestId('trash-table').locator('tbody tr')).toHaveCount(1);
  // Erase for good: the name leaves the database files
  await a.page.getByRole('button', { name: 'Endgültig löschen…' }).click();
  await a.page.getByRole('dialog', { name: 'Endgültig löschen' }).getByRole('button', { name: 'Endgültig löschen' }).click();
  await expect(a.page.getByTestId('trash-empty')).toBeVisible();
  expect(await netLog(a.app)).toEqual([]);
  await a.app.close();
  for (const f of ['notenblatt.db', 'notenblatt.db-wal', 'notenblatt.db-shm']) {
    const p = path.join(a.dataDir, f);
    if (fs.existsSync(p)) expect(fs.readFileSync(p).includes(Buffer.from('Cramer'))).toBe(false);
  }
});

test('exports: PDF and Excel with and without password', async () => {
  let a = await launch(tempDir(), { width: 1440, height: 900 });
  const s = await seed(a.page);
  await setPoints(a.page, s.examId, [[s.students[0] as number, 60], [s.students[1] as number, 42]]);
  a = await relaunch(a);
  const { app, page } = a;
  fs.mkdirSync(EXPORTS, { recursive: true });
  await navClick(page, /^Schulaufgabe 1 · /);

  // PDF with password: validation, then an encrypted file
  const pdfFile = path.join(EXPORTS, 'protected.pdf');
  await mockSaveDialog(app, pdfFile);
  await page.getByRole('button', { name: 'Als PDF speichern…' }).click();
  const dlg = page.getByRole('dialog', { name: 'Als PDF speichern' });
  await dlg.getByLabel('Mit Kennwort schützen (verschlüsselt)').check();
  await dlg.locator('#exp-pw').fill('kurz');
  await dlg.getByRole('button', { name: 'Speichern unter…' }).click();
  await expect(dlg.getByText('Das Kennwort muss mindestens 8 Zeichen lang sein.')).toBeVisible();
  await dlg.locator('#exp-pw').fill('Geheim-123ü');
  await dlg.locator('#exp-pw2').fill('Geheim-123');
  await dlg.getByRole('button', { name: 'Speichern unter…' }).click();
  await expect(dlg.getByText('Die Kennwörter stimmen nicht überein.')).toBeVisible();
  await dlg.locator('#exp-pw2').fill('Geheim-123ü');
  await dlg.getByRole('button', { name: 'Speichern unter…' }).click();
  await expectFlash(page, 'PDF gespeichert (mit Kennwort geschützt)');
  const pdf = fs.readFileSync(pdfFile).toString('latin1');
  expect(pdf.startsWith('%PDF-1.7')).toBe(true);
  expect(pdf).toContain('/Filter/Standard/V 5/R 6/Length 256');
  expect(pdf).toContain('/CFM/AESV3');
  expect(pdf).not.toContain('Chromium');

  // Same PDF without password for comparison
  const plainPdf = path.join(EXPORTS, 'plain.pdf');
  await mockSaveDialog(app, plainPdf);
  await page.getByRole('button', { name: 'Als PDF speichern…' }).click();
  await page.getByRole('dialog', { name: 'Als PDF speichern' }).getByRole('button', { name: 'Speichern unter…' }).click();
  await expectFlash(page, 'PDF gespeichert');
  expect(fs.readFileSync(plainPdf).toString('latin1')).toContain('Chromium');

  // Notenspiegel PDF with password from the menu
  const spiegel = path.join(EXPORTS, 'protected-spiegel.pdf');
  await mockSaveDialog(app, spiegel);
  await page.getByRole('button', { name: 'Weitere Aktionen', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Notenspiegel als PDF…' }).click();
  const sd = page.getByRole('dialog', { name: 'Als PDF speichern' });
  await sd.getByLabel('Mit Kennwort schützen (verschlüsselt)').check();
  await sd.locator('#exp-pw').fill('Geheim-123ü');
  await sd.locator('#exp-pw2').fill('Geheim-123ü');
  await sd.getByRole('button', { name: 'Speichern unter…' }).click();
  await expectFlash(page, 'PDF gespeichert (mit Kennwort geschützt)');
  expect(fs.readFileSync(spiegel).toString('latin1')).toContain('/AESV3');

  // Excel without and with password
  const xlsx = path.join(EXPORTS, 'exam.xlsx');
  await mockSaveDialog(app, xlsx);
  await page.getByRole('button', { name: 'Excel…' }).click();
  await page.getByRole('dialog', { name: 'Als Excel-Datei speichern' }).getByRole('button', { name: 'Speichern unter…' }).click();
  await expectFlash(page, 'Excel-Datei gespeichert');
  expect(fs.readFileSync(xlsx).subarray(0, 4).toString('hex')).toBe('504b0304');
  const xlsxEnc = path.join(EXPORTS, 'exam-protected.xlsx');
  await mockSaveDialog(app, xlsxEnc);
  await page.getByRole('button', { name: 'Excel…' }).click();
  const xd = page.getByRole('dialog', { name: 'Als Excel-Datei speichern' });
  await xd.getByLabel('Mit Kennwort schützen (verschlüsselt)').check();
  await xd.locator('#exp-pw').fill('Zeugnis 2026!');
  await xd.locator('#exp-pw2').fill('Zeugnis 2026!');
  await xd.getByRole('button', { name: 'Speichern unter…' }).click();
  await expectFlash(page, 'Excel-Datei gespeichert (mit Kennwort geschützt)');
  const enc = fs.readFileSync(xlsxEnc);
  expect(enc.subarray(0, 8).toString('hex')).toBe('d0cf11e0a1b11ae1');
  expect(enc.includes(Buffer.from('EncryptionInfo', 'utf16le'))).toBe(true);

  // Overview as Excel (with password)
  await page.getByTestId('crumb').getByRole('button', { name: 'Physik' }).click();
  const ovFile = path.join(EXPORTS, 'overview-protected.xlsx');
  await mockSaveDialog(app, ovFile);
  await page.getByRole('button', { name: 'Excel…' }).click();
  const od = page.getByRole('dialog', { name: 'Notenübersicht als Excel-Datei speichern' });
  await od.getByLabel('Mit Kennwort schützen (verschlüsselt)').check();
  await od.locator('#exp-pw').fill('Zeugnis 2026!');
  await od.locator('#exp-pw2').fill('Zeugnis 2026!');
  await od.getByRole('button', { name: 'Speichern unter…' }).click();
  await expectFlash(page, 'Excel-Datei gespeichert (mit Kennwort geschützt)');
  expect(fs.readFileSync(ovFile).subarray(0, 4).toString('hex')).toBe('d0cf11e0');
  expect(await netLog(app)).toEqual([]);
  await app.close();
});

test('existing database of the previous version: same results, new options for new exams', async () => {
  const dataDir = tempDir();
  createLegacyDb(path.join(dataDir, 'notenblatt.db'));
  const expected = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/legacy-v6.expected.json'), 'utf8')) as {
    class: { name: string };
    courses: { id: number; subject: string; rounding: string; exams: { id: number; meta: unknown[]; rows: unknown[][] }[]; overview: { rows: unknown[][] } }[];
  }[];
  const a = await launch(dataDir, { width: 1440, height: 900 });
  const { page } = a;
  // Every final mark and overall average in every subject's overview is unchanged
  for (const c of expected) {
    for (const k of c.courses) {
      await navClick(page, c.class.name);
      await page.getByRole('button', { name: k.subject, exact: false }).first().click();
      const rows = page.getByTestId('overview').locator('tbody tr');
      await expect(rows).toHaveCount(k.overview.rows.length);
      for (let i = 0; i < k.overview.rows.length; i++) {
        const r = k.overview.rows[i] as unknown[];
        const finalText = r[5] as string;
        if (finalText) await expect(rows.nth(i).locator('td').last()).toHaveText(finalText);
      }
    }
  }
  // An error-graded exam: every combined grade as before, rounding = the subject's
  const math = expected[0]!.courses.find((k) => k.subject === 'Mathematik')!;
  const diktat = math.exams.find((e) => e.meta[0] === 'Diktat')!;
  await navClick(page, '10a');
  await page.getByRole('button', { name: 'Mathematik' }).first().click();
  await page.getByRole('tab', { name: 'Prüfungen und Schüler/innen' }).click();
  // (10a has a "Diktat 6" in Mathematik and in Deutsch: click the one in the subject's list)
  await page.getByRole('main').getByRole('button', { name: /^Diktat 6/ }).click();
  await expect(page.getByTestId('crumb')).toContainText('Mathematik');
  await expect(page.locator('#meta-rounding')).toHaveValue(math.rounding);
  for (let i = 0; i < diktat.rows.length; i++) {
    const g10 = (diktat.rows[i] as unknown[])[9] as number | null;
    const status = (diktat.rows[i] as unknown[])[1];
    await expect(page.locator(`#res-${i}`)).toHaveText(status === 'absent' ? '–' : g10 === null ? '' : `${Math.trunc(g10 / 10)},${g10 % 10}`);
  }
  await page.screenshot({ path: path.join(SCREENSHOTS, 'legacy-exam.png') });

  // New exams take the default for new exams (after the update: the old default rule)
  await page.getByRole('button', { name: 'Einstellungen' }).click();
  await expect(page.locator('#set-examrounding')).toHaveValue('half_up');
  await expect(page.locator('#set-rounding')).toHaveValue('half_up');
  await page.locator('#set-examrounding').selectOption('half_favor');
  await page.getByRole('button', { name: 'Neue Prüfung' }).first().click();
  const dlg = page.getByRole('dialog', { name: 'Neue Prüfung' });
  await dlg.locator('#ex-max').fill('30');
  await dlg.getByRole('button', { name: 'Prüfung anlegen' }).click();
  await expect(dlg).toBeHidden();
  const st = await invoke<{ lastExamId: number }>(page, 'settings.get');
  expect((await invoke<{ exam: { rounding: string } }>(page, 'exams.get', { id: st.lastExamId })).exam.rounding).toBe('half_favor');
  // Points only: nothing is rounded, so no rounding field; with error grading it appears
  await expect(page.locator('#meta-rounding')).toHaveCount(0);
  await page.locator('#meta-errors').check();
  await expect(page.locator('#meta-rounding')).toHaveValue('half_favor');
  // … while the old exam keeps its rule
  await navClick(page, '10a');
  await page.getByRole('button', { name: 'Mathematik' }).first().click();
  await page.getByRole('tab', { name: 'Prüfungen und Schüler/innen' }).click();
  await page.getByRole('main').getByRole('button', { name: /^Diktat 6/ }).click();
  await expect(page.getByTestId('crumb')).toContainText('Mathematik');
  await expect(page.getByTestId('crumb')).toContainText('Diktat 6');
  await expect(page.locator('#meta-rounding')).toHaveValue(math.rounding);
  expect(await netLog(a.app)).toEqual([]);
  await a.app.close();
  const db = new Database(path.join(dataDir, 'notenblatt.db'), { readonly: true });
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  expect((db.prepare('SELECT COUNT(*) n FROM exam').get() as { n: number }).n).toBe(39);
  db.close();
});
