import { AnimatePresence, motion } from "framer-motion";
import { Check } from "lucide-react";

export interface ToastMessage {
  id: number;
  label: string;
  value: string;
}

export function CopyToast({ toast }: { toast: ToastMessage | null }) {
  return (
    <AnimatePresence>
      {toast && (
        <motion.div
          key={toast.id}
          initial={{ opacity: 0, y: -14, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -10, scale: 0.96 }}
          transition={{ type: "spring", stiffness: 420, damping: 30 }}
          className="fixed top-5 left-1/2 -translate-x-1/2 z-[100] flex items-center gap-2.5 px-3.5 py-2 rounded-full bg-[#0C0F12]/95 border border-emerald-400/30 text-white shadow-[0_12px_40px_rgba(0,0,0,0.55)] backdrop-blur-xl"
        >
          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-emerald-400 text-black">
            <Check className="w-2.5 h-2.5 stroke-[3]" />
          </span>
          <span className="text-xs font-medium tracking-tight">{toast.label}</span>
          <span className="text-[11px] font-mono-tabular text-emerald-300/90 border-l border-white/10 pl-2">
            {toast.value}
          </span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
