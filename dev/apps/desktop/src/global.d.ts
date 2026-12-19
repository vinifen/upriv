declare global {
  interface Window {
    upriv?: {
      /** The value, or the failure as its `code: message` text with the details core sent. */
      invoke(
        method: string,
        params?: Record<string, unknown>,
        timeoutMs?: number,
      ): Promise<{ ok: true; value: unknown } | { ok: false; error: string; details?: unknown }>;
      onEvent(callback: (name: string, payload: unknown) => void): () => void;
      /** Absolute path of an OS-dropped File (`webUtils.getPathForFile`). */
      getPathForFile?(file: File): string | undefined;
      /** `lstat` of one dropped path. Missing paths and symlinks are `other`. */
      classifyDroppedPath?(osPath: string): Promise<"file" | "directory" | "other">;
      readDroppedPaths?(paths: string[]): Promise<
        | { relativePath: string; contentB64: string }[]
        | {
            files: { relativePath: string; contentB64: string }[];
            truncated: boolean;
            symlinks?: string[];
          }
      >;
      statDroppedPaths?(paths: string[]): Promise<unknown>;
      readDroppedPathRange?(
        osPath: string,
        offset: number,
        len: number,
      ): Promise<{ contentB64: string }>;
      retrievePortalDrop?(key: string): Promise<string[]>;
      /** Logical processors. `0` or missing means use `navigator.hardwareConcurrency`. */
      logicalProcessors?(): number;
      /** Running jobs and closing vaults: main asks before quit and keeps the computer awake. */
      reportWork?(report: { jobs: number; closing: number }): void;
      /** Answers Quit now request `id` (`confirmed` quits, `false` cancels); no id: the quit window's Quit now. */
      quitNow?(id?: number, confirmed?: boolean): void;
      /** The window took Quit now request `id` and waits for the person. */
      quitNowTaken?(id: number): void;
      onVaultLink?(
        callback: (id: string, url: string, label: string, open: () => void) => void,
      ): () => void;
    };
  }
}

export {};
