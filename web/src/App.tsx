import { useCallback, useState } from "react";
import { CopyToast, type ToastMessage } from "./components/CopyToast";
import { SwissMonolith } from "./concepts/SwissMonolith";
import type { StrategyId } from "./lib/data";

export default function App() {
  const [selectedStrategy, setSelectedStrategy] = useState<StrategyId>("BALANCED");
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const handleCopy = useCallback((text: string, label: string) => {
    const fallbackCopy = () => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    };

    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }

    const id = Date.now();
    const displayVal = text.length > 22 ? `${text.slice(0, 6)}…${text.slice(-5)}` : text;
    setToast({ id, label, value: displayVal });
    setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, 2200);
  }, []);

  return (
    <div className="relative min-h-screen">
      <CopyToast toast={toast} />
      <SwissMonolith
        selectedStrategy={selectedStrategy}
        onSelectStrategy={setSelectedStrategy}
        onCopy={handleCopy}
      />
    </div>
  );
}
