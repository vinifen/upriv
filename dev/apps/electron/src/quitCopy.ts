/** Quit dialog text shown by Electron main while a vault is unlocked or work runs. */
export interface QuitCopy {
  message: string;
  /** No vault is unlocked, but an export, an import, or other work still runs. */
  workMessage: string;
  workConfirm: string;
  workNow: string;
  confirm: string;
  now: string;
  cancel: string;
}

/**
 * The `warning.vault_unlocked_on_exit*` and `warning.work_running_on_exit*` keys of
 * the shared locales. Main is not bundled with them, so the text lives here
 * and a test holds it equal.
 */
export const QUIT_COPY: Record<string, QuitCopy> = {
  en: {
    message:
      "A vault is still unlocked. Lock and quit saves everything and writes the backup. Lock now quits in seconds, with no backup and no overwrite of plain-text folders, and loses changes not saved yet.",
    workMessage:
      "Work is still running. Wait and quit waits for it to end, and you can stop each one. Quit now stops it all and quits in seconds; nothing it started is kept.",
    workConfirm: "Wait and quit",
    workNow: "Quit now",
    confirm: "Lock and quit",
    now: "Lock now",
    cancel: "Cancel",
  },
  "pt-BR": {
    message:
      "Um cofre ainda está desbloqueado. Bloquear e sair salva tudo e grava o backup. Bloquear agora sai em segundos, sem backup e sem sobrescrever pastas de texto puro, e perde as alterações ainda não salvas.",
    workMessage:
      "Ainda há trabalho em andamento. Esperar e sair espera terminar, e você pode parar cada um. Sair agora para tudo e sai em segundos; nada do que começou é mantido.",
    workConfirm: "Esperar e sair",
    workNow: "Sair agora",
    confirm: "Bloquear e sair",
    now: "Bloquear agora",
    cancel: "Cancelar",
  },
  es: {
    message:
      "Una bóveda sigue desbloqueada. Bloquear y salir guarda todo y escribe la copia de seguridad. Bloquear ahora sale en segundos, sin copia de seguridad y sin sobrescribir carpetas en texto plano, y pierde los cambios aún no guardados.",
    workMessage:
      "Todavía hay trabajo en curso. Esperar y salir espera a que termine, y puedes detener cada uno. Salir ahora lo detiene todo y sale en segundos; no se conserva nada de lo que empezó.",
    workConfirm: "Esperar y salir",
    workNow: "Salir ahora",
    confirm: "Bloquear y salir",
    now: "Bloquear ahora",
    cancel: "Cancelar",
  },
};

export function quitCopyForLocale(locale: string): QuitCopy {
  return QUIT_COPY[locale] ?? QUIT_COPY.en;
}
