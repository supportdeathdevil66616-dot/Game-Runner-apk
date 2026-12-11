import { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { StatusBar } from '@capacitor/status-bar';
import { AlertCircle, X } from 'lucide-react';

interface GameExecutionScreenProps {
  gameUrl: string;
  title: string;
  onExit: () => void;
}

function hasIframeRenderedContent(iframe: HTMLIFrameElement | null): boolean {
  try {
    const doc = iframe?.contentDocument;
    if (!doc || !doc.body) return false;
    if (doc.querySelector('canvas, svg, video, img')) return true;
    const text = (doc.body.innerText || '').trim();
    if (text.length > 0) return true;
    const root = doc.getElementById('root') ?? doc.getElementById('app');
    if (root && root.children.length > 0) return true;
    return false;
  } catch {
    return true;
  }
}

export function GameExecutionScreen({ gameUrl, title, onExit }: GameExecutionScreenProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const exitingRef = useRef(false);
  const bootErrorsRef = useRef<string[]>([]);
  const [fatalBootError, setFatalBootError] = useState<string | null>(null);

  const handleExit = useCallback(() => {
    if (exitingRef.current) return;
    exitingRef.current = true;

    // Release iframe resources immediately (WebGL contexts, WebAudio, timers)
    if (iframeRef.current) {
      iframeRef.current.src = 'about:blank';
    }

    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }

    if (Capacitor.isNativePlatform()) {
      StatusBar.show().catch(() => {});
    }

    onExit();
  }, [onExit]);

  useEffect(() => {
    exitingRef.current = false;
    bootErrorsRef.current = [];
    setFatalBootError(null);
    document.body.dataset.state = 'playing';

    // Enter fullscreen / immersive mode when possible
    if (Capacitor.isNativePlatform()) {
      StatusBar.hide().catch(() => {});
    } else if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {
        // Browsers may block fullscreen if not triggered directly by user gesture
      });
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleExit();
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    let checkTimer: number | null = null;
    const handleMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as { type?: string; message?: string } | null;
      if (data?.type === 'GAME_RUNNER_BOOT_ERROR' && data.message) {
        bootErrorsRef.current.push(data.message);
        if (checkTimer === null) {
          checkTimer = window.setTimeout(() => {
            checkTimer = null;
            if (!hasIframeRenderedContent(iframeRef.current) && bootErrorsRef.current.length > 0) {
              setFatalBootError(bootErrorsRef.current[0]);
            }
          }, 1200);
        }
      }
    };
    window.addEventListener('message', handleMessage);

    let backListenerHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      CapacitorApp.addListener('backButton', () => {
        handleExit();
      })
        .then((handle) => {
          backListenerHandle = handle;
        })
        .catch(() => {});
    }

    return () => {
      delete document.body.dataset.state;
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('message', handleMessage);
      if (checkTimer !== null) {
        window.clearTimeout(checkTimer);
      }
      if (backListenerHandle) {
        void backListenerHandle.remove();
      }
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      if (Capacitor.isNativePlatform()) {
        StatusBar.show().catch(() => {});
      }
    };
  }, [handleExit]);

  const handleIframeLoad = () => {
    iframeRef.current?.focus();
    window.setTimeout(() => {
      if (!hasIframeRenderedContent(iframeRef.current) && bootErrorsRef.current.length > 0) {
        setFatalBootError(bootErrorsRef.current[0]);
      }
    }, 1500);
  };

  return (
    <div
      className="fixed inset-0 w-screen h-screen bg-black overflow-hidden z-50"
      data-testid="execution-screen"
    >
      <iframe
        ref={iframeRef}
        src={gameUrl}
        title={title}
        onLoad={handleIframeLoad}
        allow="autoplay; fullscreen; gamepad; accelerometer; gyroscope; midi"
        className="w-full h-full border-0 block bg-black"
        data-testid="game-iframe"
      />

      {fatalBootError ? (
        <div
          role="alert"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B0F14] px-6 text-slate-100"
        >
          <div className="max-w-md w-full rounded-2xl border border-red-500/30 bg-[#121821] p-6 space-y-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1.5 min-w-0">
                <h2 className="text-base font-semibold text-white">Falha ao iniciar o jogo</h2>
                <p className="text-sm text-slate-300 break-words">{fatalBootError}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleExit}
              className="w-full min-h-[44px] rounded-xl bg-[#22C55E] text-[#052E16] font-semibold text-sm hover:bg-[#16A34A] transition-colors"
            >
              Voltar à tela inicial
            </button>
          </div>
        </div>
      ) : null}

      <button
        type="button"
        onClick={handleExit}
        aria-label="Sair do jogo"
        title="Sair do jogo"
        className="fixed top-[max(0.5rem,env(safe-area-inset-top))] right-[max(0.5rem,env(safe-area-inset-right))] z-50 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg bg-black/45 text-white/75 border border-white/15 backdrop-blur-sm hover:bg-black/85 hover:text-white transition-colors focus-visible:outline-2 focus-visible:outline-white"
      >
        <X className="w-5 h-5" aria-hidden="true" />
      </button>
    </div>
  );
}
