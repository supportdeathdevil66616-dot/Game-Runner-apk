import { useCallback, useEffect, useState } from 'react';
import { HomeScreen } from './components/HomeScreen';
import { GameExecutionScreen } from './components/GameExecutionScreen';
import { extractZipBuffer } from './core/zipExtractor';
import { analyzeProjectFiles } from './core/projectAnalyzer';
import { prepareGameProject } from './core/projectBundler';
import { getLastValidGame, savePreparedGame, type StoredGameMeta } from './core/gameStorage';
import { ensureLocalGameServerReady, getGameLaunchUrl } from './core/localServerClient';

export default function App() {
  const [lastGame, setLastGame] = useState<StoredGameMeta | null>(null);
  const [activeGame, setActiveGame] = useState<{ url: string; title: string } | null>(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);

  const refreshLastGame = useCallback(async () => {
    try {
      const stored = await getLastValidGame();
      setLastGame(stored);
    } catch {
      setLastGame(null);
    }
  }, []);

  useEffect(() => {
    document.body.dataset.state = 'home';
    void refreshLastGame();
  }, [refreshLastGame]);

  const launchStoredGame = useCallback(async (meta: StoredGameMeta) => {
    setProgressText('Iniciando servidor HTTP local...');
    await ensureLocalGameServerReady();
    const url = getGameLaunchUrl(meta.id, meta.entryPath);
    setActiveGame({ url, title: meta.title });
  }, []);

  const handleImportZipFile = useCallback(
    async (file: File) => {
      if (!file.name.toLowerCase().endsWith('.zip') && file.type && !file.type.includes('zip')) {
        setErrorText('Selecione um arquivo no formato .zip válido.');
        return;
      }

      setErrorText(null);
      setIsPreparing(true);
      setProgressText('Lendo e extraindo arquivo ZIP...');

      try {
        const buffer = new Uint8Array(await file.arrayBuffer());
        const extractedFiles = await extractZipBuffer(buffer);

        setProgressText('Analisando estrutura do projeto...');
        const analysis = analyzeProjectFiles(extractedFiles, file.name);
        if (analysis.kind === 'unsupported') {
          throw new Error(analysis.unsupportedReason ?? 'Projeto não suportado pelo Game Runner.');
        }

        const prepared = await prepareGameProject(extractedFiles, analysis, (msg) => {
          setProgressText(msg);
        });

        setProgressText('Salvando arquivos no armazenamento local...');
        const savedMeta = await savePreparedGame(prepared);
        setLastGame(savedMeta);

        await launchStoredGame(savedMeta);
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'Não foi possível preparar o arquivo ZIP selecionado.';
        setErrorText(message);
      } finally {
        setIsPreparing(false);
        setProgressText('');
      }
    },
    [launchStoredGame],
  );

  const handleLaunchLastGame = useCallback(async () => {
    if (!lastGame || isPreparing) return;
    setErrorText(null);
    setIsPreparing(true);
    try {
      await launchStoredGame(lastGame);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Não foi possível iniciar o último jogo salvo.';
      setErrorText(message);
    } finally {
      setIsPreparing(false);
      setProgressText('');
    }
  }, [isPreparing, lastGame, launchStoredGame]);

  const handleExitGame = useCallback(() => {
    setActiveGame(null);
    document.body.dataset.state = 'home';
    void refreshLastGame();
  }, [refreshLastGame]);

  if (activeGame) {
    return (
      <GameExecutionScreen
        gameUrl={activeGame.url}
        title={activeGame.title}
        onExit={handleExitGame}
      />
    );
  }

  return (
    <HomeScreen
      lastGame={lastGame}
      isPreparing={isPreparing}
      progressText={progressText}
      errorText={errorText}
      onImportZipFile={handleImportZipFile}
      onLaunchLastGame={handleLaunchLastGame}
    />
  );
}
