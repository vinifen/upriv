/** Native dialog copy, checked against the shared locales. */
export interface QuitCopy {
  message: string;
  detail: string;
  wait: string;
  now: string;
  cancel: string;
}

export const QUIT_COPY: Record<string, QuitCopy> = {
  en: {
    message: "Upriv is still working.",
    detail:
      "Wait and quit lets tasks finish and locks open vaults with their configured backups. Quit now stops work and skips pending backups and overwrites. Unsaved changes may be lost.",
    wait: "Wait and quit",
    now: "Quit now",
    cancel: "Cancel",
  },
  "pt-BR": {
    message: "O Upriv ainda está trabalhando.",
    detail:
      "Esperar e sair permite concluir as tarefas e bloqueia os cofres abertos com os backups configurados. Sair agora interrompe as tarefas e pula backups e sobrescritas pendentes. Você pode perder alterações não salvas.",
    wait: "Esperar e sair",
    now: "Sair agora",
    cancel: "Cancelar",
  },
  es: {
    message: "Upriv sigue trabajando.",
    detail:
      "Esperar y salir permite terminar las tareas y bloquea las bóvedas abiertas con las copias configuradas. Salir ahora interrumpe las tareas y omite copias y sobrescrituras pendientes. Puedes perder cambios sin guardar.",
    wait: "Esperar y salir",
    now: "Salir ahora",
    cancel: "Cancelar",
  },
};

export function quitCopyForLocale(locale: string): QuitCopy {
  return QUIT_COPY[locale] ?? QUIT_COPY.en;
}
