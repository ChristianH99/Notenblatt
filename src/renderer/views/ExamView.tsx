import { useId, useMemo } from 'react';
import { buildExamModel, hasErrorGrading } from '@shared/examModel';
import type { StepQp } from '@shared/grading/units';
import { EXAM_KINDS, RESIT_LABEL } from '@shared/labels';
import { formatDateDe, parseDateDe } from '@shared/parse/number';
import type { ExamData, ExamPatch, PrintMode, RoundingRule } from '@shared/types';
import { call } from '../api';
import { ComboBox } from '../components/ComboBox';
import { Button, MenuButton, Select, TextInput, type MenuItem } from '../components/ui';
import { MarkGrid } from '../grid/MarkGrid';
import { useEditField } from '../hooks';
import { ScoreGrid } from '../grid/ScoreGrid';
import { formatWeight } from '@shared/overview';
import { examWrite, flash, navigate, openExam, refreshTree, save, setSetting, undoRedo, useStore, type ExportTarget } from '../store';
import { ROUNDING_OPTIONS } from './CourseGrading';
import { fitWidth } from '../textWidth';
import { Chart, KeyFigures, KeyTable, withResits } from './keyTables';
import e from './exam.module.css';

/** Short labels of the rounding rules for the meta bar (the long ones are the tooltip). */
const ROUNDING_SHORT: Record<RoundingRule, string> = {
  half_up: 'Kaufmännisch',
  half_favor: 'Bei x,5 zugunsten',
  truncate: 'Abschneiden',
};

function MetaText({
  label,
  value,
  width,
  onCommit,
  options,
  validate,
}: {
  label: string;
  value: string;
  width: number;
  onCommit: (v: string) => void;
  /** Suggestions (shown as a combo box). */
  options?: readonly string[];
  validate?: (v: string) => string | null;
}): React.JSX.Element {
  const id = useId();
  const field = useEditField(value, (raw) => {
    const t = raw.trim();
    const err = validate?.(t) ?? null;
    if (err) {
      flash(err);
      return false;
    }
    onCommit(t);
    return true;
  });
  // The field grows with its text so the value is never cut off (combo box: room for the arrow).
  const w = fitWidth([field.value], 13, width, options ? 44 : 20);
  return (
    <span className={e.metaField}>
      <label htmlFor={id}>{label}</label>
      {options ? (
        <ComboBox
          id={id}
          width={w}
          options={options}
          value={field.value}
          onChange={(v) => field.onChange({ target: { value: v } } as React.ChangeEvent<HTMLInputElement>)}
          onPick={(v) => {
            if (v.trim() !== value.trim()) onCommit(v.trim());
          }}
          onBlur={field.onBlur}
          onKeyDown={field.onKeyDown}
        />
      ) : (
        <TextInput id={id} style={{ width: w }} {...field} />
      )}
    </span>
  );
}

/**
 * Info bar of a sheet. A resit has only its own date, teacher and point step; everything else is the
 * main exam's. The rounding is shown only where a grade is rounded: with error grading.
 */
function MetaBar({ sheet }: { sheet: ExamData }): React.JSX.Element {
  const ex = sheet.exam;
  const resit = ex.parentExamId !== null;
  // Ids of a resit's fields carry its id (the main exam keeps the plain ids).
  const pre = resit ? `nt${ex.id}-` : '';
  const categories = useStore((s) => s.tree.flatMap((c) => c.courses).find((k) => k.id === ex.courseId)?.categories ?? []);
  const patch = async (p: ExamPatch): Promise<void> => {
    const d = await examWrite(call('exams.update', { id: ex.id, patch: p }));
    if (d && (p.kind !== undefined || p.number !== undefined || p.examDate !== undefined || p.categoryId !== undefined)) await refreshTree();
  };
  return (
    <div className={e.meta} role="group" aria-label={resit ? `Angaben zum ${RESIT_LABEL}` : 'Angaben zur Prüfung'}>
      {!resit && (
        <MetaText
          label="Art"
          value={ex.kind}
          width={150}
          options={EXAM_KINDS}
          onCommit={(v) => void patch({ kind: v })}
          validate={(v) => (v ? null : 'Die Art darf nicht leer sein.')}
        />
      )}
      {!resit && <MetaText label="Nr." value={ex.number} width={48} onCommit={(v) => void patch({ number: v })} />}
      <MetaText
        label="Datum"
        value={formatDateDe(ex.examDate)}
        width={96}
        validate={(v) => (parseDateDe(v) ? null : 'Bitte ein Datum im Format TT.MM.JJJJ eingeben.')}
        onCommit={(v) => void patch({ examDate: parseDateDe(v) as string })}
      />
      <MetaText label="Lehrkraft" value={ex.teacher} width={120} onCommit={(v) => void patch({ teacher: v })} />
      {ex.entryMode === 'points' && (
        <span className={e.metaField}>
          <label htmlFor={`${pre}meta-step`}>Punkteschritt</label>
          <Select id={`${pre}meta-step`} value={ex.stepQp} onChange={(ev) => void patch({ stepQp: Number(ev.target.value) as StepQp })}>
            <option value={4}>1</option>
            <option value={2}>0,5</option>
            <option value={1}>0,25</option>
          </Select>
        </span>
      )}
      {ex.entryMode === 'points' && !resit && (
        <label className={e.checkInline} title="Aus: je Schüler/in wird nur die Gesamtpunktzahl eingetragen">
          <input type="checkbox" id={`${pre}meta-pertask`} checked={ex.perTask} onChange={(ev) => void patch({ perTask: ev.target.checked })} />
          Punkte je Aufgabe
        </label>
      )}
      {ex.entryMode === 'points' && ex.scheme === 'LIN6' && !resit && (
        <label className={e.checkInline} title="Zusätzlich die Anzahl der Fehler je Schüler/in erfassen; die Note ergibt sich aus Punkten und Fehlern">
          <input type="checkbox" id={`${pre}meta-errors`} checked={ex.errorGrading} onChange={(ev) => void patch({ errorGrading: ev.target.checked })} />
          Fehlerbewertung
        </label>
      )}
      {!resit && hasErrorGrading(sheet) && (
        <span className={e.metaField} title={`Rundung der Note aus Punkten und Fehlern und des Durchschnitts: ${ROUNDING_OPTIONS.find((o) => o.value === ex.rounding)?.label ?? ''}`}>
          <label htmlFor="meta-rounding">Rundung</label>
          <Select id="meta-rounding" value={ex.rounding} onChange={(ev) => void patch({ rounding: ev.target.value as RoundingRule })}>
            {ROUNDING_OPTIONS.map((o) => (
              <option key={o.value} value={o.value} title={o.label}>
                {ROUNDING_SHORT[o.value]}
              </option>
            ))}
          </Select>
        </span>
      )}
      {!resit && (
        <span className={e.metaField}>
          <label htmlFor="meta-cat">Kategorie</label>
          <Select id="meta-cat" value={ex.categoryId ?? ''} onChange={(ev) => void patch({ categoryId: Number(ev.target.value) })}>
            {ex.categoryId === null && <option value="">–</option>}
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ×{formatWeight(c.weightC)}
              </option>
            ))}
          </Select>
        </span>
      )}
    </div>
  );
}

function Toolbar({ sheet }: { sheet: ExamData }): React.JSX.Element {
  const enterDir = useStore((s) => s.settings.enterDirection);
  const showEq = useStore((s) => s.settings.showGradeEquivalent);
  const panelHidden = useStore((s) => s.panelHidden);
  const undoN = useStore((s) => s.undo[sheet.exam.id]?.length ?? 0);
  const redoN = useStore((s) => s.redo[sheet.exam.id]?.length ?? 0);
  const id = sheet.exam.id;
  const resit = sheet.exam.parentExamId !== null;
  const np = sheet.exam.scheme === 'NP15';
  const print = (mode: PrintMode): void => void save(call('output.print', { examId: id, mode }));
  const points = sheet.exam.entryMode === 'points';
  // A resit has no statistics of its own (they belong to the exam), so no Notenspiegel.
  const more: MenuItem[] = [
    ...(resit
      ? []
      : [
          { label: 'Notenspiegel drucken…', icon: 'print' as const, onSelect: () => print('spiegel') },
          { label: 'Notenspiegel als PDF…', icon: 'documentPdf' as const, onSelect: () => openExport({ format: 'pdf', examId: id, mode: 'spiegel' }) },
        ]),
    ...(points
      ? [
          { label: 'Schlüssel drucken…', icon: 'table' as const, onSelect: () => print('key') },
          {
            label: 'Vollständigen Schlüssel anzeigen',
            icon: 'table' as const,
            onSelect: () => useStore.setState({ dialog: { kind: 'fullKey', examId: id } }),
          },
        ]
      : []),
  ];
  if (!resit) {
    more.push(
      {
        label: `${RESIT_LABEL} anlegen…`,
        icon: 'add',
        separatorBefore: true,
        onSelect: () => useStore.setState({ dialog: { kind: 'newResit', examId: id, studentIds: sheet.students.filter((s) => s.status === 'absent').map((s) => s.id) } }),
      },
      {
        label: 'Prüfung duplizieren',
        icon: 'copy',
        onSelect: () =>
          void (async () => {
            const nid = await save(call('exams.duplicate', { id }));
            if (nid !== undefined) {
              await refreshTree();
              await openExam(nid);
              flash('Prüfung dupliziert (nur Aufgaben, ohne Punkte)', 'info');
            }
          })(),
      },
      { label: 'Prüfung löschen…', icon: 'delete', danger: true, onSelect: () => useStore.setState({ dialog: { kind: 'deleteExam', examId: id } }) },
    );
  } else {
    more.push({
      label: `${RESIT_LABEL} löschen…`,
      icon: 'delete',
      danger: true,
      separatorBefore: true,
      onSelect: () => useStore.setState({ dialog: { kind: 'deleteExam', examId: id } }),
    });
  }
  return (
    <div className={e.toolbar} role="toolbar" aria-label={resit ? `Werkzeuge ${RESIT_LABEL}` : 'Werkzeuge'}>
      <Button variant="quiet" icon="arrowUndo" tip="Rückgängig (Strg+Z)" disabled={undoN === 0} onClick={() => void undoRedo('undo', id)} />
      <Button variant="quiet" icon="arrowRedo" tip="Wiederholen (Strg+Y)" disabled={redoN === 0} onClick={() => void undoRedo('redo', id)} />
      {!resit && (
        <>
          <span className={e.sep} />
          <Button
            variant="quiet"
            icon={enterDir === 'down' ? 'arrowDown' : 'arrowRight'}
            tip="Richtung der Eingabetaste umschalten"
            onClick={() => void setSetting('enterDirection', enterDir === 'down' ? 'right' : 'down')}
            data-testid="enter-toggle"
          >
            Eingabe: {enterDir === 'down' ? '↓' : '→'}
          </Button>
          {np && points && (
            <label className={e.checkInline}>
              <input type="checkbox" checked={showEq} onChange={(ev) => void setSetting('showGradeEquivalent', ev.target.checked ? '1' : '0')} />
              Notenäquivalent anzeigen
            </label>
          )}
        </>
      )}
      <span className={e.spacer} />
      <Button variant="quiet" icon="print" onClick={() => print('exam')}>
        Drucken…
      </Button>
      <Button variant="quiet" icon="documentPdf" onClick={() => openExport({ format: 'pdf', examId: id, mode: 'exam' })}>
        Als PDF speichern…
      </Button>
      <Button variant="quiet" icon="table" onClick={() => openExport({ format: 'xlsx', examId: id })}>
        Excel…
      </Button>
      <Button
        variant="quiet"
        icon="arrowDownload"
        onClick={() =>
          void (async () => {
            const f = await save(call('output.csv', { examId: id }));
            if (f) flash('CSV-Datei gespeichert', 'info');
          })()
        }
      >
        CSV
      </Button>
      <MenuButton variant="quiet" label={resit ? `Weitere Aktionen ${RESIT_LABEL}` : 'Weitere Aktionen'} items={more} />
      {!resit && (
        <Button
          variant="quiet"
          icon="panelRight"
          tip={panelHidden ? 'Auswertung einblenden (Strg+J)' : 'Auswertung ausblenden (Strg+J)'}
          pressed={!panelHidden}
          onClick={() => useStore.setState({ panelHidden: !panelHidden })}
        />
      )}
    </div>
  );
}

/** Opens the export dialog (with or without password) for a PDF or Excel file. */
export function openExport(target: ExportTarget): void {
  useStore.setState({ dialog: { kind: 'export', target } });
}

/** Evaluation of the exam; with resits all figures include their results (a resit has none of its own). */
function Panel({ sheet }: { sheet: ExamData }): React.JSX.Element {
  const model = useMemo(() => buildExamModel(sheet), [sheet]);
  const figures = withResits(model.stats, model.combined);
  const moved = model.moved.size;
  return (
    <aside className={e.panel} aria-label="Auswertung" data-testid="panel">
      <h2 className={e.panelTitle}>Auswertung</h2>
      {moved > 0 && (
        <div className={e.panelNote} data-testid="panel-with-resits">
          Alle Werte einschließlich {RESIT_LABEL} ({moved === 1 ? '1 Schüler/in' : `${moved} Schüler/innen`}); der Notenschlüssel gilt für die Punkte der Prüfung.
        </div>
      )}
      {sheet.exam.entryMode === 'points' && (
        <div>
          <div className={e.panelSub}>
            {sheet.exam.scheme === 'NP15' ? 'Notenschlüssel (Notenpunkte)' : hasErrorGrading(sheet) ? 'Notenschlüssel der Punkte (linear)' : 'Notenschlüssel (linear)'}
          </div>
          <KeyTable exam={sheet} stats={figures} />
        </div>
      )}
      <KeyFigures exam={sheet} stats={figures} />
      <div>
        <div className={e.panelSub}>{sheet.exam.scheme === 'NP15' ? 'Notenpunkteverteilung' : 'Notenverteilung'}</div>
        <Chart exam={sheet} stats={figures} />
      </div>
      {sheet.exam.entryMode === 'points' && (
        <Button icon="table" onClick={() => useStore.setState({ dialog: { kind: 'fullKey', examId: sheet.exam.id } })}>
          Vollständigen Schlüssel anzeigen
        </Button>
      )}
    </aside>
  );
}

/** Height of a sheet's section when several sheets share the page: its rows, at most 70 % of the window. */
function sectionHeight(sheet: ExamData, touch: boolean): string {
  const row = touch ? 40 : 30;
  const rows = sheet.students.length + (sheet.exam.entryMode === 'points' ? 4 : 3);
  return `min(${rows * row + 24}px, 70vh)`;
}

function SheetBody({ sheet, stacked }: { sheet: ExamData; stacked: boolean }): React.JSX.Element {
  const panelHidden = useStore((s) => s.panelHidden);
  const touch = document.documentElement.classList.contains('touch');
  return (
    <div className={e.body} style={stacked ? { flex: 'none', height: sectionHeight(sheet, touch) } : undefined}>
      {sheet.students.length === 0 ? (
        <div className={e.empty} style={{ flex: 1 }}>
          {sheet.exam.parentExamId !== null ? (
            <>Noch niemand zum {RESIT_LABEL} verschoben. Wählen Sie in der Prüfung oben bei einer Schülerin bzw. einem Schüler die Nummer und dann „Zum {RESIT_LABEL} …“.</>
          ) : (
            <>
              Dieses Fach hat noch keine Schüler/innen.{' '}
              <Button onClick={() => navigate({ view: 'course', courseId: sheet.exam.courseId, tab: 'exams' })}>Schüler/innen wählen</Button>
            </>
          )}
        </div>
      ) : sheet.exam.entryMode === 'grade' ? (
        <MarkGrid exam={sheet} />
      ) : (
        <ScoreGrid exam={sheet} />
      )}
      {!panelHidden && sheet.exam.parentExamId === null && <Panel sheet={sheet} />}
    </div>
  );
}

export function ExamView(): React.JSX.Element | null {
  const page = useStore((s) => s.exam);
  if (!page) return null;
  if (page.resits.length === 0) {
    return (
      <div className={e.view}>
        <MetaBar sheet={page} />
        <Toolbar sheet={page} />
        <SheetBody sheet={page} stacked={false} />
      </div>
    );
  }
  // With resits: the main exam and, below a divider each, its resits on one scrolling page.
  return (
    <div className={`${e.view} ${e.stack}`}>
      <section aria-label="Prüfung">
        <MetaBar sheet={page} />
        <Toolbar sheet={page} />
        <SheetBody sheet={page} stacked />
      </section>
      {page.resits.map((r) => (
        <section key={r.exam.id} className={e.resit} aria-label={`${RESIT_LABEL} ${formatDateDe(r.exam.examDate)}`} data-testid={`resit-${r.exam.id}`}>
          <h2 className={e.resitHead}>
            {RESIT_LABEL} am {formatDateDe(r.exam.examDate)}
            <span className={e.resitInfo}>
              {r.students.length === 1 ? '1 Schüler/in' : `${r.students.length} Schüler/innen`} · zählt zur Prüfung „{page.exam.kind}
              {page.exam.number ? ` ${page.exam.number}` : ''}“
            </span>
          </h2>
          <MetaBar sheet={r} />
          <Toolbar sheet={r} />
          <SheetBody sheet={r} stacked />
        </section>
      ))}
    </div>
  );
}
