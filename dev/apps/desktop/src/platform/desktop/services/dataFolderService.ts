import type { DataFolderService } from "@upriv/shared";
import {
  rpcDataFolderApply,
  rpcDataFolderDelete,
  rpcDataFolderDeleteProbe,
  rpcDataFolderGiveUp,
  rpcDataFolderList,
  rpcDataFolderReturned,
  rpcDataFolderSearch,
  rpcDataFolderSize,
  rpcDataFolderStatus,
  rpcPickDirectory,
  rpcQuarantinedFileList,
  rpcDataFolderResolve,
  rpcDataFolderSuggestedPath,
} from "@/lib/rpc";
import { desktopFileNoticeFeed } from "./fileNoticeFeed";
import { desktopTooNewStore } from "./tooNewStore";

/** Electron → upriv-daemon data folder calls (+ shell folder picker). */
export const desktopDataFolderService: DataFolderService = {
  resolve: async (options) => {
    const answer = await rpcDataFolderResolve(options);
    desktopFileNoticeFeed.push(answer.fileNotices);
    desktopTooNewStore.set(answer.tooNew);
    return answer;
  },
  list: () => rpcDataFolderList(),
  size: () => rpcDataFolderSize(),
  quarantinedFiles: (vaultId) => rpcQuarantinedFileList(vaultId),
  status: (path) => rpcDataFolderStatus(path),
  apply: (request) => rpcDataFolderApply(request),
  search: (job) => rpcDataFolderSearch(job),
  returned: () => rpcDataFolderReturned(),
  giveUp: () => rpcDataFolderGiveUp(),
  deleteProbe: (row) => rpcDataFolderDeleteProbe(row),
  deleteDataFolder: (request) => rpcDataFolderDelete(request),
  suggestedPath: () => rpcDataFolderSuggestedPath(),
  pickFolder: (defaultPath, title) => rpcPickDirectory(defaultPath, title),
};
