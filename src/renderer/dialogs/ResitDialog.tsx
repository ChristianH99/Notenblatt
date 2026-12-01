/** Adds a resit ("Nachschreibtermin") to an exam: own date, structure and settings, and the students who write it. */
import { useState } from 'react';
import { buildExamModel } from '@shared/examModel';
import type { StepQp } from '@shared/grading/units';
import { formatDateDe, formatQp, parseDateDe, parsePoints, todayIso } from '@shared/parse/number';
import type { RoundingRule } from '@shared/types';
import { call } from '../api';
import { Button, Checkbox, Dialog, Field, Notice, RadioGroup, Select, TextInput } from '../components/ui';
import { examWrite, setActiveSheet, useStore } from '../store';
import { ROUNDING_OPTIONS } from '../views/CourseGrading';
import { rowHasResults } from '../grid/resitRows';

export function ResitDialog({ examId, studentIds, onClose }: { examId: number; studentIds: number[]; onClose: () => void }): React.JSX.Element | null {
  const page = useStore((s) => s.exam);
  const settings = useStore((s) => s.settings);
  const main = page && page.exam.id === examId ? page : null;
  const model = main ? buildExamModel(main) : null;
  const [date, setDate] = useState(formatDateDe(todayIso()));
  const [teacher, setTeacher] = useState(main?.exam.teacher || settings.teacher);
  const [step, setStep] = useState<StepQp>(main?.exam.stepQp ?? 2);
  const [structure, setStructure] = useState<'copy' | 'tasks' | 'total'>('copy');
  const [count, setCount] = useState(String(main?.tasks.length || 5));
  const [maxPoints, setMaxPoints] = useState(main ? formatQp(main.tasks.reduce((a, t) => a + t.maxQp, 0)) : '');
  const [errorGrading, setErrorGrading] = useState(main?.exam.errorGrading ?? false);
  const [rounding, setRounding] = useState<RoundingRule>(main?.exam.rounding ?? settings.defaultExamRounding);
  const [chosen, setChosen] = useState<Set<number>>(new Set(studentIds));
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!main || !model) return null;

  const points = main.exam.entryMode === 'points';
  const iso = parseDateDe(date);
  const maxParsed = parsePoints(maxPoints, { stepQp: step, positive: true });
  const maxOk = maxParsed.ok && maxParsed.qp !== null;
  const n = Number(count);
  const countOk = Number.isInteger(n) && n >= 1 && n <= 200;
  // Students who can be moved: in the exam, not yet in a resit, without results in the exam.
  const candidates = main.students.filter((st, i) => !model.moved.has(st.id) && !rowHasResults(model, i));
  const errs = {
    date: tried && !iso ? 'Bitte ein Datum im Format TT.MM.JJJJ eingeben.' : undefined,
    max: tried && points && structure === 'total' && !maxOk ? (maxParsed.ok ? 'Bitte die Höchstpunktzahl eingeben.' : maxParsed.error) : undefined,
    count: tried && points && structure === 'tasks' && !countOk ? 'Bitte eine Anzahl von 1 bis 200 eingeben.' : undefined,
  };

  const submit = async (): Promise<void> => {
    setTried(true);
    if (!iso || (points && structure === 'total' && !maxOk) || (points && structure === 'tasks' && !countOk)) return;
    setBusy(true);
    const r = await examWrite(
      call('exams.createResit', {
        parentExamId: main.exam.id,
        examDate: iso,
        teacher,
        stepQp: step,
        structure,
        taskCount: structure === 'tasks' ? n : 0,
        totalMaxQp: structure === 'total' && maxOk ? (maxParsed.qp as number) : undefined,
        errorGrading: points && main.exam.scheme === 'LIN6' && errorGrading,
        rounding,
        studentIds: [...chosen],
      }).then((x) => {
        setActiveSheet(x.resitId);
        return x.data;
      }),
    );
    setBusy(false);
    if (r) onClose();
  };

  return (
    <Dialog
      title="Nachschreibtermin anlegen"
      wide
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button type="submit" variant="primary" disabled={busy}>
            Anlegen
          </Button>
          <Button onClick={onClose}>Abbrechen</Button>
        </>
      }
    >
      <Notice>
        Der Nachschreibtermin gehört zu dieser Prüfung: Seine Noten zählen in deren Durchschnitt, Notenverteilung und Notenübersicht. Art, Nummer und Kategorie sind die der
        Prüfung; Datum, Aufgaben und Einstellungen sind eigene.
      </Notice>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px 16px' }}>
        <Field label="Datum" htmlFor="nt-date" error={errs.date}>
          <TextInput id="nt-date" autoFocus value={date} onChange={(e) => setDate(e.target.value)} invalid={!!errs.date} />
        </Field>
        <Field label="Lehrkraft" htmlFor="nt-teacher">
          <TextInput id="nt-teacher" value={teacher} onChange={(e) => setTeacher(e.target.value)} />
        </Field>
        {points && (
          <Field label="Punkteschritt" htmlFor="nt-step">
            <Select id="nt-step" value={step} onChange={(e) => setStep(Number(e.target.value) as StepQp)}>
              <option value={4}>1</option>
              <option value={2}>0,5</option>
              <option value={1}>0,25</option>
            </Select>
          </Field>
        )}
        <Field label="Rundung (Ø und Note)" htmlFor="nt-rounding">
          <Select id="nt-rounding" value={rounding} onChange={(e) => setRounding(e.target.value as RoundingRule)}>
            {ROUNDING_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {points && (
        <>
          <RadioGroup
            legend="Aufgaben"
            value={structure}
            onChange={setStructure}
            options={[
              { value: 'copy', label: `Wie in der Prüfung (${main.exam.perTask ? `${main.tasks.length} ${main.tasks.length === 1 ? 'Aufgabe' : 'Aufgaben'}` : 'nur Gesamtpunktzahl'})` },
              { value: 'tasks', label: 'Neue Aufgaben (Punkte je Aufgabe)' },
              { value: 'total', label: 'Nur die Gesamtpunktzahl' },
            ]}
          />
          {structure === 'tasks' && (
            <Field label="Anzahl der Aufgaben" htmlFor="nt-count" error={errs.count}>
              <TextInput id="nt-count" style={{ width: 80 }} value={count} onChange={(e) => setCount(e.target.value)} invalid={!!errs.count} />
            </Field>
          )}
          {structure === 'total' && (
            <Field label="Höchstpunktzahl" htmlFor="nt-max" error={errs.max}>
              <TextInput id="nt-max" style={{ width: 100 }} inputMode="decimal" value={maxPoints} onChange={(e) => setMaxPoints(e.target.value)} invalid={!!errs.max} />
            </Field>
          )}
          {main.exam.scheme === 'LIN6' && (
            <Checkbox id="nt-errors" label="Fehlerbewertung (zusätzlich die Anzahl der Fehler erfassen)" checked={errorGrading} onChange={setErrorGrading} />
          )}
        </>
      )}
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, marginBottom: 6 }}>Schüler/innen, die nachschreiben</legend>
        {candidates.length === 0 ? (
          <p style={{ margin: 0 }}>Alle Schüler/innen haben bereits Ergebnisse oder schreiben einen anderen Nachschreibtermin. Sie können später weitere zuordnen.</p>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '2px 16px', maxHeight: 220, overflow: 'auto' }}>
            {candidates.map((st) => (
              <Checkbox
                key={st.id}
                id={`nt-st-${st.id}`}
                label={`${st.lastName}, ${st.firstName}${st.status === 'absent' ? ' (fehlt)' : ''}`}
                checked={chosen.has(st.id)}
                onChange={(v) => {
                  const next = new Set(chosen);
                  if (v) next.add(st.id);
                  else next.delete(st.id);
                  setChosen(next);
                }}
              />
            ))}
          </div>
        )}
        <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--c-text-2)' }}>
          Nur Schüler/innen ohne Ergebnisse in der Prüfung. Später: in der Prüfung auf die Nummer der Schülerin bzw. des Schülers klicken.
        </p>
      </fieldset>
    </Dialog>
  );
}
