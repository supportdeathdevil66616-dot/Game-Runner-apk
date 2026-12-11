import { useCallback, useEffect, useRef } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { StatusBar } from '@capacitor/status-bar';
import { X } from 'lucide-react';

interface GameExecutionScreenProps {
  gameUrl: string;
  title: string;
  onExit: () => void;
}

export function GameExecutionScreen({ gameUrl, title, onExit }: GameExecutionScreenProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const exitingRef = useRef(false);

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
