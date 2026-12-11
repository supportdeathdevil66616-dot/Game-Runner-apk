import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { AlertCircle, FolderArchive, Loader2, Play } from 'lucide-react';
import type { StoredGameMeta } from '../core/gameStorage';
import type { ProjectKind } from '../core/projectAnalyzer';
import { PWAInstallButton } from './PWAInstallButton';

interface HomeScreenProps {
  lastGame: StoredGameMeta | null;
  isPreparing: boolean;
  progressText: string;
  errorText: string | null;
  onImportZipFile: (file: File) => void;
  onLaunchLastGame: () => void;
}

function formatProjectKind(kind: ProjectKind): string {
  switch (kind) {
    case 'prebuilt-dist':
      return 'Build compilado';
    case 'source-build':
      return 'React / TypeScript';
    case 'static-html':
      return 'HTML5';
    default:
      return 'Projeto Web';
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function HomeScreen({
  lastGame,
  isPreparing,
  progressText,
  errorText,
  onImportZipFile,
  onLaunchLastGame,
}: HomeScreenProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportZipFile(file);
    }
    e.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    if (!isPreparing) setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (isPreparing) return;
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onImportZipFile(file);
    }
  };

  return (
    <main
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`min-h-screen w-full flex flex-col justify-between px-6 py-8 md:px-12 md:py-10 transition-colors ${
        isDragging ? 'bg-[#0F1722]' : 'bg-[#0B0F14]'
      }`}
    >
      <header className="w-full max-w-4xl mx-auto flex items-center justify-end min-h-[44px]">
        <PWAInstallButton />
      </header>

      <section className="w-full max-w-xl mx-auto my-auto py-8 flex flex-col items-stretch">
        <div className="space-y-3">
          <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-white text-balance">
            GAME RUNNER
          </h1>
          <p className="text-base leading-relaxed text-slate-400 max-w-md">
            Importe o arquivo ZIP de um jogo HTML5, Three.js, React ou Vite para executar em tela cheia diretamente no dispositivo.
          </p>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".zip,application/zip,application/x-zip-compressed"
          onChange={handleFileChange}
          tabIndex={-1}
          aria-hidden="true"
          className="sr-only"
          data-testid="zip-file-input"
        />

        <div className="mt-10 flex flex-col gap-4">
          <button
            type="button"
            disabled={isPreparing}
            onClick={() => fileInputRef.current?.click()}
            className="w-full min-h-[56px] px-6 py-4 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-base tracking-wide flex items-center justify-center gap-3 hover:bg-emerald-400 active:scale-[0.99] disabled:opacity-60 disabled:cursor-not-allowed transition-all whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
          >
            {isPreparing ? (
              <Loader2 className="w-5 h-5 animate-spin shrink-0" aria-hidden="true" />
            ) : (
              <FolderArchive className="w-5 h-5 shrink-0" aria-hidden="true" />
            )}
            <span>{isPreparing ? 'PREPARANDO PROJETO...' : 'IMPORTAR JOGO'}</span>
          </button>

          {lastGame && (
            <div className="pt-2 flex flex-col gap-2">
              <button
                type="button"
                disabled={isPreparing}
                onClick={onLaunchLastGame}
                className="w-full min-h-[56px] px-6 py-4 rounded-xl border border-slate-700 bg-[#121821] text-white font-semibold text-base tracking-wide flex items-center justify-center gap-3 hover:bg-slate-800 hover:border-slate-600 active:scale-[0.99] disabled:opacity-60 disabled:cursor-not-allowed transition-all whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-400"
              >
                <Play className="w-5 h-5 text-emerald-400 shrink-0" aria-hidden="true" />
                <span>EXECUTAR ÚLTIMO JOGO</span>
              </button>

              <p
                className="text-xs text-slate-400 text-center font-mono-tabular truncate px-2"
                data-testid="last-game-meta"
              >
                <span>{lastGame.title}</span>
                <span aria-hidden="true"> · </span>
                <span>{formatProjectKind(lastGame.kind)}</span>
                <span aria-hidden="true"> · </span>
                <span>{formatBytes(lastGame.totalBytes)}</span>
              </p>
            </div>
          )}
        </div>

        {isPreparing && progressText && (
          <div
            role="status"
            aria-live="polite"
            className="mt-6 px-4 py-3 rounded-xl border border-slate-800 bg-[#121821] text-sm text-slate-300 flex items-center gap-3"
          >
            <Loader2 className="w-4 h-4 text-emerald-400 animate-spin shrink-0" aria-hidden="true" />
            <span>{progressText}</span>
          </div>
        )}

        {errorText && !isPreparing && (
          <div
            role="alert"
            className="mt-6 px-4 py-3.5 rounded-xl border border-red-500/30 bg-red-950/30 text-sm text-red-200 flex items-start gap-3"
          >
            <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
            <p className="leading-relaxed">{errorText}</p>
          </div>
        )}
      </section>

      <footer className="w-full max-w-4xl mx-auto min-h-[24px]" />
    </main>
  );
}
