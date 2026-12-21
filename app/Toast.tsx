import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from "react";

export type ToastTone = "success" | "error" | "info";

type ToastItem = {
  id: string;
  tone: ToastTone;
  message: string;
};

type ToastContextValue = {
  pushToast: (tone: ToastTone, message: string) => void;
  dismissToast: (id: string) => void;
};

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: PropsWithChildren) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismissToast = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (tone: ToastTone, rawMessage: string) => {
      const message = rawMessage.trim();
      if (!message) return;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setToasts((prev) => [...prev.slice(-3), { id, tone, message }]);
      const timer = setTimeout(() => dismissToast(id), tone === "error" ? 5500 : 3600);
      timers.current.set(id, timer);
    },
    [dismissToast],
  );

  useEffect(() => {
    const activeTimers = timers.current;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setToasts([]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      for (const timer of activeTimers.values()) clearTimeout(timer);
      activeTimers.clear();
    };
  }, []);

  const value = useMemo(() => ({ pushToast, dismissToast }), [pushToast, dismissToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {toasts.length > 0 && (
        <div className="bc-toast-stack" aria-live="polite" aria-atomic="false">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`bc-toast bc-toast-${toast.tone}`}
              role={toast.tone === "error" ? "alert" : "status"}
            >
              <span className="bc-toast-dot" aria-hidden="true" />
              <span className="bc-toast-text">{toast.message}</span>
              <button
                type="button"
                className="bc-toast-close"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(toast.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </ToastContext.Provider>
  );
}

export function useOptionalToast() {
  return useContext(ToastContext);
}

export function useActionToast(
  data: { error?: string; success?: string | boolean; notice?: string; message?: string } | null | undefined,
) {
  const toast = useOptionalToast();
  const lastShown = useRef<string>("");

  useEffect(() => {
    if (!toast || !data) return;
    const error = typeof data.error === "string" ? data.error.trim() : "";
    const ok =
      (typeof data.success === "string" ? data.success : "") ||
      (typeof data.notice === "string" ? data.notice : "") ||
      (typeof data.message === "string" ? data.message : "");
    const cleanOk = ok.trim();
    const key = error ? `err:${error}` : cleanOk ? `ok:${cleanOk}` : "";
    if (!key || key === lastShown.current) return;
    lastShown.current = key;
    if (error) toast.pushToast("error", error);
    else if (cleanOk) toast.pushToast("success", cleanOk);
  }, [data, toast]);
}
