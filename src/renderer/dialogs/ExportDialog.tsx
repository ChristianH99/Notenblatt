/** Save a PDF or Excel file, optionally protected with a password (AES-256). */
import { useState } from 'react';
import { call } from '../api';
import { Button, Dialog, Field, Notice, RadioGroup, TextInput } from '../components/ui';
import { flash, save, type ExportTarget } from '../store';

const TITLES: Record<ExportTarget['format'], string> = {
  pdf: 'Als PDF speichern',
  xlsx: 'Als Excel-Datei speichern',
  overviewXlsx: 'Notenübersicht als Excel-Datei speichern',
};

export function ExportDialog({ target, onClose }: { target: ExportTarget; onClose: () => void }): React.JSX.Element {
  const [protect, setProtect] = useState<'none' | 'password'>('none');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const pdf = target.format === 'pdf';
  const short = protect === 'password' && pw.length < 8;
  const mismatch = protect === 'password' && pw !== pw2;

  const submit = async (): Promise<void> => {
    setTried(true);
    if (short || mismatch) return;
    const password = protect === 'password' ? pw : null;
    setBusy(true);
    const file = await save(
      target.format === 'pdf'
        ? call('output.pdf', { examId: target.examId, mode: target.mode, password })
        : target.format === 'xlsx'
          ? call('output.xlsx', { examId: target.examId, password })
          : call('output.overviewXlsx', { courseId: target.courseId, password }),
    );
    setBusy(false);
    if (file === undefined) return;
    if (file) flash(`${pdf ? 'PDF' : 'Excel-Datei'} gespeichert${password ? ' (mit Kennwort geschützt)' : ''}`, 'info');
    onClose();
  };

  return (
    <Dialog
      title={TITLES[target.format]}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button type="submit" variant="primary" disabled={busy}>
            Speichern unter…
          </Button>
          <Button onClick={onClose}>Abbrechen</Button>
        </>
      }
    >
      <RadioGroup
        legend="Schutz"
        value={protect}
        onChange={(v) => {
          setProtect(v);
          setTried(false);
        }}
        options={[
          { value: 'none', label: 'Ohne Kennwort speichern' },
          { value: 'password', label: 'Mit Kennwort schützen (verschlüsselt)' },
        ]}
      />
      {protect === 'password' && (
        <>
          <Notice>
            {pdf
              ? 'Die PDF-Datei wird mit AES-256 verschlüsselt (Standard-Kennwortschutz). Sie lässt sich nur mit dem Kennwort öffnen, z. B. in Adobe Acrobat Reader, Microsoft Edge oder einem anderen aktuellen PDF-Programm.'
              : 'Die Excel-Datei wird verschlüsselt wie mit „Mit Kennwort verschlüsseln“ in Excel (AES-256). Excel fragt beim Öffnen nach dem Kennwort.'}{' '}
            Ohne Kennwort lässt sich die Datei nicht mehr öffnen; Notenblatt speichert das Kennwort nicht.
          </Notice>
          <Field label="Kennwort (mindestens 8 Zeichen)" htmlFor="exp-pw" error={tried && short ? 'Das Kennwort muss mindestens 8 Zeichen lang sein.' : undefined}>
            <TextInput id="exp-pw" type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} invalid={tried && short} autoComplete="new-password" />
          </Field>
          <Field label="Kennwort wiederholen" htmlFor="exp-pw2" error={tried && !short && mismatch ? 'Die Kennwörter stimmen nicht überein.' : undefined}>
            <TextInput id="exp-pw2" type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} invalid={tried && !short && mismatch} autoComplete="new-password" />
          </Field>
        </>
      )}
    </Dialog>
  );
}
