/** Browser-only: `File.webkitRelativePath` from folder drag or input. */
export function relativePathFromImportFile(file: File): string {
  return file.webkitRelativePath || file.name;
}
