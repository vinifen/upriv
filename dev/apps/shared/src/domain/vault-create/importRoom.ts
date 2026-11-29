/** What an import asks of the data folder's drive (`import_room`). */
export interface ImportRoomRequest {
  /** The bytes of every file the walk listed. */
  bytes: number;
  files: number;
  /** The largest of those files. */
  largest: number;
}

/**
 * Core's answer to an import's room (`import_room`): the largest file the
 * data folder's drive holds when one of the files is above it, otherwise
 * `null`. Files that do not fit throw `import_space_short`.
 */
export type ImportRoomCheck = (request: ImportRoomRequest) => Promise<number | null>;

function roomRequest<T>(files: readonly T[], size: (file: T) => number): ImportRoomRequest {
  let bytes = 0;
  let largest = 0;
  for (const file of files) {
    const bytesOfFile = Math.max(0, size(file));
    bytes += bytesOfFile;
    largest = Math.max(largest, bytesOfFile);
  }
  return { bytes, files: files.length, largest };
}

/**
 * The room for the files a walk outside core listed (the file manager's
 * batch, a phone's picked folder), asked before anything is written. Answers
 * the files the data folder's drive cannot hold as one file, which join the
 * walk's items as `too_large`. The rest must fit, or `room` throws
 * `import_space_short`. A size the walk could not read counts as 0.
 */
export async function filesTooLarge<T>(
  files: readonly T[],
  size: (file: T) => number,
  room: ImportRoomCheck,
): Promise<T[]> {
  const limit = await room(roomRequest(files, size));
  if (limit === null) return [];
  const tooLarge = files.filter((file) => size(file) > limit);
  await room(
    roomRequest(
      files.filter((file) => size(file) <= limit),
      size,
    ),
  );
  return tooLarge;
}
