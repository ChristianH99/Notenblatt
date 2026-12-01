/**
 * Every text on the screens and dialogs of exams (with absent students, resits, error grading,
 * marks only, Notenpunkte), subjects, classes, settings, help and the recycle bin is fully
 * visible: not cut off by its box and not covered by another element (e.g. a sticky column).
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { clippedTexts, invoke, launch, navClick, netLog, SCREENSHOTS, tempDir, type App } from './helpers';

interface Ids {
  points: number;
  errors: number;
  marks: number;
  np: number;
}

async function seed(page: Page): Promise<Ids> {
  await invoke(page, 'settings.set', { key: 'teacher', value: 'Frau Sonnenberg-Kowalczyk' });
  const cls = await invoke<number>(page, 'classes.create', { name: '10a', schoolYear: '2025/26' });
  const names = [
    ['Albrecht-Hohenstein', 'Maximiliane'], ['Bauer', 'Ben'], ['Çelik', 'Elif'], ['Dietz', 'Dana'], ['Engel', 'Emil'],
    ['Friedrich-Wilhelmsen', 'Konstantin'], ['Graf', 'Greta'], ['Hartmann-Schwarzenberger', 'Anna-Katharina'], ['Iwanow', 'Ilja'], ['Jung', 'Jana'],
    ['Krause', 'Kai'], ['Lang', 'Lena'],
  ];
  const st = await invoke<number[]>(page, 'students.add', { classId: cls, names: names.map(([lastName, firstName]) => ({ lastName, firstName })) });
  const lin = await invoke<number>(page, 'courses.create', { classId: cls, subject: 'Mathematik' });
  await invoke(page, 'courses.updateGrading', { id: lin, gradingSystem: 'LIN6' });
  const npc = await invoke<number>(page, 'courses.create', { classId: cls, subject: 'Englisch (bilingual)' });
  await invoke(page, 'courses.updateGrading', { id: npc, gradingSystem: 'NP15' });
  const base = { kind: 'Schulaufgabe', number: '1', examDate: '2026-03-10', teacher: 'Frau Sonnenberg-Kowalczyk', stepQp: 2, copyFromExamId: null, categoryId: null, entryMode: 'points', errorGrading: false };
  const points = await invoke<number>(page, 'exams.create', { ...base, courseId: lin, taskCount: 8, perTask: true });
  const errors = await invoke<number>(page, 'exams.create', { ...base, courseId: lin, number: '2', taskCount: 1, perTask: false, totalMaxQp: 120, errorGrading: true });
  const cats = await invoke<{ courses: { id: number; categories: { id: number }[] }[] }[]>(page, 'classes.tree');
  const oral = cats[0]!.courses.find((k) => k.id === lin)!.categories[1]!.id;
  const marks = await invoke<number>(page, 'exams.create', { ...base, courseId: lin, kind: 'Rechenschaftsablage', number: '', taskCount: 0, entryMode: 'grade', categoryId: oral });
  const np = await invoke<number>(page, 'exams.create', { ...base, courseId: npc, kind: 'Klausur', taskCount: 5, perTask: true });
  // Points: everyone except the absent and the resit students
  for (const examId of [points, np]) {
    const d = await invoke<{ tasks: { id: number }[] }>(page, 'exams.get', { id: examId });
    // Long task labels (up to the allowed 20 characters)
    const labels = ['Hörverstehen', 'Grammatik', '3a', 'Leseverstehen Teil 2', 'Wortschatz', 'Mediation', 'Textproduktion', '8'];
    for (const [i, t] of d.tasks.entries()) await invoke(page, 'tasks.update', { id: t.id, maxQp: 40, label: labels[i] ?? String(i + 1) });
    await invoke(page, 'scores.set', { examId, changes: st.slice(0, 8).flatMap((s, i) => d.tasks.map((t) => ({ taskId: t.id, studentId: s, qp: 2 * ((i * 3 + 4) % 21) }))) });
  }
  const e = await invoke<{ tasks: { id: number }[] }>(page, 'exams.get', { id: errors });
  await invoke(page, 'scores.set', { examId: errors, changes: st.slice(0, 9).map((s, i) => ({ taskId: e.tasks[0]!.id, studentId: s, qp: 20 + i * 10 })) });
  await invoke(page, 'errors.set', { examId: errors, changes: st.slice(0, 9).map((s, i) => ({ studentId: s, halfErrors: i * 3 + 1 })) });
  await invoke(page, 'marks.set', { examId: marks, changes: st.slice(0, 9).map((s, i) => ({ studentId: s, value: 10 + i * 5 })) });
  for (const examId of [points, errors, marks, np]) {
    for (const s of st.slice(9, 11)) await invoke(page, 'participation.set', { examId, studentId: s, status: 'absent' });
  }
  // Resits with the absent students (and one more) for the points, the error-graded and the mark-only exam
  for (const examId of [points, errors, marks]) {
    const r = await invoke<{ resitId: number }>(page, 'exams.createResit', {
      parentExamId: examId, examDate: '2026-03-24', teacher: 'Herr Lange-Brinkmann', stepQp: 2, structure: 'copy', taskCount: 0, studentIds: st.slice(9, 12),
    });
    if (examId === marks) await invoke(page, 'marks.set', { examId: r.resitId, changes: [{ studentId: st[9], value: 23 }] });
  }
  // Something in the bin
  const tmp = await invoke<number>(page, 'exams.create', { ...base, courseId: npc, kind: 'Stegreifaufgabe mit langem Titel', taskCount: 1, perTask: false, totalMaxQp: 40 });
  await invoke(page, 'exams.delete', { id: tmp });
  return { points, errors, marks, np };
}

const found: Record<string, string[]> = {};
async function check(page: Page, screen: string): Promise<void> {
  await page.waitForTimeout(150);
  const c = await clippedTexts(page);
  if (c.length) found[screen] = c;
}

async function screens(a: App, size: string): Promise<void> {
  const { page } = a;
  for (const [name, re] of [
    ['points exam with resit', /^Schulaufgabe 1 · /],
    ['error-graded exam with resit', /^Schulaufgabe 2 · /],
    ['mark-only exam with resit', /^Rechenschaftsablage · /],
  ] as const) {
    await navClick(page, 'Mathematik');
    await page.getByRole('tab', { name: 'Prüfungen und Schüler/innen' }).click();
    await page.getByRole('main').getByRole('button', { name: re }).click();
    await expect(page.locator('[data-testid^="resit-"]')).toHaveCount(1);
    await check(page, `${size} ${name}`);
    await page.screenshot({ path: path.join(SCREENSHOTS, `visibility-${size}-${name.replace(/ /g, '-')}.png`), fullPage: true });
    // Right click on a student opens the row menu
    await page.getByRole('main').locator('tbody tr[data-student]').nth(9).click({ button: 'right' });
    await expect(page.getByRole('menu')).toBeVisible();
    await check(page, `${size} ${name} row menu`);
    await page.keyboard.press('Escape');
    await page.getByRole('main').locator('[data-testid^="resit-"]').scrollIntoViewIfNeeded();
    await check(page, `${size} ${name} resit section`);
  }
  await navClick(page, 'Englisch (bilingual)');
  await page.getByRole('tab', { name: 'Prüfungen und Schüler/innen' }).click();
  await check(page, `${size} subject: exams and students`);
  await page.getByRole('main').getByRole('button', { name: /^Klausur 1/ }).click();
  await check(page, `${size} NP exam`);
  await page.getByRole('button', { name: 'Weitere Aktionen', exact: true }).click();
  await check(page, `${size} more-actions menu`);
  await page.getByRole('menuitem', { name: 'Nachschreibtermin anlegen…' }).click();
  await check(page, `${size} new resit dialog`);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Als PDF speichern…' }).click();
  await page.getByLabel('Mit Kennwort schützen (verschlüsselt)').check();
  await check(page, `${size} export dialog`);
  await page.keyboard.press('Escape');
  await navClick(page, 'Mathematik');
  await check(page, `${size} overview`);
  await page.getByRole('tab', { name: 'Gewichtung' }).click();
  await check(page, `${size} weighting`);
  await navClick(page, '10a');
  await check(page, `${size} class`);
  await page.getByRole('button', { name: 'Einstellungen' }).click();
  await check(page, `${size} settings`);
  await page.getByRole('button', { name: 'Hilfe' }).click();
  await check(page, `${size} help`);
  await page.getByRole('button', { name: 'Hilfe' }).click();
  await page.getByRole('button', { name: /Papierkorb/ }).first().click();
  await check(page, `${size} recycle bin`);
}

test('all texts are fully visible (laptop and Surface sizes)', async () => {
  const dir = tempDir();
  let a = await launch(dir, { width: 1440, height: 900 });
  await seed(a.page);
  await a.app.close();
  a = await launch(dir, { width: 1440, height: 900 });
  await screens(a, '1440x900');
  await a.page.setViewportSize({ width: 1280, height: 720 });
  // Narrow window: the navigation becomes an icon rail (wait for the switch before using it).
  await expect(a.page.getByRole('navigation', { name: 'Klassen und Prüfungen' })).toBeHidden();
  await screens(a, '1280x720');
  expect(await netLog(a.app)).toEqual([]);
  await a.app.close();
  // Surface in touch mode: larger rows and buttons
  a = await launch(dir, { width: 1440, height: 960 });
  await invoke(a.page, 'settings.set', { key: 'touchMode', value: 'on' });
  await a.app.close();
  a = await launch(dir, { width: 1440, height: 960 });
  await screens(a, 'touch');
  await a.app.close();
  fs.writeFileSync(path.join(SCREENSHOTS, 'visibility.json'), JSON.stringify(found, null, 1));
  expect(found).toEqual({});
});
