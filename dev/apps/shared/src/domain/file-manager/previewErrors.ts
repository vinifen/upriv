/** A file over the preview cap: the editor does not hold it whole. */
export class FilePreviewTooLargeError extends Error {
  constructor() {
    super("preview_too_large");
    this.name = "FilePreviewTooLargeError";
  }
}

/** A file that is not UTF-8 text, so the editor cannot show it and never writes over it. */
export class FileNotTextError extends Error {
  constructor() {
    super("file_not_text");
    this.name = "FileNotTextError";
  }
}
