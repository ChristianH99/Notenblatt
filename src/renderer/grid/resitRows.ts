/** Rows of students moved to a resit ("Nachschreibtermin"), shared by the score and the mark grid. */
import type { ExamModel } from '@shared/examModel';
import { formatDateDe } from '@shared/parse/number';
import type { ExamData, ExamStudent } from '@shared/types';
import { call } from '../api';
import type { MenuItem } from '../components/ui';
import { examWrite, useStore } from '../store';

/** DOM id prefix of a grid: none for the main exam (its ids stay stable), "nt<id>-" for a resit. */
export function idPrefix(exam: ExamData): string {
  return exam.exam.parentExamId === null ? '' : `nt${exam.exam.id}-`;
}

/** Why no entry is possible for the student in this sheet (absent, or writing a resit), or null. */
export function blockedText(model: ExamModel, st: ExamStudent): string | null {
  const name = st.firstName ? `${st.lastName}, ${st.firstName}` : st.lastName;
  if (model.moved.has(st.id)) return `${name} schreibt den Nachschreibtermin – Ergebnisse dort eintragen.`;
  if (st.status === 'absent') return `${name} fehlt – keine Eingabe möglich.`;
  return null;
}

/** The row has any entry (points, sum, errors or mark). */
export function rowHasResults(model: ExamModel, r: number): boolean {
  return (
    (model.values[r] ?? []).some((v) => v !== null) ||
    (model.totals[r] ?? null) !== null ||
    (model.errors[r] ?? null) !== null ||
    (model.marks[r] ?? null) !== null
  );
}

const move = (resitId: number, studentId: number, back: boolean): void => {
  void examWrite(call(back ? 'exams.moveBack' : 'exams.moveToResit', { resitId, studentIds: [studentId] }));
};

/** Row menu entries to move a student between the exam and its resits. */
export function resitMenuItems(sheet: ExamData, model: ExamModel, st: ExamStudent, hasResults: boolean): MenuItem[] {
  if (sheet.exam.parentExamId !== null) {
    return [{ label: 'Zurück in die Prüfung', icon: 'arrowUndo', separatorBefore: true, onSelect: () => move(sheet.exam.id, st.id, true) }];
  }
  if (model.moved.has(st.id)) {
    const r = sheet.resits.find((x) => x.students.some((y) => y.id === st.id));
    return r ? [{ label: 'Aus dem Nachschreibtermin zurückholen', icon: 'arrowUndo', separatorBefore: true, onSelect: () => move(r.exam.id, st.id, true) }] : [];
  }
  const items: MenuItem[] = sheet.resits.map((r, i) => ({
    label: `Zum Nachschreibtermin am ${formatDateDe(r.exam.examDate)}`,
    icon: 'arrowRight' as const,
    separatorBefore: i === 0,
    onSelect: () => move(r.exam.id, st.id, false),
  }));
  items.push({
    label: 'Neuer Nachschreibtermin…',
    icon: 'add',
    separatorBefore: items.length === 0,
    disabled: hasResults,
    onSelect: () => useStore.setState({ dialog: { kind: 'newResit', examId: sheet.exam.id, studentIds: [st.id] } }),
  });
  return items;
}
